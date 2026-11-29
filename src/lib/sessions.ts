// Live session discovery for the wake loop. Since opencode 2.4.0 the TUI
// plugin slot can fail to load (its @opentui peer range), which stopped the
// tab-render bind and left the old sessionsSeen set empty: idle sessions were
// never woken. The setup context exposes the host's paginated session list
// (ctx.session.list, GET /session — @opencode/plugin >= 2.3), so liveness no
// longer depends on the TUI: one snapshot every interval, chained cursors,
// archived sessions excluded. sessionsSeen (tool calls + TUI bind) stays as a
// complement, never the sole source.

export type SessionListPage = {
  data: Array<{
    id: string;
    time?: { archived?: number };
    /** opencode 2.4.2: present = a revert is STAGED (the synthetic prompts
     * are admitted but never executed - the wake holds the claim). */
    revert?: unknown;
  }>;
  cursor?: { next?: string | null };
};

export type SessionListerOptions = {
  /** The host's paginated session list (ctx.session.list). Absent on hosts
   * that predate it: the lister then knows nothing and wake liveness falls
   * back to sessionsSeen alone. */
  list?: (input: { cursor?: string }) => Promise<SessionListPage>;
  /** Milliseconds between snapshots. Default 10000. */
  intervalMs?: number;
  /** A failed snapshot keeps the previous one (stale liveness is harmless:
   * the wake then prompts a dead session and the host refuses it). */
  onError?: (error: unknown) => void;
};

export type SessionLister = {
  /** Was this session live on this host at the last successful snapshot? */
  has(sessionID: string): boolean;
  /** A revert staged on this session (the 0.34.8 boot scan): the synthetic
   * prompts will not execute - the wake holds the claim. */
  isReverting(sessionID: string): boolean;
  /** The seeded sessions (0.34.9): the truth-check watcher iterates them
   * (a revert staged PRE-restart = the brainforge case). */
  revertingSessions(): Array<string>;
  /** When the revert was staged (the watcher reads it for the 6h alert). */
  revertingSince?(sessionID: string): number | undefined;
  stop(): void;
};

export const DEFAULT_SESSION_LIST_INTERVAL_MS = 10_000;
/** Hard cap on cursor chain walks: a buggy host cursor must not spin forever. */
const MAX_PAGES = 100;

export function startSessionLister(options: SessionListerOptions): SessionLister {
  const interval = options.intervalMs ?? DEFAULT_SESSION_LIST_INTERVAL_MS;
  const live = new Set<string>();
  const reverting = new Set<string>();
  const revertingSince = new Map<string, number>();
  let stopped = false;

  const refresh = async (): Promise<void> => {
    if (!options.list) return;
    const snapshot = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const res = await options.list(cursor === undefined ? {} : { cursor });
      for (const session of res.data) {
        if (session.time?.archived !== undefined) continue;
        snapshot.add(session.id);
        // The revert seed (0.34.8): the field present = staged (the boot
        // scan - a revert staged before this process started is invisible
        // to the event stream).
        if (session.revert !== undefined) {
          reverting.add(session.id);
          // The seed ONLY when absent (0.34.9 round 10): the refresh runs
          // every 10s - re-stamping would reset the age of a pre-boot revert
          // to 0 on EVERY refresh and the 6h operator alert would never fire
          // (the brainforge case: staged 43h, the age never exceeded 10s).
          if (!revertingSince.has(session.id)) {
            revertingSince.set(session.id, Date.now());
          }
        } else {
          reverting.delete(session.id);
          revertingSince.delete(session.id);
        }
      }
      const next = res.cursor?.next;
      if (typeof next !== "string" || next.length === 0) break;
      cursor = next;
    }
    live.clear();
    for (const id of snapshot) live.add(id);
  };

  const tick = (): void => {
    if (stopped) return;
    void refresh().catch((error) => options.onError?.(error));
  };

  tick();
  const timer = setInterval(tick, interval);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return {
    has: (sessionID) => live.has(sessionID),
    isReverting: (sessionID) => reverting.has(sessionID),
    revertingSessions: () => [...reverting],
    revertingSince: (sessionID) => revertingSince.get(sessionID),
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
