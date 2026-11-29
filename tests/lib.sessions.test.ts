import { describe, expect, it, vi } from "vitest";

import { startSessionLister } from "../src/lib/sessions.js";

function page(ids: string[], cursor?: { next?: string | null }) {
  return {
    data: ids.map((id) => ({ id })),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

describe("session lister", () => {
  it("snapshots the paginated host list and chains cursors", async () => {
    const calls: Array<{ cursor?: string }> = [];
    const list = vi.fn(async (input: { cursor?: string }) => {
      calls.push(input);
      if (input.cursor === undefined) {
        return page(["a"], { next: "cursor-2" });
      }
      return page(["b"]);
    });

    const lister = startSessionLister({ list, intervalMs: 60_000 });
    await vi.waitFor(() => {
      expect(lister.has("a")).toBe(true);
      expect(lister.has("b")).toBe(true);
    });

    // Both pages walked, the cursor chained to the second call.
    expect(list).toHaveBeenCalledTimes(2);
    expect(calls[1]?.cursor).toBe("cursor-2");
    expect(lister.has("unknown")).toBe(false);

    lister.stop();
  });

  it("excludes archived sessions from the live set", async () => {
    const list = vi.fn(async () => ({
      data: [{ id: "live" }, { id: "dead", time: { archived: 123 } }],
    }));
    const lister = startSessionLister({ list, intervalMs: 60_000 });

    await vi.waitFor(() => {
      expect(lister.has("live")).toBe(true);
    });
    expect(lister.has("dead")).toBe(false);

    lister.stop();
  });

  it("serves the cached snapshot between refreshes (interval TTL)", async () => {
    const list = vi.fn(async () => page(["s1"]));
    const lister = startSessionLister({ list, intervalMs: 30 });

    await vi.waitFor(() => {
      expect(list).toHaveBeenCalled();
    });
    const afterFirst = list.mock.calls.length;
    expect(lister.has("s1")).toBe(true);

    // No list call until the next interval fires; the snapshot is cached.
    await vi.waitFor(
      () => {
        expect(list.mock.calls.length).toBeGreaterThan(afterFirst);
      },
      { timeout: 500 },
    );

    lister.stop();
  });

  it("keeps the previous snapshot when a refresh fails", async () => {
    let calls = 0;
    const onError = vi.fn();
    const list = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return page(["s1"]);
      throw new Error("host gone");
    });
    const lister = startSessionLister({ list, intervalMs: 20, onError });

    await vi.waitFor(() => {
      expect(lister.has("s1")).toBe(true);
    });
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
    });
    // Stale liveness is kept: the wake may prompt a dead session and the
    // host refuses it — that beats starving a live one.
    expect(lister.has("s1")).toBe(true);

    lister.stop();
  });

  it("stops refreshing on stop() and tolerates a double stop", async () => {
    const list = vi.fn(async () => page(["s1"]));
    const lister = startSessionLister({ list, intervalMs: 20 });

    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(1);
    });
    lister.stop();
    lister.stop();

    const after = list.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(list.mock.calls.length).toBe(after);
  });
});

describe("the reverting rebuild (0.34.9 round 12, the stale-entry fix)", () => {
  it("(1) a reverting session archived on the next refresh -> isReverting false", async () => {
    vi.useFakeTimers();
    try {
      type Row = { id: string; revert?: { to: number }; time?: { archived: number } };
      const list = vi.fn<(input: { cursor?: string }) => Promise<{ data: Row[] }>>(async () => ({
        data: [{ id: "s1", revert: { to: 3 } }, { id: "s2" }],
      }));
      const lister = startSessionLister({ list, intervalMs: 10_000 });
      await vi.advanceTimersByTimeAsync(10); // the boot refresh
      expect(lister.isReverting("s1")).toBe(true);
      (list as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
        data: [{ id: "s1", time: { archived: 123 } }, { id: "s2" }],
      }));
      await vi.advanceTimersByTimeAsync(10_000); // the next refresh
      expect(lister.isReverting("s1")).toBe(false); // the archived entry dropped
      lister.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("(2) a reverting session gone from session.list -> isReverting false", async () => {
    vi.useFakeTimers();
    try {
      type Row = { id: string; revert?: { to: number } };
      const list = vi.fn<(input: { cursor?: string }) => Promise<{ data: Row[] }>>(async () => ({
        data: [{ id: "s1", revert: { to: 3 } }],
      }));
      const lister = startSessionLister({ list, intervalMs: 10_000 });
      await vi.advanceTimersByTimeAsync(10);
      expect(lister.isReverting("s1")).toBe(true);
      list.mockImplementation(async () => ({ data: [{ id: "s2" }] }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lister.isReverting("s1")).toBe(false); // the deleted session dropped
      expect(lister.isReverting("s2")).toBe(false);
      lister.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("(3) session.list throws on page 2 -> the previous reverting set unchanged", async () => {
    vi.useFakeTimers();
    try {
      const errors: unknown[] = [];
      const list = vi.fn(async (input: { cursor?: string }) => {
        if (input.cursor === undefined) {
          return {
            data: [{ id: "s1", revert: { to: 3 } }],
            cursor: { next: "page-2" },
          };
        }
        throw new Error("page-2 boom");
      });
      const lister = startSessionLister({
        list,
        intervalMs: 10_000,
        onError: (e) => errors.push(e),
      });
      await vi.advanceTimersByTimeAsync(10); // the boot refresh throws on page 2
      expect(errors).toHaveLength(1);
      // The rebuild never ran: the set = the PREVIOUS value (empty at boot).
      expect(lister.isReverting("s1")).toBe(false);
      lister.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
