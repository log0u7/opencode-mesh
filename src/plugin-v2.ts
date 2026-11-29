import { createHash } from "node:crypto";
import { Plugin } from "@opencode/plugin";
import { Bonjour } from "bonjour-service";

import { openMeshDb, type MeshDb } from "./lib/db.js";
import { advertiseMesh, browseMesh, type AdvertiseHandle } from "./lib/discovery.js";
import { listLocks } from "./lib/locks.js";
import {
  deliverMessage,
  getTask,
  listMailboxes,
  mailboxByBindKey,
  mailboxByName,
  mailboxBySession,
  mailboxesBySession,
  boardGet,
  listLocalOnlyMailboxes,
  registerMailbox,
  replyTask,
  type TaskState,
  unreadBoxCount,
  unreadForBox,
} from "./lib/mail.js";
import {
  findSendablePeer,
  listPeers,
  resolvePeerTarget,
  upsertDiscoveredPeer,
} from "./lib/peers.js";
import { loadOrCreateIdentity, pairingProof, type NodeIdentity } from "./lib/identity.js";
import { sendMail } from "./lib/client.js";
import { nodeSpawn, stopAllWorkers, type SpawnFn } from "./lib/spawn.js";
import type { WorktreeClient } from "./lib/worktree.js";
import { v2WorktreeDomainClient } from "./lib/worktree.js";
import { reconcileWorkers } from "./lib/workers.js";
import { addressedNotifyWake, startMeshServer } from "./lib/serve.js";
import { nodeTlsMaterial } from "./lib/tls.js";
import { startMemorySyncPusher } from "./lib/memory-sync.js";
import { createDurableStore } from "./lib/persist.js";
import { createFanout } from "./lib/fanout.js";
import { createHostCapa } from "./lib/capa.js";
import {
  handleTaskAsk,
  handleTaskInput,
  startOutboxSender,
  sweepOutbox,
  syncRegistryToPeers,
  type OutboxPayload,
} from "./lib/outbox.js";
import { ackEvent, openPeerStream } from "./lib/stream.js";
import {
  DEFAULT_ESCALATE_ROLE,
  DEFAULT_LEAD_ROLE,
  startWakeLoop,
  createExecutionTracker,
  resolveEscalationTarget,
  type HostEvent,
} from "./lib/wake.js";
import { startSessionLister } from "./lib/sessions.js";
import { MESH_GUIDANCE } from "./lib/guidance.js";
import { pluginWarn, storeLogDir } from "./lib/plugin-log.js";
import { MeshRpc, snapshotFromMesh } from "./rpc.js";
import { buildToolSpecs, WORKER_TOOL_BLOCKLIST, type ToolSpec } from "./tools.js";
import { defaultDataDir, parseOptions, addressingOptions, type PluginOptions } from "./options.js";

const DEFAULT_PORT = 4399;

// A worker spawned by mesh_spawn inherits this marker: a headless child ("1")
// must not boot its own mesh server, advertise over mDNS or register mesh
// tools — a pool of N workers then costs N worktrees, not N mesh nodes. An
// enrolled child ("enrolled", 0.23.0) is a fleet agent: no server and no mDNS
// either (the host's server on 4399 serves every session of the host), but it
// keeps the mesh tools and self-enrolls from its prompt header.
function childMode(): "headless" | "enrolled" | null {
  const value = process.env.OPENCODE_MESH_CHILD;
  if (value === "1") return "headless";
  if (value === "enrolled") return "enrolled";
  return null;
}

// The v2 adapter: OpenCode 2.x hosts call setup() (Plugin.define). Tool specs
// come from tools.ts; this file only maps them onto the v2 editor surface
// (JSON Schema inputs, {content} results).
export const MeshV2 = Plugin.define({
  id: "@log0u7/opencode-mesh",
  async setup(ctx) {
    const child = childMode();
    if (child === "headless") {
      return async () => {};
    }
    if (child === "enrolled") {
      // Enrolled child: tools only, over the SAME database the host server
      // serves — the mesh tools act locally, no server of its own is needed.
      // No wake loop, rpc, sidebar or guidance: a one-shot worker needs none,
      // and its prompt header carries its own instructions.
      const options = parseOptions(ctx.options as PluginOptions);
      const dataDir = options.dataDir ?? defaultDataDir();
      const db: MeshDb = openMeshDb(`${dataDir}/mesh.db`);
      const identity: NodeIdentity = loadOrCreateIdentity(dataDir);
      const worktreeClient: WorktreeClient =
        options.worktreeClient ?? v2WorktreeDomainClient(ctx.worktree, ctx.location.project.id);
      const bindKey = `${ctx.location.project.id}:${ctx.location.directory}`;
      // The orchestration tools stay off a worker's surface (0.30.0): an
      // enrolled child registers, drains, waits, replies and reads the
      // journal — it does not spawn, pair, or manage workers (about 4k
      // characters less on every request of every worker).
      await ctx.tool.transform((editor) => {
        for (const spec of buildToolSpecs({
          db,
          identity,
          dataDir,
          serverAddress: "127.0.0.1",
          port: options.port ?? DEFAULT_PORT,
          bindKey,
          fanout: createFanout({ db, identity }),
          worktreeClient,
          spawnFn: options.spawnFn ?? nodeSpawn,
          addressing: addressingOptions(options),
          projectID: ctx.location.project.id,
          ...(options.spawnMax !== undefined ? { spawnMax: options.spawnMax } : {}),
        })) {
          if (WORKER_TOOL_BLOCKLIST.has(spec.name)) continue;
          editor.add({
            name: spec.name,
            description: spec.description,
            input: jsonSchema(spec),
            async execute(args, context) {
              return { content: await spec.execute(args as Record<string, unknown>, context) };
            },
          });
        }
      });
      return async () => {
        db.close();
      };
    }
    const options = parseOptions(ctx.options as PluginOptions);
    const dataDir = options.dataDir ?? defaultDataDir();
    const identity: NodeIdentity = loadOrCreateIdentity(dataDir);
    const db: MeshDb = openMeshDb(`${dataDir}/mesh.db`);
    // Workers from a previous host process can never be stopped again once the
    // in-memory map is gone: mark dead pids before anything else uses the table.
    reconcileWorkers(db);

    // Pool federation: shared by the tools (local broadcasts) and the server
    // (relayed broadcasts arriving from peers).
    const fanout = createFanout({ db, identity, rebrowse: () => browseHandle?.refresh() });

    // Sessions currently mid-turn, tracked from the host's durable execution
    // events: a queued wake prompt would fire with a stale unread count after
    // the turn acked the mail (the orchestrator's "false positives"). Declared
    // before the server starts: /status and /metrics may be scraped as soon as
    // the listener binds, and the capa provider reads running.size.
    const running = new Set<string>();
    // Host capabilities: ONE 60 s cache shared by mesh_status, /status and
    // /metrics (a scrape never doubles the probes).
    const hostCapa = createHostCapa({ db, sessionsRunning: () => running.size });

    // Worktree client + spawn fn: shared by the local spawn tool and the
    // distant-spawn receiver (the peer executes its own enrolled-spawn path).
    const worktreeClient: WorktreeClient =
      options.worktreeClient ?? v2WorktreeDomainClient(ctx.worktree, ctx.location.project.id);
    const spawnFn: SpawnFn = options.spawnFn ?? nodeSpawn;

    // TLS material is derived from the node identity: the cert presents the
    // very key peers already pin, so TLS adds zero new trust.
    const tlsMaterial = nodeTlsMaterial(dataDir);
    const { server, port, address, insecureServer, hub } = await startMeshServer({
      db,
      port: options.port ?? DEFAULT_PORT,
      ...(options.bind !== undefined ? { bind: options.bind } : {}),
      fanout,
      self: { node_id: identity.node_id, pk: identity.public_key, hostname: identity.hostname },
      tlsMaterial,
      capa: hostCapa.get,
      ...(options.tls === false ? { tls: false } : {}),
      ...(options.insecureHttp === true ? { insecureHttp: true } : {}),
      dataDir,
      distantSpawn: {
        acceptSpawn: options.acceptSpawn === true,
        ...(options.spawnQuotaPeer !== undefined ? { quotaPeer: options.spawnQuotaPeer } : {}),
        ...(options.spawnWorktreeBase !== undefined
          ? { spawnWorktreeBase: options.spawnWorktreeBase }
          : {}),
        privateKey: identity.private_key,
        worktreeClient,
        spawnFn,
        worktreeDomain: ctx.worktree,
      },
    });
    // Outbound memory sync: push the shareable outbox to paired peers on a cadence.
    // Reception (the /memory-sync endpoint) is always on; this loop is the gated half.
    const memorySyncPusher =
      options.memorySync === false
        ? null
        : startMemorySyncPusher({
            dataDir,
            db,
            identity,
            intervalMs: (options.memorySyncInterval ?? 15) * 60_000,
          });
    // Prefer an injected client (tests, hosts that pass one), then adapt the
    // 2.x in-process worktree domain to the REST-shaped WorktreeClient. The
    // domain resolves payloads directly, without the v1 `{ data }` envelope.
    // Instance binding key: the box stamped at mesh_register follows this
    // instance across restarts (TUI bind re-binds it to the live session).
    const bindKey = `${ctx.location.project.id}:${ctx.location.directory}`;

    const sessionRef: { sessionID: string | null } = { sessionID: null };

    // Live sessions of THIS host, snapshotted from the host's paginated
    // session list (ctx.session.list, @opencode/plugin >= 2.3). This is the
    // wake loop's primary liveness signal: it works even when the TUI slot
    // fails to load (opencode 2.4.0 raises the @opentui requirement, which
    // used to leave sessionsSeen empty and starve the wake). On older hosts
    // the list is absent: log it once and rely on sessionsSeen alone.
    const liveSessions = startSessionLister({
      ...(typeof ctx.session.list === "function"
        ? { list: (input: { cursor?: string }) => ctx.session.list(input) }
        : {}),
      onError: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[opencode-mesh] live session list refresh failed: ${message}`);
      },
    });
    if (typeof ctx.session.list !== "function") {
      console.warn(
        "[opencode-mesh] host session list unavailable (< 2.4): wake liveness falls back to tool-call and TUI bind discovery",
      );
    }

    // The revert watcher (0.34.8 round 3, the PO audit): a staged revert
    // = the synthetic prompts ADMITTED but never EXECUTED. The truth check:
    // every 60s the marked sessions are re-verified against the HOST
    // (ctx.session.get(id).revert) - the stream can lie, the field cannot.
    // Past the operator alert threshold (6h): ONE fyi alert (never a wake -
    // the brainforge incident: the operator missed the cause for 43h).
    const revertAlertThresholdMs = 6 * 3600_000;
    const escalateTo = options.escalateTo;
    const escalateConfigured = typeof escalateTo === "string" && escalateTo.length > 0;
    if (escalateConfigured) {
      pluginWarn(
        storeLogDir(db.path),
        "options.escalateTo is DEPRECATED (0.34.9): the escalation resolves by ROLE (escalateRole/leadRole) - the override is removed in the next release",
      );
    }
    let revertWatcher: ReturnType<typeof setInterval> | undefined;
    const alertRevertPending = new Map<string, number>(); // alert budget: (session, staging stamp) -> the last alert ts
    if (typeof ctx.session.get === "function") {
      revertWatcher = setInterval(() => {
        // The memory bound (0.34.9, the review round 10bis): a budget entry
        // not alerted for > 24h is pruned (a stale staging period). The
        // re-alert cadence lives in the gate below: ONE fyi per 24h per
        // pause - the operator reminder, never the 23-hourly spam.
        const nowMs = Date.now();
        for (const [key, lastAlert] of alertRevertPending) {
          if (nowMs - lastAlert > 24 * 3600_000) alertRevertPending.delete(key);
        }
        // The UNION (0.34.9 round 7, the PO audit point b): the tracker
        // sessions (the stream events) AND the lister seeds (a revert staged
        // PRE-restart - the brainforge case: the stream never saw it).
        for (const sessionID of new Set([
          ...executions.revertingSessions(),
          ...liveSessions.revertingSessions(),
        ])) {
          void ctx.session
            .get({ sessionID })
            .then((info: { revert?: unknown } | null | undefined) => {
              const stillStaged = info?.revert !== undefined && info?.revert !== null;
              if (!stillStaged) {
                // The stream lied (stale): un-hold NOW. The alert budget is
                // keyed by (session, staging stamp) - a re-stage re-opens it
                // with the fresh stamp, no explicit delete rides here.
                executions.unstageRevert(sessionID);
                return;
              }
              const since =
                executions.revertingSince(sessionID) ?? liveSessions.revertingSince?.(sessionID);
              const heldMs = since === undefined ? 0 : Date.now() - since;
              // The once-per-PAUSE (0.34.9 round 10 bis): keyed by (session,
              // staging stamp) - a clear + re-stage (event OR lister seed)
              // opens a NEW period with the fresh stamp. The lister purges the
              // seed before any watcher tick can truth-check a clear, so a
              // session-keyed map would stay stuck across periods. The
              // cadence (0.34.9 round 10ter): ONE fyi per 24h per pause - the
              // value = the last alert ts, the gate re-alerts past 24h.
              const alertKey = `${sessionID}:${since}`;
              const lastAlert = alertRevertPending.get(alertKey);
              if (
                heldMs > revertAlertThresholdMs &&
                (lastAlert === undefined || nowMs - lastAlert > 24 * 3600_000)
              ) {
                alertRevertPending.set(alertKey, nowMs);
                // The ONLY disable (the spec, the round-10 asymmetry): an
                // explicit escalateRole "" disables EVERYTHING - the starvation
                // AND this watcher. Full silence: no fyi, no log line.
                if (options.escalateRole === "") return;
                const age = Math.round(heldMs / 3600_000);
                // The SAME resolution as the starvation path (0.34.9 round 10,
                // the brief fix 3): the deprecated escalateTo override if set,
                // else the role resolver on the box bound to this session.
                const overrideBox = escalateConfigured ? mailboxByName(db, escalateTo!) : null;
                const boundBox = mailboxBySession(db, sessionID);
                const target = overrideBox
                  ? overrideBox
                  : boundBox
                    ? resolveEscalationTarget(db, boundBox.name, {
                        escalateRole: options.escalateRole ?? DEFAULT_ESCALATE_ROLE,
                        ...(options.leadRole !== undefined
                          ? { leadRole: options.leadRole }
                          : { leadRole: DEFAULT_LEAD_ROLE }),
                      })
                    : null;
                // No target: ONE plugin.log line per pause (the brief fix 3)
                // - no mail, no write, no channel guesswork.
                if (!target) {
                  pluginWarn(
                    storeLogDir(db.path),
                    `revert staged ${age}h on session ${sessionID.slice(0, 8)} - wake BLOCKED, no escalation target on this node`,
                  );
                  return;
                }
                // kind fyi (the 0.34.8 rule): the alert NEVER prompts the
                // BLOCKED session (admitted, never executed, replayed on
                // commit = the token burn) - it rides to the target's box.
                deliverMessage(db, {
                  from: "mesh-wake",
                  to_box: target.name,
                  subject: `alert: revert staged ${age}h on session ${sessionID.slice(0, 8)}`,
                  body:
                    `Session ${sessionID.slice(0, 8)} has a STAGED revert - every mesh-mail ` +
                    `is admitted but never executes. Commit or clear the revert to un-hold the wake.`,
                  kind: "fyi",
                });
              }
            })
            .catch((error) => {
              // The session is GONE (dead): un-hold, nothing to wait for.
              // Any other throw (a DB busy transient): the revert state is
              // UNKNOWN - do NOT un-hold (a premature un-hold = the flash
              // burn for nothing), the next 60s tick retries.
              const message = error instanceof Error ? error.message : String(error);
              if (message.includes("not open") || message.includes("does not exist")) {
                executions.unstageRevert(sessionID);
              } else {
                pluginWarn(
                  storeLogDir(db.path),
                  `revert truth-check failed for session ${sessionID.slice(0, 8)} - the state stays held: ${message}`,
                );
              }
            });
        }
      }, 60_000);
      if (typeof revertWatcher.unref === "function") revertWatcher.unref();
    }

    let advertiseHandle: AdvertiseHandle | null = null;
    let browseHandle: { close(): void; refresh(): void } | null = null;
    if (options.advertise !== false) {
      const bonjour = new Bonjour();
      advertiseHandle = advertiseMesh({
        bonjour,
        port,
        node_id: identity.node_id,
        fingerprint: identity.fingerprint,
        public_key: identity.public_key,
      });
      browseHandle = browseMesh({
        bonjour,
        onDiscovered: (peer) => {
          if (peer.node_id !== identity.node_id) {
            upsertDiscoveredPeer(db, peer);
          }
        },
      });
    }

    await ctx.tool.transform((editor) => {
      for (const spec of buildToolSpecs({
        db,
        identity,
        dataDir,
        serverAddress: address,
        port,
        bindKey,
        rebrowse: () => browseHandle?.refresh(),
        fanout,
        worktreeClient,
        spawnFn,
        addressing: addressingOptions(options),
        capa: hostCapa.get,
        projectID: ctx.location.project.id,
        ...(options.spawnMax !== undefined ? { spawnMax: options.spawnMax } : {}),
      })) {
        editor.add({
          name: spec.name,
          description: spec.description,
          input: jsonSchema(spec),
          async execute(args, context) {
            // The session id is only known once a tool runs: capture it so the
            // wake loop can find this session's mailbox (and prompt it).
            if (typeof context?.sessionID === "string" && context.sessionID.length > 0) {
              sessionRef.sessionID = context.sessionID;
              sessionsSeen.add(context.sessionID);
            }
            return { content: await spec.execute(args as Record<string, unknown>, context) };
          },
        });
      }
    });

    // Sessions this instance has seen since boot (mesh tool calls + TUI
    // bind): a COMPLEMENT to the host session list (liveSessions) — a fresh
    // idle session is known through the list before its first tool call.
    // Session records outlive their process — ctx.session.get would call a
    // dead pre-restart session "alive".
    const sessionsSeen = new Set<string>();
    // The dispose flag (hoisted for the trackExecutions loop - the TDZ: the
    // loop reads it before the 771 declaration otherwise).
    let disposed = false;
    const executions = createExecutionTracker(running);
    const trackExecutions = async () => {
      // The re-subscribe loop (0.34.9 round 2, the PO audit): a stream DEATH
      // (the catch) or a FINISHED stream (the iteration ends - the shutdown
      // path) must not end the tracking forever. On every resume the
      // `running` set is RESET and re-synced from the real session statuses
      // (the events lost during the outage = a "running" permanent - the
      // silent brainforge). The loop stops on dispose.
      let backoff = 1_000;
      for (;;) {
        if (disposed) return;
        try {
          for await (const event of ctx.event.subscribe()) {
            executions.observe(event as HostEvent);
            backoff = 1_000; // a live stream resets the backoff
          }
        } catch (error) {
          // The stream died (an error): the retry, the backoff doubles
          // (capped 60s). The warn rides the plugin log (under serve the
          // console is /dev/null).
          pluginWarn(
            storeLogDir(db.path),
            `execution event stream died - re-subscribing in ${backoff / 1000}s: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60_000);
        // The resync (the events lost during the outage are never replayed):
        // running.clear() - the NEXT session.status/busy re-fills it, and a
        // mid-run session re-signals busy within its next step boundary.
        running.clear();
      }
    };
    void trackExecutions();

    // Wake: when unread mail lands in a mailbox whose session lives on this
    // host, inject a prompt so the idle agent reacts without a human relaying.
    // Host-wide: one opencode process (e.g. `opencode serve`) hosts many
    // sessions, each with its own mailbox. Mid-turn sessions are skipped.
    // The outbox sender (refonte P2.6): the due rows are claimed and
    // delivered in the background — the peer conn is resolved FRESH at
    // delivery (a moved peer, a fresh mDNS announce, a re-paired token are
    // picked up without the asking agent ever knowing).
    // The stream client + the hub (refonte 3.1): the SSE streams per peer —
    // the receive side never polls; the outbox pushes over the open streams.
    const dispatch = (eventPeerNodeId: string) => (event: { type: string; data: unknown }) => {
      const d = event.data as {
        from?: string;
        from_box?: string;
        to?: string;
        subject?: string;
        body?: string;
        reply_to?: string;
        kind?: "notify" | "fyi";
        origin_id?: string;
        wake?: boolean;
        task?: {
          id: string;
          group_id?: string | null;
          deadline?: number | null;
          result?: string;
          state?: string;
        };
      };
      if (event.type === "registry") return; // the registry rides its own pusher
      // The spoof gate FIRST (the refonte2-C7): the stream is opened TO an
      // authenticated peer — its events carry ITS node id; a task event
      // claiming another sender is dropped (the owner checks below read
      // the AUTHENTICATED peer id, never the payload header).
      if (d.from !== undefined && d.from !== eventPeerNodeId) return;
      if (event.type === "task-reply" && d.task?.id) {
        const task = getTask(db, d.task.id);
        if (task) {
          // The owner check (the 0.33.3-C): the event must come from the
          // task's TARGET node (the responder) — the column filled at
          // mesh_ask, never a from_box parse.
          if (eventPeerNodeId !== task.target_node) return;
          const VALID_STATES = ["working", "input_required", "completed", "failed", "canceled"];
          const state = (d.task.state ?? "completed") as TaskState;
          if (!VALID_STATES.includes(state)) return;
          replyTask(db, d.task.id, task.to_box, d.task.result ?? "", state);
        }
        // The ACK (the 0.33.3-C): the push alone is at-most-once — the
        // applied origin_id flows back so the sender's row goes sent.
        return d.origin_id ?? null;
      }
      // The task-input stream dispatch (0.34.6, the PO audit round 2): the
      // event MUST be handled HERE and acked — the old fall-through landed
      // in the mail branch (the input became a plain DM, the mirror stayed
      // paused, the ack swallowed the outbox row: the POST fallback never
      // ran). The check = the ASKER node (the feed = the asker's
      // prerogative — the stream mirror of the /task-input owner check).
      if (event.type === "task-input" && d.task?.id) {
        const task = getTask(db, d.task.id);
        if (!task || (task.asker_node ?? null) !== eventPeerNodeId) return;
        handleTaskInput(db, {
          type: "task-input",
          task: { id: d.task.id, result: d.task.result ?? "", state: "working" },
        } as never);
        return d.origin_id ?? null;
      }
      if (event.type === "task-ask" && d.task?.id) {
        handleTaskAsk(
          db,
          {
            node_id: eventPeerNodeId,
            to_box: d.to ?? "",
            from_box: d.from_box ?? null,
            subject: d.subject ?? "",
            body: d.body ?? "",
            origin_id: d.origin_id ?? "",
            type: "task-ask",
            task: {
              id: d.task.id,
              from_box: d.from_box ?? null,
              to_box: d.to ?? "",
              question: d.body ?? "",
              group_id: d.task.group_id ?? null,
              deadline: d.task.deadline ?? null,
              ...(d.task.result !== undefined ? { result: d.task.result } : {}),
              state: (d.task.state ?? "completed") as TaskState,
            },
          } as OutboxPayload,
          // The asking NODE from the authenticated stream (the 0.33.3-B).
          eventPeerNodeId,
        );
        // The ACK: idempotent — an already-mirrored ask acks too (the
        // resend of the same ask must not starve the sender's row).
        return d.origin_id ?? null;
      }
      // The SAME validation as /mail (the refonte2-C7) ran at the top: the
      // task branches already dropped a spoofed sender.
      // The applied origin_id returns: the stream client ACKs it (the
      // refonte2-P1 — the push alone is at-most-once).
      const applied = deliverMessage(db, {
        from: d.from ?? "",
        from_box: d.from_box ?? null,
        to_box: d.to ?? null,
        subject: d.subject ?? "",
        body: d.body ?? "",
        reply_to: d.reply_to ?? null,
        kind: d.kind ?? "notify",
        origin_id: d.origin_id ?? null,
        // The addressed DM wakes (0.34.1): the stream dispatch dropped the
        // wake the same way POST /mail did - a cross-host DM never reached
        // the pool gate as wakeable (the wake-dead incident).
        wake: d.wake === true || addressedNotifyWake(d.kind ?? "notify", d.to ?? null),
      });
      return applied.ok ? (d.origin_id ?? null) : null;
    };
    // The client lifecycle (the refonte2-A3): ONE client per pair EVER —
    // the client manages its own reconnection; openStreams creates only if
    // absent AND never created (a dropped client keeps reconnecting alone:
    // a fresh client on the next tick would multiply the loops on an
    // unstable link). everClients holds EVERY handle ever created — the
    // dispose stops them all (the dropped ones are not in the live map).
    const everClients = new Map<string, { stop(): void }>();
    const streamClients = new Map<string, { stop(): void }>();
    // The client KEY (the refonte2-P5): node + url + pk + the token hash —
    // a RE-PAIRED peer (a new token) or a moved peer (a new url/key)
    // INVALIDATES the old client: stop it, create a fresh one (the old one
    // looped on 401/pin-mismatch forever until restart).
    const clientKey = (nodeId: string, conn: { url: string; pk: string | null }, token: string) =>
      `${nodeId}|${conn.url}|${conn.pk ?? ""}|${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
    const openStreams = (): void => {
      for (const peer of listPeers(db)) {
        if (!peer.paired) continue;
        const conn = resolvePeerTarget(db, peer.node_id);
        if (!conn) continue;
        const token = findSendablePeer(db, peer.node_id)?.token ?? "";
        const key = clientKey(peer.node_id, conn, token);
        const existing: { stop(): void; key?: string } | undefined = streamClients.get(
          peer.node_id,
        );
        if (existing && existing.key === key) continue;
        // The key CHANGED (a re-pair, a move): stop the stale client — its
        // reconnect loop would hit 401/pin-mismatch forever.
        if (existing) {
          existing.stop();
          streamClients.delete(peer.node_id);
        }
        const client: { stop(): void; key?: string } = openPeerStream(
          {
            url: conn.url,
            ...(conn.tls ? { tls: true } : {}),
            ...(conn.pk !== null ? { pk: conn.pk } : {}),
            token,
            from: identity.node_id,
            proof: pairingProof(identity, token),
          },
          {
            onEvent: dispatch(peer.node_id),
            ack: (originId: string) =>
              void ackEvent(
                {
                  url: conn.url,
                  ...(conn.tls ? { tls: true } : {}),
                  ...(conn.pk !== null ? { pk: conn.pk } : {}),
                  token,
                  from: identity.node_id,
                  proof: pairingProof(identity, token),
                },
                originId,
              ),
            onDrop: () => streamClients.delete(peer.node_id),
          },
        );
        client.key = key;
        // The registry re-push (the 0.33.3-F): a FRESH stream client (the
        // setup, a reconnect, a re-pair) pushes this node's COMPLETE local
        // registry to the peer — the post-reboot convergence needs no
        // drain, the federated rows refresh on the wire.
        void syncRegistryToPeers(db, identity);
        everClients.set(peer.node_id, client);
        streamClients.set(peer.node_id, client);
      }
    };
    openStreams();

    const outboxSender =
      options.wake === false
        ? undefined
        : startOutboxSender(
            db,
            identity,
            () => {
              browseHandle?.refresh();
              openStreams();
            },
            1_000,
            hub,
          );

    const wake = startWakeLoop({
      db,
      onTick: async () => {
        // The outbox sweep: GONE from the tick (the refonte2-B4 — the
        // background sender owns the delivery; the queueOutbox nudge wakes
        // it). The tick keeps: the streams for the new pairings.
        openStreams();
      },
      ...(options.wake === false ? { intervalMs: 0 } : {}),
      ...(options.wakeIntervalMs !== undefined ? { intervalMs: options.wakeIntervalMs } : {}),
      ...(options.wakePools !== undefined ? { wakePools: options.wakePools } : {}),
      ...(options.debugWake ? { debugWake: true } : {}),
      sessionKnown: (sessionID) => sessionsSeen.has(sessionID) || liveSessions.has(sessionID),
      sessionRunning: (sessionID) => running.has(sessionID),
      sessionReverting: (sessionID) =>
        executions.isReverting(sessionID) || liveSessions.isReverting(sessionID),
      // The role resolver (0.34.9): both roles reach the wake loop - the
      // deprecated escalateTo override rides too (the warn at load).
      ...(options.escalateRole !== undefined ? { escalateRole: options.escalateRole } : {}),
      ...(options.leadRole !== undefined ? { leadRole: options.leadRole } : {}),
      ...(options.escalateTo !== undefined ? { escalateTo: options.escalateTo } : {}),
      prompt: (sessionID, text, messageID, description, kind) => {
        // The refonte2-C4: the SYNTHETIC delivery when the host supports it
        // (opencode >= 2.4: a synthetic message, not a user one; the
        // transport-retry idempotency key = the explicit id, unchanged).
        // notify: delivery "steer" + resume true (the session wakes now);
        // fyi: resume FALSE (delivered at the next run, ZERO turns).
        if (typeof ctx.session.synthetic === "function") {
          return ctx.session.synthetic({
            sessionID,
            id: messageID,
            text,
            description: description ?? null,
            delivery: "steer",
            resume: kind !== "fyi",
          });
        }
        const input = { sessionID, id: messageID, text, delivery: "queue" as const };
        return ctx.session.prompt(input);
      },
    });

    // The revert commit/clear nudges the loop (0.34.8: the resumed claim
    // does not wait the next interval tick - the e2e 1b asserts the run
    // starts < 2s after the commit).
    executions.onCleared(() => wake.nudge());

    // Standing anti-narration directive in every session's system prompt: the
    // v2 session context hook is the supported injection point (the context's
    // `system` parts are mutable). Disposed with the plugin so a hot-swapped
    // orphan cannot inject the line twice.
    const guidance = await ctx.session.hook("context", (input) => {
      input.system.push({ type: "text", text: MESH_GUIDANCE });
    });

    // Live snapshot for the TUI sidebar: one compact read over the mesh state.
    // Sidebar collapse state is persisted HERE (raw storage domain, escaped
    // key) because the TUI-side storage.store() throws for scoped plugin ids
    // (anomalyco/opencode#62634).
    const sidebarPersist = createDurableStore(ctx.storage, "@log0u7/opencode-mesh", "mesh-sidebar");
    const rpc = await ctx.rpc.register(MeshRpc, {
      snapshot: async (input: unknown) => {
        const sessionID =
          typeof input === "object" && input !== null && "sessionID" in input
            ? (input as { sessionID: unknown }).sessionID
            : undefined;
        const sessionBoxes =
          typeof sessionID === "string" && sessionID.length > 0
            ? mailboxesBySession(db, sessionID)
            : [];
        const boxes = listMailboxes(db);
        const pools: Record<string, string[]> = {};
        for (const box of boxes) {
          for (const pool of box.pools) {
            const members = pools[pool] ?? [];
            members.push(box.name);
            pools[pool] = members;
          }
        }
        const capa = await hostCapa.get().catch(() => undefined);
        return snapshotFromMesh({
          identity,
          ...(capa !== undefined ? { capa } : {}),
          peers: listPeers(db),
          locks: listLocks(db, { now: Date.now() }),
          server: `${address}:${port}`,
          hats: sessionBoxes.map((box) => ({
            name: box.name,
            role: box.role,
            unread: unreadBoxCount(db, box.name),
          })),
          mailboxes: boxes.map((box) => ({
            name: box.name,
            role: box.role,
            pools: [...box.pools],
            primary_pool: box.primary_pool,
            age_s: Math.max(0, Math.round((Date.now() - box.last_seen) / 1000)),
          })),
          pools,
        });
      },
      bind: async (input: unknown) => {
        const sessionID =
          typeof input === "object" && input !== null && "sessionID" in input
            ? (input as { sessionID: unknown }).sessionID
            : undefined;
        if (typeof sessionID === "string" && sessionID.length > 0) {
          sessionRef.sessionID = sessionID;
          sessionsSeen.add(sessionID);
          // NO dynamic re-bind: opencode sessions are durable — they resume
          // with the same id after a restart, so stamped boxes stay
          // correctly bound to their registration session forever. Recovery
          // after a lost identity goes through the agent's first-turn
          // mesh_register (AGENTS.md check-in). Earlier versions re-bound on
          // every bind, which let the first rendered tab steal every hat at
          // boot. The OPTIONAL static mailbox still re-applies here: it is
          // explicit configuration, and it follows the window on purpose.
          if (options.mailbox !== undefined) {
            const existing = mailboxByName(db, options.mailbox);
            if (!existing || existing.session_id !== sessionID) {
              registerMailbox(db, {
                name: options.mailbox,
                session_id: sessionID,
                ...(options.mailboxRole !== undefined ? { role: options.mailboxRole } : {}),
                now: Date.now(),
              });
            }
          }
        }
        return { bound: true };
      },
      sidebar: async () => {
        const state = await sidebarPersist.load<{ collapsed: boolean }>();
        // Default folded (0.24.4): nothing persisted renders collapsed; the
        // user's toggle persists on top of that initial value.
        return { collapsed: state?.collapsed ?? true };
      },
      set_sidebar: async (input: unknown) => {
        const collapsed =
          typeof input === "object" && input !== null && "collapsed" in input
            ? (input as { collapsed: unknown }).collapsed === true
            : false;
        await sidebarPersist.save({ collapsed });
        return { collapsed };
      },
      // The /mesh board slice (0.34.0): the pool board through the same
      // boardGet read the mesh_board_get tool serves.
      board: async (input: unknown) => {
        const pool =
          typeof input === "object" && input !== null && "pool" in input
            ? (input as { pool?: unknown }).pool
            : undefined;
        return {
          rows: boardGet(db, typeof pool === "string" && pool.length > 0 ? pool : undefined).map(
            ({ box, line }) => ({ box, line }),
          ),
        };
      },
      // The /mesh inbox slice (0.34.0): the unread deliveries of one mailbox
      // (or every local mailbox), OLDEST FIRST ACROSS BOXES (the audit round:
      // the per-box concat let the first boxes hog the cap), capped at 10
      // rows, the total kept.
      inbox: async (input: unknown) => {
        const box =
          typeof input === "object" && input !== null && "box" in input
            ? (input as { box?: unknown }).box
            : undefined;
        const boxes =
          typeof box === "string" && box.length > 0
            ? [box]
            : listLocalOnlyMailboxes(db).map((b) => b.name);
        const all = boxes
          .flatMap((name) =>
            unreadForBox(db, name).map((row) => ({
              box: name,
              from_box: row.from_box,
              subject: row.subject,
              created_at: row.created_at,
            })),
          )
          .sort((a, b) => a.created_at - b.created_at)
          .map((row) => ({
            box: row.box,
            from_box: row.from_box,
            subject: row.subject,
            age_s: Math.max(0, Math.round((Date.now() - row.created_at) / 1000)),
          }));
        return { rows: all.slice(0, 10), total: all.length };
      },
    });

    // Idempotent: a double dispose (host hot-swap racing a manual cleanup)
    // must not double-close the database or re-clear cleared timers.
    const cleanup = async () => {
      if (disposed) return;
      disposed = true;
      wake.stop();
      outboxSender?.stop();
      hub?.stop();
      // EVERY client ever created stops: the live ones AND the dropped ones
      // still reconnecting on their own loop.
      for (const s of everClients.values()) s.stop();
      memorySyncPusher?.stop();
      liveSessions.stop();
      stopAllWorkers(db);
      advertiseHandle?.close();
      browseHandle?.close();
      // The revert truth-check timer: stopped BEFORE db.close() (a late tick
      // would call deliverMessage on a closed DB).
      if (revertWatcher) clearInterval(revertWatcher);
      rpc.dispose();
      await guidance?.dispose();
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        ...(insecureServer !== undefined
          ? [new Promise<void>((resolve) => insecureServer.close(() => resolve()))]
          : []),
      ]);
      db.close();
    };
    return cleanup;
  },
});

function jsonSchema(spec: ToolSpec): {
  type: "object";
  properties: Record<string, { type: string; description: string; items?: { type: string } }>;
  required?: string[];
  additionalProperties: false;
} {
  const properties: Record<
    string,
    { type: string; description: string; items?: { type: string } }
  > = {};
  for (const field of spec.fields) {
    properties[field.name] =
      field.type === "array"
        ? { type: "array", items: { type: "string" }, description: field.description }
        : { type: field.type, description: field.description };
  }
  const required = spec.fields.filter((f) => f.required).map((f) => f.name);
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}
