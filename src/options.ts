import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { SpawnFn } from "./lib/spawn.js";
import type { WorktreeClient } from "./lib/worktree.js";
import type { AddressOptions, ProvidersConfig } from "./lib/providers.js";

// Shared option plumbing for both host generations. This module sits in the
// STATIC import graph of the package (the v2 adapter imports it directly), so
// it must never import a host-provided package: see scripts/smoke-dist.mjs.

export type PluginOptions = {
  dataDir?: string;
  port?: number;
  bind?: "loopback" | "lan";
  advertise?: boolean;
  /** Optional declarative mailbox for this instance (re-bound at every TUI
   * bind, after the dynamic instance-keyed boxes: last act wins). */
  mailbox?: string;
  /** Informational role stored with the declarative mailbox. */
  mailboxRole?: string;
  /** Disable the mailbox wake loop (default: enabled). */
  wake?: boolean;
  /** Wake poll interval in ms (default 5000). */
  wakeIntervalMs?: number;

  /** Wake on pool broadcasts too (default false): only direct mail wakes,
   * fanouted pool mail is read on natural turns or via mesh_journal. Since
   * 0.17.0 a sender can flag one broadcast wake:true; this option wakes
   * every broadcast. */
  wakePools?: boolean;
  /** One diagnostic line per wake flash (the ghost-counter hunt). */
  debugWake?: boolean;
  /** The escalation target mailbox (the box starved through
   * ESCALATE_AFTER_MUTE_CYCLES alerts it). Default: DISABLED (unset = no
   * escalation claim, no write, no warn)." */
  /** DEPRECATED (0.34.9): the escalation target resolves by ROLE (see
   * escalateRole/leadRole). This override is kept for one release, a warn
   * fires at load. */
  escalateTo?: string;
  /** The mailbox role that receives the starvation escalations (default
   * "orchestrator", the PLAYBOOK l.86). Empty string disables the whole
   * escalation. */
  escalateRole?: string;
  /** The mailbox role of the TEAM LEAD fallback (default "lead", the
   * PLAYBOOK l.135): the lead of the starved box's primary_pool, when no
   * orchestrator exists. */
  leadRole?: string;
  /** Serve TLS on the mesh port (default true). */
  tls?: boolean;
  /** Open a documented plain-HTTP side channel on port+1 (default false). */
  insecureHttp?: boolean;
  /** Push the local shareable-memory outbox to paired peers (default true).
   * Reception of peers' pushes is always on: only the outbound loop is gated. */
  memorySync?: boolean;
  /** Outbox push cadence in minutes (default 15). 0 disables the push loop. */
  memorySyncInterval?: number;
  /** Per-provider toggles for the address providers (default: all enabled). */
  providers?: ProvidersConfig;
  /** Static addresses of tunnels without a CLI (WireGuard/IPsec/any VPN this
   * instance manages), advertised alongside the provider-discovered IPs. */
  addresses?: string[];
  /** Render the sidebar glyphs (≡ ⌂ ⇄); default true. false swaps them for
   * lowercase dim text labels (pools, fleet, peers), the fallback for
   * terminals that draw ambiguous-width glyphs double-cell and glue the next
   * character. */
  icons?: boolean;
  /** Maximum concurrently running enrolled workers (spawned with a name,
   * 0.23.0); mesh_spawn refuses beyond it. Default 4. Plain headless workers
   * do not count. */
  spawnMax?: number;
  /** Distant spawn (0.24.0): accept signed mesh_spawn(node=…) requests from
   * paired peers on POST /spawn. Default FALSE (deny-by-default): a peer only
   * births agents here after the operator opted in. */
  acceptSpawn?: boolean;
  /** Max enrolled workers ONE requesting peer may keep running here
   * (0.24.0). Default 2. */
  spawnQuotaPeer?: number;
  /** Distant spawn (0.24.7): destination base for the worktrees created by
   * mesh_spawn(node=…) requests accepted on this peer — where spawned agents
   * are born. Default: the host's own opencode worktree base. */
  spawnWorktreeBase?: string;
  worktreeClient?: WorktreeClient;
  spawnFn?: SpawnFn;
};

/** The addressing slice of validated options, handed to the tools context. */
export function addressingOptions(options: PluginOptions): AddressOptions {
  return {
    ...(options.providers !== undefined ? { providers: options.providers } : {}),
    ...(options.addresses !== undefined ? { addresses: options.addresses } : {}),
  };
}

// Validate the host-supplied options once, at the boundary. A typo'd port or
// bind used to surface as a late, cryptic failure (EADDRINUSE, a bind on the
// wrong interface, or a data dir at the filesystem root); fail clearly here.
export function parseOptions(raw: PluginOptions | undefined): PluginOptions {
  const options: PluginOptions = {};
  // `null` is treated as "no options" (the old code tolerated it); a non-object
  // is a programming error. Unknown keys are ignored on purpose: a host may pass
  // its own option bag, and forward-compat beats rejecting a typo'd `datadir`.
  if (raw === undefined || raw === null) {
    return options;
  }
  if (typeof raw !== "object") {
    throw new Error("opencode-mesh: options must be an object");
  }
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir !== "string" || raw.dataDir.length === 0) {
      throw new Error("opencode-mesh: options.dataDir must be a non-empty string");
    }
    options.dataDir = raw.dataDir;
  }
  if (raw.port !== undefined) {
    if (
      typeof raw.port !== "number" ||
      !Number.isInteger(raw.port) ||
      raw.port < 0 ||
      raw.port > 65535
    ) {
      throw new Error("opencode-mesh: options.port must be an integer between 0 and 65535");
    }
    options.port = raw.port;
  }
  if (raw.bind !== undefined) {
    if (raw.bind !== "loopback" && raw.bind !== "lan") {
      throw new Error('opencode-mesh: options.bind must be "loopback" or "lan"');
    }
    options.bind = raw.bind;
  }
  if (raw.advertise !== undefined) {
    if (typeof raw.advertise !== "boolean") {
      throw new Error("opencode-mesh: options.advertise must be a boolean");
    }
    options.advertise = raw.advertise;
  }
  if (raw.wake !== undefined) {
    if (typeof raw.wake !== "boolean") {
      throw new Error("opencode-mesh: options.wake must be a boolean");
    }
    options.wake = raw.wake;
  }
  if (raw.mailbox !== undefined) {
    if (typeof raw.mailbox !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(raw.mailbox)) {
      throw new Error(
        "opencode-mesh: options.mailbox must be 1-64 chars of letters, digits, . _ -",
      );
    }
    options.mailbox = raw.mailbox;
  }
  if (raw.mailboxRole !== undefined) {
    if (typeof raw.mailboxRole !== "string" || raw.mailboxRole.length === 0) {
      throw new Error("opencode-mesh: options.mailboxRole must be a non-empty string");
    }
    options.mailboxRole = raw.mailboxRole;
  }
  if (raw.wakeIntervalMs !== undefined) {
    if (
      typeof raw.wakeIntervalMs !== "number" ||
      !Number.isInteger(raw.wakeIntervalMs) ||
      raw.wakeIntervalMs <= 0
    ) {
      throw new Error("opencode-mesh: options.wakeIntervalMs must be a positive integer");
    }
    options.wakeIntervalMs = raw.wakeIntervalMs;
  }
  if (raw.wakePools !== undefined) {
    if (typeof raw.wakePools !== "boolean") {
      throw new Error("opencode-mesh: options.wakePools must be a boolean");
    }
    options.wakePools = raw.wakePools;
  }
  if (raw.debugWake !== undefined) {
    if (typeof raw.debugWake !== "boolean") {
      throw new Error("opencode-mesh: options.debugWake must be a boolean");
    }
    options.debugWake = raw.debugWake;
  }
  if (raw.escalateTo !== undefined) {
    if (typeof raw.escalateTo !== "string" || raw.escalateTo.length === 0) {
      throw new Error("opencode-mesh: options.escalateTo must be a non-empty string");
    }
    options.escalateTo = raw.escalateTo;
  }
  if (raw.escalateRole !== undefined) {
    if (typeof raw.escalateRole !== "string") {
      throw new Error("opencode-mesh: options.escalateRole must be a string");
    }
    options.escalateRole = raw.escalateRole;
  }
  if (raw.leadRole !== undefined) {
    if (typeof raw.leadRole !== "string") {
      throw new Error("opencode-mesh: options.leadRole must be a string");
    }
    options.leadRole = raw.leadRole;
  }
  if (raw.tls !== undefined) {
    if (typeof raw.tls !== "boolean") {
      throw new Error("opencode-mesh: options.tls must be a boolean");
    }
    options.tls = raw.tls;
  }
  if (raw.insecureHttp !== undefined) {
    if (typeof raw.insecureHttp !== "boolean") {
      throw new Error("opencode-mesh: options.insecureHttp must be a boolean");
    }
    options.insecureHttp = raw.insecureHttp;
  }
  if (raw.memorySync !== undefined) {
    if (typeof raw.memorySync !== "boolean") {
      throw new Error("opencode-mesh: options.memorySync must be a boolean");
    }
    options.memorySync = raw.memorySync;
  }
  if (raw.memorySyncInterval !== undefined) {
    if (
      typeof raw.memorySyncInterval !== "number" ||
      !Number.isInteger(raw.memorySyncInterval) ||
      raw.memorySyncInterval < 0
    ) {
      throw new Error(
        "opencode-mesh: options.memorySyncInterval must be a non-negative integer (minutes, 0 = off)",
      );
    }
    options.memorySyncInterval = raw.memorySyncInterval;
  }
  if (raw.providers !== undefined) {
    if (typeof raw.providers !== "object" || raw.providers === null) {
      throw new Error("opencode-mesh: options.providers must be an object");
    }
    const toggles = raw.providers as ProvidersConfig;
    for (const key of ["tailscale", "netbird", "zerotier"] as const) {
      if (toggles[key] !== undefined && typeof toggles[key] !== "boolean") {
        throw new Error(`opencode-mesh: options.providers.${key} must be a boolean`);
      }
    }
    options.providers = toggles;
  }
  if (raw.addresses !== undefined) {
    if (
      !Array.isArray(raw.addresses) ||
      !raw.addresses.every((addr) => typeof addr === "string" && addr.length > 0)
    ) {
      throw new Error("opencode-mesh: options.addresses must be an array of non-empty strings");
    }
    options.addresses = raw.addresses;
  }
  if (raw.icons !== undefined) {
    if (typeof raw.icons !== "boolean") {
      throw new Error("opencode-mesh: options.icons must be a boolean");
    }
    options.icons = raw.icons;
  }
  if (raw.spawnMax !== undefined) {
    if (typeof raw.spawnMax !== "number" || !Number.isInteger(raw.spawnMax) || raw.spawnMax < 1) {
      throw new Error("opencode-mesh: options.spawnMax must be a positive integer");
    }
    options.spawnMax = raw.spawnMax;
  }
  if (raw.acceptSpawn !== undefined) {
    if (typeof raw.acceptSpawn !== "boolean") {
      throw new Error("opencode-mesh: options.acceptSpawn must be a boolean");
    }
    options.acceptSpawn = raw.acceptSpawn;
  }
  if (raw.spawnQuotaPeer !== undefined) {
    if (
      typeof raw.spawnQuotaPeer !== "number" ||
      !Number.isInteger(raw.spawnQuotaPeer) ||
      raw.spawnQuotaPeer < 1
    ) {
      throw new Error("opencode-mesh: options.spawnQuotaPeer must be a positive integer");
    }
    options.spawnQuotaPeer = raw.spawnQuotaPeer;
  }
  if (raw.spawnWorktreeBase !== undefined) {
    if (typeof raw.spawnWorktreeBase !== "string" || raw.spawnWorktreeBase.length === 0) {
      throw new Error("opencode-mesh: options.spawnWorktreeBase must be a non-empty string");
    }
    options.spawnWorktreeBase = raw.spawnWorktreeBase;
  }
  // Opaque collaborators are passed through untouched: the plugin cannot
  // validate a client or spawn function beyond its nominal type.
  if (raw.worktreeClient !== undefined) {
    options.worktreeClient = raw.worktreeClient;
  }
  if (raw.spawnFn !== undefined) {
    options.spawnFn = raw.spawnFn;
  }
  return options;
}

export function defaultDataDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || join(homeDir(), ".local", "share");
  return join(dataHome, "opencode-mesh");
}

// `os.homedir()` / `os.tmpdir()` replace the old empty-string fallback, which
// produced a path at the filesystem root (`/.local/share/...`) when HOME was
// unset or blank.
function homeDir(): string {
  return process.env.HOME || homedir() || tmpdir();
}
