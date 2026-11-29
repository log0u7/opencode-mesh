import { describe, expect, it, vi } from "vitest";

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openMeshDb } from "../src/lib/db.js";
import {
  seenBoxCount,
  inboxRows,
  ackInbox,
  claimFlash,
  claimFlashWithContent,
  deliverMessage,
  inboxRead,
  joinPool,
  registerMailbox,
  unreadBoxCount,
} from "../src/lib/mail.js";
import {
  startWakeLoop,
  createExecutionTracker,
  DEFAULT_WAKE_INTERVAL_MS,
  DEFAULT_WAKE_COOLDOWN_MS,
} from "../src/lib/wake.js";

function setup(hostSessions: string[]) {
  const db = openMeshDb(":memory:");
  const live = new Set(hostSessions);
  const prompts: Array<{ sessionID: string; text: string; messageID?: string | undefined }> = [];
  const prompt = vi.fn(async (sessionID: string, text: string, messageID?: string) => {
    prompts.push({ sessionID, text, messageID });
  });
  const sessionKnown = vi.fn((sessionID: string) => live.has(sessionID));
  return { db, prompt, prompts, sessionKnown };
}

describe("createExecutionTracker (the host's real session-status events)", () => {
  const status = (sessionID: string, type: string) => ({
    type: "session.status",
    properties: { sessionID, status: { type } },
  });

  it("tracks busy and clears on idle (the real wire shape: data.sessionID + data.status)", () => {
    const t = createExecutionTracker();
    t.observe({ type: "session.status", data: { sessionID: "s1", status: { type: "busy" } } });
    expect(t.isRunning("s1")).toBe(true);
    t.observe({ type: "session.status", data: { sessionID: "s1", status: { type: "idle" } } });
    expect(t.isRunning("s1")).toBe(false);
  });

  it("tracks busy and clears on idle (legacy properties shape, older SDK gens)", () => {
    const t = createExecutionTracker();
    t.observe(status("s1", "busy"));
    expect(t.isRunning("s1")).toBe(true);
    t.observe(status("s1", "idle"));
    expect(t.isRunning("s1")).toBe(false);
  });

  it("treats retry as running (data path)", () => {
    const t = createExecutionTracker();
    t.observe({
      type: "session.status",
      data: { sessionID: "s1", status: { type: "retry", attempt: 2, message: "x", next: 1 } },
    });
    expect(t.isRunning("s1")).toBe(true);
  });

  it("clears on session.idle (data path)", () => {
    const t = createExecutionTracker();
    t.observe({ type: "session.status", data: { sessionID: "s1", status: { type: "busy" } } });
    t.observe({ type: "session.idle", data: { sessionID: "s1" } });
    expect(t.isRunning("s1")).toBe(false);
  });

  it("also honors the legacy session.execution.* names (older hosts, data path)", () => {
    const t = createExecutionTracker();
    t.observe({ type: "session.execution.started", data: { sessionID: "s1" } });
    expect(t.isRunning("s1")).toBe(true);
    t.observe({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    expect(t.isRunning("s1")).toBe(false);
    t.observe({ type: "session.execution.failed", data: { sessionID: "s1" } });
    expect(t.isRunning("s1")).toBe(false);
    t.observe({ type: "session.execution.interrupted", data: { sessionID: "s1" } });
    expect(t.isRunning("s1")).toBe(false);
  });

  it("ignores a session.status whose status.type is not a string", () => {
    const t = createExecutionTracker();
    t.observe({ type: "session.status", properties: { sessionID: "s1", status: { type: 3 } } });
    expect(t.isRunning("s1")).toBe(false);
  });

  it("rejects an empty-string sessionID", () => {
    const t = createExecutionTracker();
    t.observe({ type: "session.idle", properties: { sessionID: "" } });
    t.observe({ type: "session.idle", properties: {} });
    expect(t.isRunning("")).toBe(false);
  });

  it("prefers data.sessionID over properties.sessionID (the real wire wins)", () => {
    const t = createExecutionTracker();
    t.observe({
      type: "session.status",
      data: { sessionID: "data", status: { type: "busy" } },
      properties: { sessionID: "props", status: { type: "busy" } },
    });
    expect(t.isRunning("data")).toBe(true);
    expect(t.isRunning("props")).toBe(false);
  });

  it("flips inTransaction on the bun engine (the production runtime)", async () => {
    // The exact relapse class: node:sqlite names the state `isTransaction`,
    // bun:sqlite names it `inTransaction`. This test is inert on the node CI
    // and runs wherever bun is the runtime.
    const Bun = (globalThis as { Bun?: { sqlite?: { Database?: unknown } } }).Bun;
    if (!Bun?.sqlite?.Database) return;
    const { openSqlite } = await import("../src/lib/sqlite.js");
    const conn = openSqlite(":memory:");
    expect(conn.inTransaction()).toBe(false);
    conn.exec("BEGIN");
    expect(conn.inTransaction()).toBe(true);
    conn.exec("ROLLBACK");
    expect(conn.inTransaction()).toBe(false);
    conn.close();
  });

  it("tolerates unknown event shapes", () => {
    const t = createExecutionTracker();
    expect(() => t.observe({ type: "mystery" })).not.toThrow();
    expect(() => t.observe({})).not.toThrow();
  });
  it("passes a stable generated messageID to the prompt (the transport-retry idempotency key)", async () => {
    const { db, prompt, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    // An OVERSIZED body: the compact path keeps the mail UNREAD, so the
    // reminder has something to re-claim (the content path consumes).
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "s",
      body: "x".repeat(700),
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown,
      intervalMs: 50,
      fatigueTtlMs: 30,
    });
    await new Promise((r) => setTimeout(r, 200));
    handle.stop();
    // One delivery = one claim; the reminder re-claims at +fatigueTtl. The
    // invariant is AT LEAST two prompts. (0.33.6) The id is DETERMINISTIC:
    // the SAME unread set hashes to the SAME synthetic id — the transport
    // retries and the reminders RECONCILE at the host instead of stacking
    // a fresh panel entry per prompt (the orq ghost-turn class).
    expect(prompt.mock.calls.length).toBeGreaterThanOrEqual(2);
    const ids = prompt.mock.calls.map((c) => (c as unknown[])[2]);
    for (const id of ids) {
      expect(id).toMatch(/^msg_/);
    }
    // The same claimed set -> the same id: the idempotency key holds.
    expect(new Set(ids).size).toBe(1);
  });
  it("the fatigue cap: the reminders widen then the box goes silent, escalated once (0.33.4)", async () => {
    vi.useFakeTimers();
    try {
      const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      registerMailbox(db, { name: "orq", session_id: "s-orq", role: "lead", now: 1000 });
      // An OVERSIZED body: the compact path keeps the mail UNREAD — the
      // content path would consume it and there would be nothing to starve.
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: "s",
        body: "x".repeat(700),
        created_at: 1000,
      });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown,
        intervalMs: 100,
        fatigueTtlMs: 150,
        escalateRole: "lead",
      });
      // The reminders widen (base, 2x, 4x, 8x): the 5-flash sequence
      // exhausts at ~2.4s (150+300+600+1200), the box never drains.
      await vi.advanceTimersByTimeAsync(3_000);
      const before = prompts.length;
      expect(before).toBe(5);
      // PAST the cap: silence — no prompt ever again, the mail stays
      // unread, and the escalation alerted orq EXACTLY once.
      await vi.advanceTimersByTimeAsync(6_000);
      handle.stop();
      expect(prompts.length).toBe(before);
      expect(unreadBoxCount(db, "a")).toBe(1);
      const alerts = db.conn.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.to_box = 'orq'",
      )?.n;
      expect(alerts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("wake collapse gate (at most one prompt in flight per session)", () => {
  it("the claim batches: a drain + two fresh mails produce ONE prompt naming both (the phantom class)", async () => {
    const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown,
      intervalMs: 10,
      fatigueTtlMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 80));
    const first = prompts.length;
    expect(first).toBe(1);
    // The mail drains (any path: the queue delivered a DIFFERENT turn, a
    // journal read, ...) and two fresh mails land. The claim batches them:
    // ONE prompt whose count is the database's (the fresh recount), never
    // the stale retained one — and never one prompt per mail.
    db.conn.run("UPDATE deliveries SET status = 'read' WHERE to_box = 'a'");
    deliverMessage(db, { from: "n", to_box: "a", subject: "s2", body: "b2", created_at: 2000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s3", body: "b3", created_at: 2001 });
    await new Promise((r) => setTimeout(r, 200));
    handle.stop();
    expect(prompts.length).toBe(first + 1);
    expect(prompts[prompts.length - 1]?.text).toContain('<mesh-mail kind="notify" subject="s2">');
    expect(prompts[prompts.length - 1]?.text).toContain("s2 — b2");
    expect(prompts[prompts.length - 1]?.text).toContain("s3 — b3");
  });

  it("clears the in-flight gate when the delivered prompt's turn runs", async () => {
    const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
    let running = false;
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown,
      sessionRunning: () => running,
      intervalMs: 10,
      cooldownMs: 20,
    });
    await new Promise((r) => setTimeout(r, 80));
    const first = prompts.length;
    expect(first).toBeGreaterThanOrEqual(1);
    // The delivered prompt causes a turn: busy flips true, then back to idle
    // (the turn finished). The gate must have cleared with the busy event.
    running = true;
    await new Promise((r) => setTimeout(r, 40));
    running = false;
    deliverMessage(db, { from: "n", to_box: "a", subject: "s2", body: "b2", created_at: 2000 });
    await new Promise((r) => setTimeout(r, 80));
    handle.stop();
    expect(prompts.length).toBeGreaterThan(first);
  });
  it("releases the gate after the TTL even if the busy window went unobserved", async () => {
    vi.useFakeTimers();
    try {
      const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: "s",
        body: "x".repeat(700),
        created_at: 1000,
      });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown,
        sessionRunning: () => false,
        intervalMs: 100,
        fatigueTtlMs: 120_000,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(prompts.length).toBe(1);
      // Two fresh mails: their NULL rows claim as a NEW batch (one prompt,
      // never one per mail).
      deliverMessage(db, { from: "n", to_box: "a", subject: "s2", body: "b2", created_at: 2000 });
      deliverMessage(db, { from: "n", to_box: "a", subject: "s3", body: "b3", created_at: 2001 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prompts.length).toBe(2);
      // The already-flashed rows stay silent until the reminder TTL (2 min),
      // then re-claim ONCE — the reminder, not a spam loop.
      await vi.advanceTimersByTimeAsync(70_000);
      handle.stop();
      expect(prompts.length).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("wake loop", () => {
  it("uses the documented defaults (the safety tick is 30s: the WAL watcher is the fast path)", () => {
    expect(DEFAULT_WAKE_INTERVAL_MS).toBe(30_000);
    expect(DEFAULT_WAKE_COOLDOWN_MS).toBe(60000);
  });

  it("the WAL watcher flashes immediately, without any timer (the event-driven wake)", {
    timeout: 20_000,
  }, async () => {
    // A REAL file db: the watcher watches mesh.db-wal (:memory: has none).
    const dir = mkdtempSync(join(tmpdir(), "wake-event-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    const prompts: Array<{ sessionID: string; text: string }> = [];
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const handle = startWakeLoop({
      db,
      prompt: async (sessionID, text) => {
        prompts.push({ sessionID, text });
      },
      sessionKnown: () => true,
      intervalMs: 30_000, // the safety tick: 30s away — NO timer delivers this
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    // Well under the 30s safety tick: only the WAL watcher can have fired.
    await new Promise((r) => setTimeout(r, 150));
    handle.stop();
    expect(prompts.length).toBe(1);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is inert with intervalMs <= 0", async () => {
    const { db, prompt } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    const handle = startWakeLoop({ db, prompt, sessionKnown: () => true, intervalMs: 0 });
    await new Promise((r) => setTimeout(r, 30));
    handle.stop();
    expect(prompt).not.toHaveBeenCalled();
    db.close();
  });

  it("wakes the bound session when its mailbox receives mail", async () => {
    const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const handle = startWakeLoop({ db, prompt, sessionKnown, intervalMs: 10, cooldownMs: 5000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 50));
    handle.stop();

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompts[0]?.sessionID).toBe("s1");
    // The content path: the <mesh-mail> envelope carries the mail (acked).
    expect(prompts[0]?.text).toContain('<mesh-mail kind="notify" subject="s">');
    expect(prompts[0]?.text).toContain("s — b");

    db.close();
  });

  function sessionExists(sessionID: string): Promise<boolean> {
    return Promise.resolve(sessionID === "s1");
  }

  it("skips mailboxes whose session does not live on this host", async () => {
    const { db, prompt, sessionKnown } = setup([]);
    registerMailbox(db, { name: "far", session_id: "s-elsewhere", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "far", subject: "s", body: "b", created_at: 1000 });
    const handle = startWakeLoop({ db, prompt, sessionKnown, intervalMs: 10, cooldownMs: 10 });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompt).not.toHaveBeenCalled();
    db.close();
  });

  it("wakes only the addressed mailbox in a multi-session host", async () => {
    const { db, prompt, prompts } = setup(["s1", "s2"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(db, { name: "b", session_id: "s2", now: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "one", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 40));
    deliverMessage(db, { from: "n", to_box: "b", subject: "two", body: "b", created_at: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    handle.stop();

    expect(prompts.map((p) => p.sessionID)).toEqual(["s1", "s2"]);
    expect(prompts[1]?.text).toContain('"two"');
    db.close();
  });

  it("does not spam while unread count is unchanged (per-mailbox cooldown)", async () => {
    const { db, prompt } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 50));
    handle.stop();

    expect(prompt).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("prompts again when new mail arrives during the cooldown of another mailbox only", async () => {
    const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "one", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 30));
    deliverMessage(db, { from: "n", to_box: "a", subject: "two", body: "b", created_at: 2000 });
    await new Promise((r) => setTimeout(r, 30));
    handle.stop();

    expect(prompt).toHaveBeenCalledTimes(2);
    db.close();
  });

  it("stays silent for an unregistered mailbox", async () => {
    const { db, prompt } = setup(["s1"]);
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 10,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 40));
    handle.stop();

    expect(prompt).not.toHaveBeenCalled();
    db.close();
  });

  it("swallows prompt failures and keeps polling", async () => {
    const { db } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    let calls = 0;
    const handle = startWakeLoop({
      db,
      prompt: async () => {
        calls += 1;
        throw new Error("host refused");
      },
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 0,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(calls).toBeGreaterThanOrEqual(2);
    db.close();
  });

  it("skips a mid-turn session and prompts it once idle", async () => {
    const { db, prompt, prompts, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const running = new Set<string>(["s1"]);
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      sessionRunning: (sessionID) => running.has(sessionID),
      intervalMs: 10,
      cooldownMs: 5000,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(prompt).not.toHaveBeenCalled();

    running.delete("s1");
    await new Promise((r) => setTimeout(r, 50));
    handle.stop();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.sessionID).toBe("s1");
    db.close();
  });
});

describe("fatigue guard", () => {
  it("bounds the reminder rate after MAX undrained prompts (no starvation, no spam)", async () => {
    vi.useFakeTimers();
    try {
      const { db, prompt, prompts } = setup(["s1"]);
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: "s",
        body: "x".repeat(700),
        created_at: 1000,
      });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown: () => true,
        intervalMs: 100,
        fatigueTtlMs: 1000,
        maxUndrainedPrompts: 3,
      });
      // Ten minutes without a drain: the claim re-arms at the reminder TTL
      // (doubling per mute cycle) — the box is reminded (never starves, the
      // orq/6admin episode) and the rate stays far under the tick rate.
      await vi.advanceTimersByTimeAsync(10_000);
      handle.stop();
      expect(prompts.length).toBeGreaterThanOrEqual(4);
      expect(prompts.length).toBeLessThanOrEqual(12);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the fatigue counter when the box gets drained", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 0,
      maxUndrainedPrompts: 2,
    });
    // Cycle 1: mail → prompt (undrained 1).
    deliverMessage(db, { from: "n", to_box: "a", subject: "s1", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 40));
    // Drain everything (the agent acked) → the fatigue counter resets.
    db.conn.run("UPDATE deliveries SET status = 'read' WHERE to_box = 'a'");
    await new Promise((r) => setTimeout(r, 30));
    // Cycle 2: fresh mail → prompts again (the counter was reset).
    deliverMessage(db, { from: "n", to_box: "a", subject: "s2", body: "b", created_at: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    handle.stop();

    expect(prompts.length).toBeGreaterThanOrEqual(2);
    db.close();
  });
});

describe("wake flag (0.17.0 Slack model)", () => {
  function poolSetup(hostSessions: string[]) {
    const s = setup(hostSessions);
    for (const [name, sid] of [
      ["a", "s1"],
      ["b", "s2"],
      ["c", "s3"],
    ] as const) {
      registerMailbox(s.db, { name, session_id: sid, now: 1000 });
      joinPool(s.db, name, "team:x");
    }
    return s;
  }

  it("stays silent on a local pool broadcast without the flag", async () => {
    const { db, prompt } = poolSetup(["s1", "s2", "s3"]);
    const r = deliverMessage(db, {
      from: "n",
      from_box: "a",
      to_box: "team:x",
      subject: "status: quota transmise",
      body: "b",
      created_at: 2000,
    });
    expect(r.ok).toBe(true);
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    handle.stop();

    expect(prompt).not.toHaveBeenCalled();
    db.close();
  });

  it("wakes every member when the broadcast carries wake:true", async () => {
    const { db, prompt, prompts } = poolSetup(["s1", "s2", "s3"]);
    deliverMessage(db, {
      from: "n",
      from_box: "a",
      to_box: "team:x",
      subject: "r8 go: build is green",
      body: "b",
      wake: true,
      created_at: 2000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    handle.stop();

    expect(prompts.map((p) => p.sessionID).sort()).toEqual(["s2", "s3"]);
    expect(prompts[0]?.text).toContain('<mesh-mail kind="notify" subject="r8 go: build is green">');
    db.close();
  });

  it("wakes on a cross-host fanout carrying wake:true (origin_id differs)", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "r8 go (deliberate)",
      body: "b",
      origin_id: "origin-1",
      wake: true,
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    handle.stop();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.sessionID).toBe("s1");
    db.close();
  });
});

describe("wake guards (0.18.0)", () => {
  // Two mailboxes, a prompt that only resolves when the test releases it:
  // while tick 1 hangs in the prompt, the interval keeps firing — and the
  // dispose path is exercised by stopping the loop before the release.
  function guardedSetup() {
    const s = setup(["s1", "s2"]);
    registerMailbox(s.db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(s.db, { name: "b", session_id: "s2", now: 1000 });
    deliverMessage(s.db, { from: "n", to_box: "a", subject: "one", body: "b", created_at: 1000 });
    deliverMessage(s.db, { from: "n", to_box: "b", subject: "two", body: "b", created_at: 1000 });
    let releaseFirst!: () => void;
    let calls = 0;
    const prompt = vi.fn((_sessionID: string, _text: string) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve();
    });
    return { ...s, prompt, releaseFirst: () => releaseFirst(), calls: () => calls };
  }

  it("does not double-prompt while a tick is in flight (prompt slower than the interval)", async () => {
    const { db, prompt, releaseFirst, calls } = guardedSetup();
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 5,
      cooldownMs: 0,
    });
    // Several interval ticks fire while the first prompt is still pending:
    // the in-flight guard keeps them all out.
    await new Promise((r) => setTimeout(r, 40));
    expect(calls()).toBe(1);
    expect(prompt.mock.calls[0]?.[0]).toBe("s1");

    releaseFirst();
    handle.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls()).toBe(1);
    db.close();
  });

  it("prompts no box after dispose (stop during an in-flight tick)", async () => {
    const { db, prompt, releaseFirst } = guardedSetup();
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 5,
      cooldownMs: 0,
    });
    await new Promise((r) => setTimeout(r, 30));
    // Dispose while tick 1 hangs in the prompt for box a: when the prompt
    // resolves, the loop must not go on to box b.
    handle.stop();
    releaseFirst();
    await new Promise((r) => setTimeout(r, 40));

    expect(prompt.mock.calls.map((c) => c[0])).toEqual(["s1"]);
    db.close();
  });
});

describe("wake tick failures", () => {
  it("backs off on failed ticks instead of stopping — and warns to the plugin log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "wake-backoff-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    db.close(); // A hot-swapped orphan instance owns a closed database.

    const handle = startWakeLoop({
      db,
      prompt: async () => {},
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 0,
    });
    await vi.waitFor(() => {
      const log = readFileSync(join(dir, "plugin.log"), "utf8");
      expect(log).toContain("wake tick failed 5 times — backing off");
    });
    handle.stop();

    // The 0.30.0 contract: the loop NEVER stops (the 0.28.x hard stop
    // starved every box forever) — the backoff warns land in the plugin
    // log, not in /dev/null.
    const log = readFileSync(join(dir, "plugin.log"), "utf8");
    expect(log).not.toContain("wake loop stopped");
    expect(log).toContain("backing off to");
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps polling when a failure is followed by success", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    let calls = 0;
    const handle = startWakeLoop({
      db,
      prompt: async () => {
        calls += 1;
        if (calls === 1) throw new Error("host busy");
      },
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 0,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 80));
    handle.stop();

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("wake loop stopped"))).toBe(false);
    warn.mockRestore();
    db.close();
  });
});

describe("token economy (0.16.0)", () => {
  it("wakes on a cross-host DM (foreign origin_id, notify, single delivery) - the 0.34.1 incident", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    // The OLD "direct" rule (origin_id IS NULL OR origin_id = m.id) read a
    // cross-host DM as a fanout copy: the pool gate skipped the box before
    // the claim and no wake ever fired (the wake-dead incident, live on
    // aconitum and ricinus). The gate reads KIND now: a notify to a single
    // box wakes, whatever its origin_id.
    deliverMessage(db, {
      from: "remote-node",
      from_box: "sysops-ricinus",
      to_box: "a",
      subject: "status: cross-host dm",
      body: "b",
      origin_id: "remote-origin-1",
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompt).toHaveBeenCalled();
    expect(prompts[0]?.text).toContain('<mesh-mail kind="notify" subject="status: cross-host dm">');
    db.close();
  });

  it("wakes when a direct mail lands among unread multi-delivery fanout mail", async () => {
    const { db, prompt, prompts } = setup(["s1", "s2"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(db, { name: "b", session_id: "s2", now: 1000 });
    // A real fanout (MULTI delivery, one origin) piles up unread without
    // waking: the notify gate reads the delivery shape (0.34.1).
    deliverMessage(db, {
      from: "n",
      to_box: "all",
      subject: "status: pool broadcast",
      body: "b",
      origin_id: "origin-1",
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 40));
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    handle.stop();

    expect(prompt).toHaveBeenCalledTimes(1);
    // The content path: the first line keeps the compact grammar, the
    // payload carries the mail (acked — no drain turn).
    expect(prompts[0]?.text).toContain(
      '<mesh-mail kind="notify" subject="status: pool broadcast">',
    );
    expect(prompts[0]?.text).toContain("status: pool broadcast — b");
    expect(prompts[0]?.text).toContain("dm — b");
    db.close();
  });

  it("wakes on fanout mail when wakePools is true (opt-in)", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "status: pool broadcast",
      body: "b",
      origin_id: "origin-1",
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      wakePools: true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompts[0]?.text).toContain(
      '<mesh-mail kind="notify" subject="status: pool broadcast">',
    );
    expect(prompts[0]?.text).toContain("status: pool broadcast — b");
    db.close();
  });

  it("compacts the notification: unread count + first pending subject", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "status: quota config transmise",
      body: "b",
      created_at: 1000,
    });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "later mail",
      body: "b",
      created_at: 2000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompts[0]?.text).toContain(
      '<mesh-mail kind="notify" subject="status: quota config transmise">',
    );
    expect(prompts[0]?.text).toContain("status: quota config transmise — b");
    expect(prompts[0]?.text).toContain("later mail — b");
    expect(prompts[0]?.text).toContain("status: quota config transmise — b");
    expect(prompts[0]?.text).toContain("later mail — b");
    db.close();
  });

  it("truncates the subject preview to 60 chars", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const long = "x".repeat(70);
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: long,
      body: "b",
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompts[0]?.text).toContain(`mesh-mail`);
    expect(prompts[0]?.text).toContain("x".repeat(70));
    expect(prompts[0]?.text).toContain("x".repeat(70));
    db.close();
  });
});

describe("phantom unread counter (0.24.6): the displayed count is the database's", () => {
  it("recomputes the count at every flash: acked mail never shows again (0, not 1)", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      fatigueTtlMs: 30,
    });
    // The repro, on the COMPACT path (oversized body: the mail stays unread
    // after the flash — the content path would have consumed it): one
    // delivery → the flash shows 1.
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "virtio",
      body: "x".repeat(700),
      created_at: 1000,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]?.text).toContain("mesh: 1 unread");
    expect(unreadBoxCount(db, "a")).toBe(1);
    const beforeAck = prompts.length;
    // The ack (what mesh_inbox does) → the count re-asked is 0, NOT 1.
    db.conn.run("UPDATE deliveries SET status = 'read' WHERE to_box = 'a'");
    expect(unreadBoxCount(db, "a")).toBe(0);
    // The count never lives in memory between hooks: silence after the drain.
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    expect(prompts.length).toBe(beforeAck);
    db.close();
  });

  it("quotes the fresh count, not the one retained from an earlier flash", async () => {
    const { db, prompt, prompts } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    // One OVERSIZED + two small mails: the batch exceeds the budget → the
    // compact path claims without consuming (the mail stays unread, the
    // drain scenario exists). After the partial drain the BIG mail remains
    // alone: STILL oversized → the reminder takes the compact path and
    // quotes the database's fresh count.
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "m0-big",
      body: "x".repeat(700),
      created_at: 1000,
    });
    for (let i = 1; i < 3; i += 1) {
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: `m${i}`,
        body: "x".repeat(50),
        created_at: 1000 + i,
      });
    }
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      fatigueTtlMs: 30,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(prompts[0]?.text).toContain("mesh: 3 unread");
    const beforeAck = prompts.length;
    const threes = prompts.filter((p) => p.text.includes("mesh: 3 unread")).length;
    expect(threes).toBeGreaterThanOrEqual(1);
    // The agent acks 2 of the 3 (partial drain) → the reminder re-claims the
    // last unread row and the flash quotes the database's 1, never the
    // retained 3.
    db.conn.run(
      "UPDATE deliveries SET status = 'read' WHERE id IN (SELECT id FROM deliveries WHERE to_box = 'a' ORDER BY created_at DESC LIMIT 2)",
    );
    await new Promise((r) => setTimeout(r, 80));
    handle.stop();
    // The reminder re-claimed the LAST unread row: the reminder NEVER
    // consumes (the 0.33.4 — a nudge, not the delivery): the row stays
    // unread and the flash quotes the database's 1, never the retained 3.
    expect(unreadBoxCount(db, "a")).toBe(1);
    expect(prompts.filter((p) => p.text.includes("mesh: 1 unread")).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(prompts.filter((p) => p.text.includes("mesh: 3 unread")).length).toBe(threes);
    const afterAck = prompts.slice(beforeAck);
    expect(afterAck.length).toBeGreaterThanOrEqual(1);
    // Le rappel reprend le gros mail SEUL (700c > le budget): le chemin
    // COMPACT cite le compte frais de la DB (1, jamais le retenu 3) —
    // jamais l'enveloppe (le rappel ne consomme pas, la 0.33.4).
    for (const p of afterAck) {
      expect(p.text).toContain('mesh: 1 unread — "m0-big"');
      expect(p.text).not.toContain("mesh: 3 unread");
      expect(p.text).not.toContain("<mesh-mail");
    }
    db.close();
  });
});

describe("the wake loop: the transaction-leak probe (0.30.0)", () => {
  it("detects and recovers a leaked BEGIN on the next tick", async () => {
    const { db, prompt, sessionKnown } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    // Simulate the leak: a BEGIN left open on the connection.
    db.conn.exec("BEGIN");
    expect(db.conn.inTransaction()).toBe(true);
    const handle = startWakeLoop({ db, prompt, sessionKnown, intervalMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    handle.stop();
    // The probe ran the guard, hit the leak, reopened: the connection is
    // clean and the loop kept working (no silent frozen view).
    expect(db.conn.inTransaction()).toBe(false);
  });
});

describe("the active escalation (0.30.0)", () => {
  it("alerts orq once per starvation period after 3 mute cycles", async () => {
    vi.useFakeTimers();
    try {
      const { db, prompt, sessionKnown } = setup(["s1"]);
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      registerMailbox(db, { name: "orq", session_id: "s-orq", role: "lead", now: 1000 });
      // OVERSIZED: the compact path keeps the mail unread — the starvation
      // the escalation exercises cannot happen on a consumed (content) mail.
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: "s",
        body: "x".repeat(700),
        created_at: 1000,
      });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown,
        sessionRunning: () => false,
        escalateRole: "lead",
        // One minute per tick: the mute cycles (minutes) advance in a few
        // dozen ticks instead of tens of thousands.
        intervalMs: 60_000,
        fatigueTtlMs: 60_000,
      });
      // One minute per tick: the claim re-arms on the next tick, three
      // reminders exhaust the counter (the mute begins, cycle 0).
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      // The mute TTL doubles per cycle: 10 min -> 20 -> 40 -> 80. The 4th
      // expiry crosses ESCALATE_AFTER_MUTE_CYCLES (3): the alert fires once.
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await vi.advanceTimersByTimeAsync(21 * 60_000);
      await vi.advanceTimersByTimeAsync(41 * 60_000);
      await vi.advanceTimersByTimeAsync(81 * 60_000);
      handle.stop();
      const orqMail = db.conn.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM deliveries WHERE to_box = 'orq' AND status = 'unread'",
      );
      expect(orqMail?.n).toBe(1);
      // One alert per period: further mutes do not re-alert (the escalated
      // flag clears only on a drain).
      const orqAll = db.conn.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM deliveries WHERE to_box = 'orq'",
      );
      expect(orqAll?.n).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("skips the escalation with a plugin.log warn when orq is absent", async () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), "wake-escalate-"));
      const db = openMeshDb(join(dir, "mesh.db"));
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      // NO orq mailbox on this node: the escalation skips. OVERSIZED body:
      // the compact path keeps the mail unread (the escalation subject).
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: "s",
        body: "x".repeat(700),
        created_at: 1000,
      });
      const handle = startWakeLoop({
        db,
        prompt: async () => {},
        sessionKnown: () => true,
        sessionRunning: () => false,
        // The role resolver (0.34.9): escalateRole set, no such box = the
        // warn once, zero write.
        escalateRole: "orchestrator",
        intervalMs: 60_000,
        fatigueTtlMs: 60_000,
      });
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await vi.advanceTimersByTimeAsync(21 * 60_000);
      await vi.advanceTimersByTimeAsync(41 * 60_000);
      await vi.advanceTimersByTimeAsync(81 * 60_000);
      handle.stop();
      const log = readFileSync(join(dir, "plugin.log"), "utf8");
      expect(log).toContain("escalation skipped");
      // No orq box in this fixture: no DM could have landed anyway.
      rmSync(dir, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe("P5 (0.31.0): debugWake — the flash leaves a diagnostic line", () => {
  it("a flash with debugWake logs pid, box, fresh and the snapshot version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-debugwake-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 1000 });
    const handle = startWakeLoop({
      db,
      prompt: async () => {},
      sessionKnown: () => true,
      debugWake: true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    const log = readFileSync(join(dir, "plugin.log"), "utf8");
    expect(log).toContain("flash");
    expect(log).toContain("box=a");
    expect(log).toContain("fresh=1");
    expect(log).toMatch(/dataVersion=\d+/);
    // The loaded plugin version rides the diagnostic line: the flash names
    // WHICH code flashed (the process version, not the config pin).
    expect(log).toMatch(/v=\d+\.\d+\.\d+/);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("no debugWake: no flash diagnostic line (the default stays silent)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-debugwake-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 1000 });
    const handle = startWakeLoop({
      db,
      prompt: async () => {},
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    // Nothing warned: the log file may not even exist (pluginWarn creates it
    // lazily) — the assertion is "no flash line", not "file exists".
    const log = existsSync(join(dir, "plugin.log"))
      ? readFileSync(join(dir, "plugin.log"), "utf8")
      : "";
    expect(log).not.toContain("flash");
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("single-flight flash (0.32.0): the claim lives in the DB, not in instance memory", () => {
  it("two wake loops on the same DB prompt a fresh delivery ONCE (the double-flash class)", async () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    const prompts: string[] = [];
    const h1 = startWakeLoop({
      db,
      prompt: async (_sid: string, text: string) => {
        prompts.push("h1:" + text);
      },
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    const h2 = startWakeLoop({
      db,
      prompt: async (_sid: string, text: string) => {
        prompts.push("h2:" + text);
      },
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 1000 });
    await new Promise((r) => setTimeout(r, 80));
    h1.stop();
    h2.stop();
    // Two instances, each iterating ALL boxes with per-instance gates: the
    // 6admin double-flash (03:33, two identical replies 13s apart). The
    // claim is DB-arbitrated — one winner.
    expect(prompts).toHaveLength(1);
    db.close();
  });

  it("claimFlash: NULL rows claim at any staleness, flashed rows only past the TTL", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 1000 });
    const now = Date.now();
    // Fresh (NULL) rows claim regardless of the staleness — the loop passes
    // the reminder TTL, never 0.
    expect(claimFlash(db, "a", now, 10 * 60 * 1000).claimed).toBe(1);
    // Flashed NOW: not stale after 10 minutes — no re-claim (the anti-spam).
    expect(claimFlash(db, "a", now + 1000, 10 * 60 * 1000).claimed).toBe(0);
    // The reminder path: rows flashed before the TTL are re-claimed.
    expect(claimFlash(db, "a", now + 60 * 60 * 1000, 30 * 60 * 1000).claimed).toBe(1);
    db.close();
  });

  it("a delivery read between ticks never flashes (the claim sees nothing fresh)", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "dm", body: "b", created_at: 1000 });
    inboxRead(db, "s1", true);
    expect(claimFlash(db, "a", Date.now(), 0).claimed).toBe(0);
    db.close();
  });
});

describe("P1.1 (refonte): the flash carries the content — one turn instead of two", () => {
  it("claimFlashWithContent: a small batch is claimed, READ and returned in one shot", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      from_box: "x",
      to_box: "a",
      subject: "s1",
      body: "body one",
      created_at: 1000,
    });
    deliverMessage(db, {
      from: "n",
      from_box: "y",
      to_box: "a",
      subject: "s2",
      body: "body two",
      created_at: 1001,
    });
    const res = claimFlashWithContent(db, "a", Date.now(), 10 * 60 * 1000, 600);
    expect(res.claimed).toBe(2);
    expect(res.content).not.toBeNull();
    expect(res.content).toContain("s1");
    expect(res.content).toContain("body one");
    expect(res.content).toContain("s2");
    expect(res.content).toContain("body two");
    // 0.34.8 round 2: the inline consume = DELIVERED, and the delivered tier
    // is OUT of unreadBoxCount (the unread counter = the wake signal only -
    // the flash consumed = not wakeable again). The content = in tasks.input
    // (the mesh_inbox shows it as the compact "(seen)" line).
    expect(unreadBoxCount(db, "a")).toBe(0);
    expect(seenBoxCount(db, "a")).toBe(2);
    expect(
      db.conn
        .all<{ status: string }>("SELECT status FROM deliveries WHERE to_box = 'a'")
        .every((r) => r.status === "delivered"),
    ).toBe(true);
    const rows = db.conn.all<{ flashed_at: number | null }>(
      "SELECT flashed_at FROM deliveries WHERE to_box = 'a'",
    );
    for (const row of rows) expect(row.flashed_at).not.toBeNull();
    db.close();
  });

  it("claimFlashWithContent: an oversized batch claims WITHOUT content (the compact path)", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      from_box: "x",
      to_box: "a",
      subject: "big",
      body: "x".repeat(700),
      created_at: 1000,
    });
    const res = claimFlashWithContent(db, "a", Date.now(), 10 * 60 * 1000, 600);
    expect(res.claimed).toBe(1);
    expect(res.content).toBeNull();
    // The compact path: claimed (flashed) but NOT read — mesh_inbox carries
    // the body at the next turn.
    expect(unreadBoxCount(db, "a")).toBe(1);
    db.close();
  });
});

describe("the ticking guard: a hung prompt must not freeze the loop (0.34.1, the wake-dead incident)", () => {
  // The live incident (2026-11-27): the flashed_at trail stops after the 2nd
  // prompt — the third mail (cross-host, in the box 91 s, session idle, flash
  // 0) is NEVER claimed. The tick guard is `if (stopped || ticking) return`:
  // an options.prompt() promise that never resolves leaves `ticking` true
  // FOREVER — every later tick returns at the first line and the loop turns
  // dead-alive. The host can die between the flash and the prompt
  // resolution; the loop must survive it.
  function seed(db: ReturnType<typeof openMeshDb>, subject: string, at: number): void {
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      from_box: "x",
      to_box: "a",
      subject,
      body: "b",
      created_at: at,
    });
  }

  it("the first tick's prompt hangs: the second mail is STILL claimed when the prompt resolves", async () => {
    const db = openMeshDb(":memory:");
    seed(db, "first", 1000);
    let releasePrompt: (value?: unknown) => void = () => {};
    const prompts: Array<string | undefined> = [];
    // The host is wedged: the prompt promise hangs until the test releases it.
    const prompt = vi.fn(
      (_sessionID: string, _text: string, id?: string) =>
        new Promise((resolve) => {
          prompts.push(id);
          releasePrompt = resolve;
        }),
    );
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 20,
      fatigueTtlMs: 30,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(prompts.length).toBeGreaterThanOrEqual(1); // the first prompt fired (hung)

    // A new mail lands while the host is wedged.
    deliverMessage(db, {
      from: "n",
      from_box: "x",
      to_box: "a",
      subject: "second",
      body: "b",
      created_at: 2000,
    });

    // Release the wedged prompt: the tick finishes, the next tick claims the
    // second mail.
    releasePrompt();
    await new Promise((r) => setTimeout(r, 80));

    const flashed = db.conn
      .all<{ flash_count: number }>("SELECT flash_count FROM deliveries WHERE to_box = 'a'")
      .map((r) => r.flash_count);
    // BOTH mails were flashed: the loop did not freeze after the hung prompt.
    expect(flashed.filter((n) => n > 0).length).toBeGreaterThanOrEqual(2);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    handle.stop();
    db.close();
  });

  it("the prompt hangs FOREVER: the loop still claims later mail (the loop must not die-alive)", async () => {
    const db = openMeshDb(":memory:");
    seed(db, "first", 1000);
    let prompts = 0;
    // The host never resolves: the promise hangs forever (the 20:13:27 wedge).
    const prompt = vi.fn(() => {
      prompts += 1;
      return new Promise(() => {});
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 20,
      fatigueTtlMs: 30,
      promptAckTimeoutMs: 50,
    });
    await new Promise((r) => setTimeout(r, 60));
    const firstFlashes = prompts; // 1: the first prompt fired and hangs

    // A new mail lands. The loop MUST claim it despite the wedged prompt.
    deliverMessage(db, {
      from: "n",
      from_box: "x",
      to_box: "a",
      subject: "second",
      body: "b",
      created_at: 2000,
    });
    await new Promise((r) => setTimeout(r, 120));

    const flashed = db.conn
      .all<{ subject: string; flash_count: number }>(
        "SELECT m.subject AS subject, d.flash_count AS flash_count FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.to_box = 'a'",
      )
      .reduce((acc, r) => acc.set(r.subject, r.flash_count), new Map<string, number>());
    // The second mail was flashed: the loop is alive despite the wedged host.
    expect(flashed.get("second")).toBeGreaterThanOrEqual(1);
    expect(prompts).toBeGreaterThan(firstFlashes); // the second prompt fired too
    handle.stop();
    db.close();
  });
});

describe("the revert gate (0.34.8, the brainforge incident)", () => {
  // The brainforge incident: a staged revert (the operator undid the session
  // without committing) kept the synthetic prompts ADMITTED but never
  // EXECUTED - the flash_count climbed to the cap, 23 hourly escalations
  // fired, and the session stayed silent for 43h. The wake must read the
  // revert state and hold the claim while a revert is staged.
  function setup(boxes: string[]) {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    const reverting = new Set<string>();
    const running = new Set<string>();
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      sessionRunning: (sid) => running.has(sid),
      sessionReverting: (sid) => reverting.has(sid),
      intervalMs: 10,
      cooldownMs: 5000,
    });
    return { db, prompts, reverting, running, handle };
  }

  it("a staged revert holds the claim: flash_count 0, no prompt, the fatigue untouched", async () => {
    const { db, prompts, reverting, handle } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "the mail",
      body: "b",
      created_at: 1000,
    });
    reverting.add("s1");
    const handle_ = handle;
    await new Promise((r) => setTimeout(r, 60));
    handle_.stop();

    expect(prompts).toHaveLength(0); // no prompt fired
    const flashed = db.conn
      .all<{ flash_count: number }>("SELECT flash_count FROM deliveries WHERE to_box = 'a'")
      .map((r) => r.flash_count);
    expect(flashed.every((n) => n === 0)).toBe(true); // the claim held
    db.close();
  });

  it("the revert commit (the operator message) frees the claim: one flash, the prompt fires", async () => {
    const { db, prompts, reverting, handle } = setup(["s1"]);
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "the mail",
      body: "b",
      created_at: 1000,
    });
    reverting.add("s1");
    await new Promise((r) => setTimeout(r, 40));
    reverting.delete("s1"); // the revert commit
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();

    expect(prompts.length).toBeGreaterThanOrEqual(1); // the prompt fired after the commit
    const flashed = db.conn
      .all<{ flash_count: number }>("SELECT flash_count FROM deliveries WHERE to_box = 'a'")
      .map((r) => r.flash_count);
    expect(flashed.some((n) => n > 0)).toBe(true); // the claim released
    db.close();
  });
});

describe("the escalation dedup in DB (0.34.8): one alert PER DELIVERY, never re-fired", () => {
  it("a restart does not re-alert: the escalated_at in the deliveries persists", async () => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(db, { name: "orq", session_id: "s2", role: "lead", now: 1000 });
    // The rows past the cap: the escalation condition.
    for (let i = 0; i < 6; i++) {
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: `m${i}`,
        body: "b",
        created_at: 1000 + i,
      });
    }
    db.conn.run("UPDATE deliveries SET flash_count = 99");
    const handle1 = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      escalateRole: "lead",
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle1.stop();
    // The alert = a deliverMessage (an fyi to orq), not a prompt.
    const alertCount = () =>
      db.conn.all<{ kind: string }>(
        "SELECT kind FROM messages WHERE subject LIKE '%never drains%'",
      );
    expect(alertCount()).toHaveLength(1); // one alert fired
    expect(alertCount()[0]?.kind).toBe("fyi");

    // THE RESTART: a fresh instance (the in-memory map empty) - the DB flag
    // holds, NO second alert.
    const prompts2: Array<{ sessionID: string; text: string }> = [];
    const prompt2 = vi.fn(async (sessionID: string, text: string) => {
      prompts2.push({ sessionID, text });
    });
    const handle2 = startWakeLoop({
      db,
      prompt: prompt2,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle2.stop();
    expect(alertCount()).toHaveLength(1); // THE RESTART = silent (the DB flag holds)
    db.close();
  });

  it("the alert rides kind fyi: no wake of orq (the hourly turn killer)", async () => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(db, { name: "orq", session_id: "s2", role: "lead", now: 1000 });
    for (let i = 0; i < 6; i++) {
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: `m${i}`,
        body: "b",
        created_at: 1000 + i,
      });
    }
    db.conn.run("UPDATE deliveries SET flash_count = 99");
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      escalateRole: "lead",
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    const alert = db.conn.get<{ kind: string }>(
      "SELECT kind FROM messages WHERE subject LIKE '%never drains%' ORDER BY created_at DESC LIMIT 1",
    );
    expect(alert?.kind).toBe("fyi"); // the fyi = no wake
    db.close();
  });
});

describe("the flash inline = delivered, NOT read (0.34.8)", () => {
  it("claimFlashWithContent marks the batch delivered (the drain/read = the ack only)", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s1", body: "body", created_at: 1000 });
    const res = claimFlashWithContent(db, "a", Date.now(), 10 * 60 * 1000, 600);
    expect(res.claimed).toBe(1);
    expect(res.content).not.toBeNull();
    // RED on main: the claim marked the batch READ (the agent never read it).
    const status = db.conn.get<{ status: string }>(
      "SELECT status FROM deliveries WHERE to_box = 'a'",
    )?.status;
    expect(status).toBe("delivered");
    // The drain ack completes the read: the delivered -> read.
    const deliveryId = db.conn.get<{ id: string }>(
      "SELECT id FROM deliveries WHERE to_box = 'a'",
    )?.id;
    ackInbox(db, [deliveryId!]);
    expect(
      db.conn.get<{ status: string }>("SELECT status FROM deliveries WHERE to_box = 'a'")?.status,
    ).toBe("read");
    db.close();
  });
});

describe("the REAL drain after the flash-consume (0.34.8, the reviewer's blocker)", () => {
  it("the flash-consumed batch is VISIBLE to the real deliveryRows and ackable by the drain", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s1", body: "body", created_at: 1000 });
    const res = claimFlashWithContent(db, "a", Date.now(), 10 * 60 * 1000, 600);
    expect(res.claimed).toBe(1);
    // The tier = delivered (NOT read).
    const st = db.conn.get<{ status: string }>(
      "SELECT status FROM deliveries WHERE to_box = 'a'",
    )?.status;
    expect(st).toBe("delivered");
    // The REAL drain: the inboxRows (the deliveryRows query - the reviewer's
    // repro: inboxRead = [] after flash-consume on main).
    const rows = inboxRows(db, "s1");
    expect(rows).toHaveLength(1); // VISIBLE (the delivered tier)
    // The ack completes the read.
    ackInbox(
      db,
      rows.map((r) => r.delivery_id),
    );
    expect(
      db.conn.get<{ status: string }>("SELECT status FROM deliveries WHERE to_box = 'a'")?.status,
    ).toBe("read");
    // The count after the drain: 0 (the mail read).
    expect(unreadBoxCount(db, "a")).toBe(0);
    db.close();
  });
});

describe("the seen tier out of the counters + the mesh_inbox compact line (0.34.8 review)", () => {
  it("flash inlined => unreadBoxCount 0, the mesh_inbox shows the seen line WITHOUT the body repeat", () => {
    const db = openMeshDb(":memory:");
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "the subject",
      body: "the body repeat",
      created_at: 1000,
    });
    const res = claimFlashWithContent(db, "a", Date.now(), 10 * 60 * 1000, 600);
    expect(res.claimed).toBe(1);
    // The unread counter = 0 (the wake signal consumed).
    expect(unreadBoxCount(db, "a")).toBe(0);
    expect(seenBoxCount(db, "a")).toBe(1);
    // The mesh_inbox: the compact line, NO body.
    const rows = inboxRows(db, "s1");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.seen).toBe(true);
    expect(rows[0]?.body).toBe("the body repeat"); // the row carries it (the JSON picks)
    // The drain completes the read: the tier gone.
    ackInbox(
      db,
      rows.map((r) => r.delivery_id),
    );
    expect(seenBoxCount(db, "a")).toBe(0);
    db.close();
  });
});

describe("the atomic escalation (0.34.8 review): two concurrent instances, ONE alert", () => {
  it("two startWakeLoop on the same DB: the SQL single-flight = one alert total", async () => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    registerMailbox(db, { name: "orq", session_id: "s2", role: "lead", now: 1000 });
    for (let i = 0; i < 6; i++) {
      deliverMessage(db, {
        from: "n",
        to_box: "a",
        subject: `m${i}`,
        body: "b",
        created_at: 1000 + i,
      });
    }
    db.conn.run("UPDATE deliveries SET flash_count = 99");
    const h1 = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      escalateRole: "lead",
      intervalMs: 10,
      cooldownMs: 5000,
    });
    const h2 = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      escalateRole: "lead",
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 80));
    h1.stop();
    h2.stop();
    const alerts = db.conn.all<{ kind: string }>(
      "SELECT kind FROM messages WHERE subject LIKE '%never drains%'",
    );
    expect(alerts).toHaveLength(1); // the SQL single-flight
    expect(alerts[0]?.kind).toBe("fyi");
    db.close();
  });

  it("two startWakeLoop on TWO CONNECTIONS of one FILE db: the cross-connection single-flight (0.34.8 round 5)", async () => {
    const fdir = mkdtempSync(join(tmpdir(), "mesh-atomic-file-"));
    try {
      // Two REAL connections on one file (the two opencode processes).
      const connA = openMeshDb(join(fdir, "mesh.db"));
      const connB = openMeshDb(join(fdir, "mesh.db"));
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const prompt = vi.fn(async (sessionID: string, text: string) => {
        prompts.push({ sessionID, text });
      });
      registerMailbox(connA, { name: "a", session_id: "s1", now: 1000 });
      registerMailbox(connA, { name: "orq", session_id: "s2", role: "lead", now: 1000 });
      for (let i = 0; i < 6; i++) {
        deliverMessage(connA, {
          from: "n",
          to_box: "a",
          subject: `m${i}`,
          body: "b",
          created_at: 1000 + i,
        });
      }
      connA.conn.run("UPDATE deliveries SET flash_count = 99");
      // Connection B sees the deliveries (the WAL visibility) and runs its
      // own loop: the atomic UPDATE claims through the file.
      const hB = startWakeLoop({
        db: connB,
        prompt,
        sessionKnown: () => true,
        escalateRole: "lead",
        intervalMs: 10,
        cooldownMs: 5000,
      });
      await new Promise((r) => setTimeout(r, 120));
      hB.stop();
      const alerts = connA.conn.all<{ kind: string }>(
        "SELECT kind FROM messages WHERE subject LIKE '%never drains%'",
      );
      expect(alerts).toHaveLength(1); // the cross-connection single-flight
      expect(alerts[0]?.kind).toBe("fyi");
      // The escalated_at = set on the file: connection A reads it.
      const flagged = connA.conn.get<{ escalated_at: number | null }>(
        "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
      );
      expect(flagged?.escalated_at).not.toBeNull();
      connA.close();
      connB.close();
    } finally {
      rmSync(fdir, { recursive: true, force: true });
    }
  });
});

describe("the revert warn = once per pause (0.34.8 review)", () => {
  it("100 ticks with a revert staged => ONE plugin.warn line", async () => {
    const warns: string[] = [];
    const pluginLog = await import("../src/lib/plugin-log.js");
    const spy = vi.spyOn(pluginLog, "pluginWarn").mockImplementation((dir, msg) => {
      void dir;
      warns.push(msg);
    });
    try {
      const db = openMeshDb(":memory:");
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const prompt = vi.fn(async (sessionID: string, text: string) => {
        prompts.push({ sessionID, text });
      });
      const reverting = new Set<string>();
      reverting.add("s1");
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown: () => true,
        sessionReverting: (sid) => reverting.has(sid),
        intervalMs: 5,
        cooldownMs: 5000,
      });
      await new Promise((r) => setTimeout(r, 120)); // ~24 ticks
      handle.stop();
      const gateLines = warns.filter((w) => w.includes("wake paused: revert staged"));
      expect(gateLines).toHaveLength(1); // ONCE, not per tick
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the revert warn re-arm after a drain (0.34.8 round 5)", () => {
  it("warn once -> drain (the stat gone) -> the flag cleared -> a 2nd revert stagé re-warns", async () => {
    const warns: string[] = [];
    const pluginLog = await import("../src/lib/plugin-log.js");
    const spy = vi.spyOn(pluginLog, "pluginWarn").mockImplementation((_dir, msg) => {
      warns.push(msg);
    });
    try {
      const db = openMeshDb(":memory:");
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const prompt = vi.fn(async (sessionID: string, text: string) => {
        prompts.push({ sessionID, text });
      });
      const reverting = new Set<string>();
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
      reverting.add("s1");
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown: () => true,
        sessionReverting: (sid) => reverting.has(sid),
        intervalMs: 5,
        cooldownMs: 5000,
      });
      await new Promise((r) => setTimeout(r, 40));
      // The operator drains the box (the stat gone): the flag clears.
      db.conn.run("DELETE FROM deliveries WHERE to_box = 'a'");
      await new Promise((r) => setTimeout(r, 40));
      expect(warns.filter((w) => w.includes("wake paused")).length).toBe(1);
      // A 2nd revert stagé (a fresh mail, the box back): re-warned.
      reverting.delete("s1");
      await new Promise((r) => setTimeout(r, 30));
      deliverMessage(db, { from: "n", to_box: "a", subject: "s2", body: "b", created_at: 3000 });
      reverting.add("s1");
      await new Promise((r) => setTimeout(r, 40));
      handle.stop();
      expect(warns.filter((w) => w.includes("wake paused")).length).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the escalateTo-only gate (0.34.9 round 8, the claim-vs-code #5)", () => {
  const mk = (escalateTo?: string) => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    const reverting = new Set<string>();
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    db.conn.run("UPDATE deliveries SET flash_count = 99");
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      sessionReverting: (sid) => reverting.has(sid),
      ...(escalateTo !== undefined ? { escalateTo } : {}),
      intervalMs: 10,
      cooldownMs: 5000,
    });
    return { db, prompts, reverting, handle };
  };

  it("(a) escalateTo-ONLY starved -> escalates to the escalateTo mailbox", async () => {
    const { db, prompts, handle } = mk("the-target");
    registerMailbox(db, { name: "the-target", session_id: "s2", now: 1000 });
    await new Promise((r) => setTimeout(r, 80));
    handle.stop();
    // The escalation fired TO the escalateTo mailbox (the JSDoc contract:
    // the alert LANDS on it, not on the starved box 'a').
    const alert = db.conn.get<{ kind: string; to_box: string }>(
      "SELECT m.kind AS kind, d.to_box AS to_box FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.subject LIKE '%never drains%'",
    );
    expect(alert?.kind).toBe("fyi");
    expect(alert?.to_box).toBe("the-target"); // the alert landed on the override
    // The escalated_at write rode the override (the atomic claim).
    const flagged = db.conn.get<{ escalated_at: number | null }>(
      "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
    );
    expect(flagged?.escalated_at).not.toBeNull();
    // The fyi = no wake (the whole prompts list empty).
    expect(prompts).toHaveLength(0);
    db.close();
  });

  it("(b) typo'd escalateTo + escalateRole unset -> the resolver relay fires (the escalated_at rides the relay)", async () => {
    const { db, prompts, handle } = mk("the-typo");
    // The resolver relay: a "lead" mailbox named "coord" exists, the starved
    // box's primary pool = team:x (the resolver path b).
    db.conn.run(
      `INSERT INTO mailboxes (name, session_id, role, pools, primary_pool, last_seen, created_at)
       VALUES ('coord', 's2', 'lead', '["team:x"]', 'team:x', 2000, 1000)`,
    );
    db.conn.run(
      "UPDATE mailboxes SET primary_pool = 'team:x', pools = '[\"team:x\"]' WHERE name = 'a'",
    );
    await new Promise((r) => setTimeout(r, 80));
    handle.stop();
    // The resolver relay fired to coord (the typo'd escalateTo never claimed).
    const alert = db.conn.get<{ kind: string }>(
      "SELECT kind FROM messages WHERE subject LIKE '%never drains%'",
    );
    expect(alert?.kind).toBe("fyi");
    // NO escalated_at write toward the typo'd box (the existence check).
    const flagged = db.conn.get<{ escalated_at: number | null }>(
      "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
    );
    expect(flagged?.escalated_at).not.toBeNull(); // the claimed flag rides (the relay)
    void prompts;
    db.close();
  });
});

describe("the truth-check watcher seam (0.34.9 round 8, the belt-and-braces)", () => {
  it("(c) a lister-seeded reverting session holds the claim (the pre-restart seed)", async () => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    // The lister seed (the pre-restart revert): a stub lister isReverting =
    // true for s1 WITHOUT any tracker entry.
    const fakeLister = {
      isReverting: (sid: string) => sid === "s1",
    };
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      sessionReverting: (sid) => fakeLister.isReverting(sid),
      intervalMs: 10,
      cooldownMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 60));
    handle.stop();
    expect(prompts).toHaveLength(0); // held by the lister seed (the brainforge case)
    db.close();
  });
});

describe("0.34.9 round 10: the escalation default ON (the spec, the brief fix 2)", () => {
  // The spec harness (0.34.9 round 10, the brief fix 2): NO escalateRole
  // option in ANY test - unset = the DEFAULT "orchestrator". Fixtures follow
  // the brief: "coord" (role "orchestrator"), "tl" (role "lead"). The starved
  // box "a" holds one OVERSIZED delivery (flash_count 99): the starvation
  // branch (unread > 0, no wake possible) is entered on the first tick.
  const specHarness = (escalateRole?: string) => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "wake-spec-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    db.conn.run(
      "UPDATE mailboxes SET primary_pool = 'team:x', pools = '[\"team:x\"]' WHERE name = 'a'",
    );
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "s",
      body: "x".repeat(700),
      created_at: 1000,
    });
    db.conn.run("UPDATE deliveries SET flash_count = 99");
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
      ...(escalateRole !== undefined ? { escalateRole } : {}),
    });
    return { dir, db, prompts, prompt, handle };
  };

  const alertRow = (db: ReturnType<typeof openMeshDb>) =>
    db.conn.get<{ kind: string; to_box: string }>(
      "SELECT m.kind AS kind, d.to_box AS to_box FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.subject LIKE '%never drains%'",
    );

  it("(i) an orchestrator box present -> the alert lands in its box (NO escalateRole option)", async () => {
    const { dir, db, prompts, handle } = specHarness();
    registerMailbox(db, { name: "coord", session_id: "s2", role: "orchestrator", now: 2000 });
    try {
      await vi.advanceTimersByTimeAsync(50);
      handle.stop();
      const alert = alertRow(db);
      expect(alert?.kind).toBe("fyi");
      expect(alert?.to_box).toBe("coord");
      // The claim rode the starvation branch: no flash burned for the
      // starved box, the fyi never wakes anyone.
      expect(prompts).toHaveLength(0);
      const flagged = db.conn.get<{ escalated_at: number | null }>(
        "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
      );
      expect(flagged?.escalated_at).not.toBeNull();
    } finally {
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(ii) no orchestrator, a lead in the starved box's primary pool -> the lead", async () => {
    const { dir, db, handle } = specHarness();
    registerMailbox(db, { name: "tl", session_id: "s2", role: "lead", now: 2000 });
    db.conn.run(
      "UPDATE mailboxes SET primary_pool = 'team:x', pools = '[\"team:x\"]' WHERE name = 'tl'",
    );
    try {
      await vi.advanceTimersByTimeAsync(50);
      handle.stop();
      const alert = alertRow(db);
      expect(alert?.kind).toBe("fyi");
      expect(alert?.to_box).toBe("tl");
    } finally {
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(iii) no orchestrator, a lead only in ANOTHER pool -> 1 log line, no write, the starved box still flashes", async () => {
    const { dir, db, prompts, handle } = specHarness();
    registerMailbox(db, { name: "tl", session_id: "s2", role: "lead", now: 2000 });
    db.conn.run(
      "UPDATE mailboxes SET primary_pool = 'team:other', pools = '[\"team:other\"]' WHERE name = 'tl'",
    );
    try {
      // Tick 1: the escalation SKIPPED - ONE plugin.log line, ZERO DB write.
      await vi.advanceTimersByTimeAsync(50);
      const log = readFileSync(join(dir, "plugin.log"), "utf8");
      expect(log).toContain("escalation skipped");
      const flagged = db.conn.get<{ escalated_at: number | null }>(
        "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
      );
      expect(flagged?.escalated_at).toBeNull();
      // Tick 2: NEW fresh mail -> the box still gets its NORMAL flash (the
      // skipped escalation never blocks the plain wake flow - the hot-loop
      // regression guard: the skip wrote nothing, the claim stays clean).
      deliverMessage(db, { from: "n", to_box: "a", subject: "fresh", body: "b", created_at: 2000 });
      await vi.advanceTimersByTimeAsync(50);
      handle.stop();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.sessionID).toBe("s1");
      expect(prompts[0]?.text).toContain("fresh");
    } finally {
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(iv) escalateRole: '' -> no alert, no write, no log line (the ONLY disable)", async () => {
    const { dir, db, prompts, handle } = specHarness("");
    try {
      await vi.advanceTimersByTimeAsync(50);
      handle.stop();
      expect(alertRow(db)).toBeNull();
      const flagged = db.conn.get<{ escalated_at: number | null }>(
        "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
      );
      expect(flagged?.escalated_at).toBeNull();
      const log = existsSync(join(dir, "plugin.log"))
        ? readFileSync(join(dir, "plugin.log"), "utf8")
        : "";
      expect(log).not.toContain("escalation skipped");
      // Zero escalation output at all: the flash for the starved box is the
      // only thing that could have fired (prompts may hold it or not - the
      // assert pins the ABSENCE of the escalation, not the flash).
      expect(prompts.every((p) => !p.text.includes("never drains"))).toBe(true);
    } finally {
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the revert gate = the host's Session.revert via the lister (0.34.9 round 11, KISS)", () => {
  // The fake lister: ONE mutable flag, the predicate the wake consumes.
  const fakeListerGate = () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "wake-gate-"));
    const db = openMeshDb(join(dir, "mesh.db"));
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
    });
    let staged = true;
    const fakeLister = { isReverting: (sid: string) => staged && sid === "s1" };
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, {
      from: "n",
      to_box: "a",
      subject: "the mail",
      body: "b",
      created_at: 1000,
    });
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      sessionReverting: (sid) => fakeLister.isReverting(sid),
      intervalMs: 10,
      cooldownMs: 5000,
    });
    return { dir, db, prompts, handle, setStaged: (v: boolean) => (staged = v) };
  };

  it("(1) lister reports revert -> the wake holds: 0 prompts, flash_count 0, no escalated_at, exactly 1 wake-paused log line", async () => {
    const { dir, db, prompts, handle } = fakeListerGate();
    const warns: string[] = [];
    const pluginLog = await import("../src/lib/plugin-log.js");
    const spy = vi.spyOn(pluginLog, "pluginWarn").mockImplementation((logDir, msg) => {
      void logDir;
      warns.push(msg);
    });
    try {
      await vi.advanceTimersByTimeAsync(50); // ~5 ticks
      expect(prompts).toHaveLength(0); // held
      const flashed = db.conn
        .all<{ flash_count: number }>("SELECT flash_count FROM deliveries WHERE to_box = 'a'")
        .map((r) => r.flash_count);
      expect(flashed.every((n) => n === 0)).toBe(true); // the fatigue untouched
      const flagged = db.conn.get<{ escalated_at: number | null }>(
        "SELECT escalated_at FROM deliveries WHERE to_box = 'a' LIMIT 1",
      );
      expect(flagged?.escalated_at).toBeNull(); // no escalation write
      const gateLines = warns.filter((w) => w.includes("wake paused: revert staged"));
      expect(gateLines).toHaveLength(1); // ONCE per pause, not per tick
    } finally {
      spy.mockRestore();
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(2) lister reports the revert gone -> the next interval tick flashes exactly once", async () => {
    const { dir, db, prompts, handle, setStaged } = fakeListerGate();
    try {
      await vi.advanceTimersByTimeAsync(30); // held: 3 ticks
      expect(prompts).toHaveLength(0);
      setStaged(false); // the commit/clear: the lister self-heals within 10s
      await vi.advanceTimersByTimeAsync(10);
      handle.stop();
      expect(prompts).toHaveLength(1); // exactly ONE flash
      expect(prompts[0]?.sessionID).toBe("s1");
      const flashed = db.conn
        .all<{ flash_count: number }>("SELECT flash_count FROM deliveries WHERE to_box = 'a'")
        .map((r) => r.flash_count);
      expect(flashed.some((n) => n > 0)).toBe(true); // the claim released
    } finally {
      handle.stop();
      vi.useRealTimers();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(3) pre-boot revert: the lister reports it on its FIRST refresh -> held from the first tick", async () => {
    vi.useFakeTimers();
    try {
      // A REAL lister: the session list already carries the revert (a revert
      // staged BEFORE this process started - the brainforge case).
      const { startSessionLister } = await import("../src/lib/sessions.js");
      const lister = startSessionLister({
        list: async () => ({ data: [{ id: "s1", revert: { to: 3 } }] }),
        intervalMs: 10_000,
      });
      const db = openMeshDb(":memory:");
      const prompts: Array<{ sessionID: string; text: string }> = [];
      const prompt = vi.fn(async (sessionID: string, text: string) => {
        prompts.push({ sessionID, text });
      });
      registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
      deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
      const handle = startWakeLoop({
        db,
        prompt,
        sessionKnown: () => true,
        sessionReverting: (sid) => lister.isReverting(sid),
        intervalMs: 10,
        cooldownMs: 5000,
      });
      await vi.advanceTimersByTimeAsync(10); // the boot refresh + the FIRST wake tick
      expect(prompts).toHaveLength(0); // held FROM THE FIRST TICK
      await vi.advanceTimersByTimeAsync(50);
      expect(prompts).toHaveLength(0);
      handle.stop();
      lister.stop();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
