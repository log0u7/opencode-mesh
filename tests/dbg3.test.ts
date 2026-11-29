import { describe, expect, it, vi } from "vitest";
import { openMeshDb } from "../src/lib/db.js";
import { registerMailbox, deliverMessage } from "../src/lib/mail.js";
import { startWakeLoop, createExecutionTracker } from "../src/lib/wake.js";

describe("dbg3 minimal", () => {
  it("minimal wake with tick trace", async () => {
    const db = openMeshDb(":memory:");
    const prompts: Array<{ sessionID: string; text: string }> = [];
    const prompt = vi.fn(async (sessionID: string, text: string) => {
      prompts.push({ sessionID, text });
      return Promise.resolve();
    });
    registerMailbox(db, { name: "a", session_id: "s1", now: 1000 });
    deliverMessage(db, { from: "n", to_box: "a", subject: "s", body: "b", created_at: 1000 });
    console.log(
      "DBG pre-loop delivery:",
      JSON.stringify(db.conn.all("SELECT d.to_box, d.status FROM deliveries d")),
    );
    const handle = startWakeLoop({
      db,
      prompt,
      sessionKnown: () => true,
      intervalMs: 10,
      cooldownMs: 5000,
    });
    void handle;
    await new Promise((r) => setTimeout(r, 200));
    console.log("DBG prompts:", prompts.length);
    handle.stop();
    expect(prompts.length).toBe(1);
  });
});
