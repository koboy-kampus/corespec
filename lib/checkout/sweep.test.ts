import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderRow } from "@/types/supabase";

/**
 * The order pages' sweep (Phase 21): io() before the clock is read (so never
 * during a prerender), the visitor's own orders or everyone's, and a page
 * always renders, even when the sweep fails.
 */

const calls: string[] = [];
const sweep = vi.fn();
const readStale = vi.fn();

/** io() moves the clock: a time read after it is AFTER_IO, before it BEFORE. */
const BEFORE = new Date("2000-01-01T00:00:00.000Z");
const AFTER_IO = new Date("2026-12-03T10:00:00.000Z");

vi.mock("next/cache", () => ({
  io: vi.fn(async () => {
    calls.push("io");
    vi.setSystemTime(AFTER_IO);
  }),
}));
vi.mock("./config", () => ({
  checkoutConfig: () =>
    process.env.SWEEP_TEST_OFF
      ? null
      : {
          serverKey: "k",
          clientKey: "c",
          writeSecret: "s",
          signatureKey: "g",
        },
}));
vi.mock("./read", () => ({
  readStalePending: (...a: unknown[]) => {
    calls.push("read");
    return readStale(...a);
  },
}));
vi.mock("./store", () => ({ sessionOrderStore: () => ({}) }));
vi.mock("./service", async (orig) => ({
  ...(await orig<typeof import("./service")>()),
  sweepStaleOrders: (...a: unknown[]) => {
    calls.push("sweep");
    return sweep(...a);
  },
}));

const supabase = {} as never;
const order = {
  id: "11111111-1111-4111-8111-111111111111",
  status: "pending",
  created_at: "2026-11-17T03:00:00.000Z",
} as OrderRow;

beforeEach(() => {
  calls.length = 0;
  sweep.mockReset();
  readStale.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(BEFORE);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.SWEEP_TEST_OFF;
});

describe("sweepForPage", () => {
  it("waits for io() before reading the clock or the database", async () => {
    readStale.mockResolvedValue([order]);
    sweep.mockResolvedValue({
      checked: 1,
      changed: 1,
      updated: [],
      timedOut: false,
    });
    const { sweepForPage } = await import("./sweep");
    await sweepForPage(supabase, "owner-1");
    expect(calls).toEqual(["io", "read", "sweep"]);
    // The cutoff and "now" come from the clock as it was after io().
    expect(readStale.mock.calls[0][1]).toBe("2026-12-03T08:50:00.000Z");
    expect((sweep.mock.calls[0][0] as { now: Date }).now).toEqual(AFTER_IO);
  });

  it("limits a buyer to their own orders; an admin sweeps everyone's", async () => {
    readStale.mockResolvedValue([]);
    const { sweepForPage } = await import("./sweep");
    await sweepForPage(supabase, "owner-1");
    expect(readStale.mock.calls[0][3]).toBe("owner-1");
    await sweepForPage(supabase);
    expect(readStale.mock.calls[1][3]).toBeUndefined();
    // Nothing stale: Midtrans isn't asked.
    expect(sweep).not.toHaveBeenCalled();
  });

  it("asks for at most 5, within 2.5 s minus the time the query took", async () => {
    readStale.mockResolvedValue([order]);
    sweep.mockResolvedValue({
      checked: 1,
      changed: 0,
      updated: [],
      timedOut: false,
    });
    const { sweepForPage } = await import("./sweep");
    await sweepForPage(supabase);
    expect(readStale.mock.calls[0][2]).toBe(5);
    const { timeoutMs } = sweep.mock.calls[0][0] as { timeoutMs: number };
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(2500);
  });

  it("never throws: a failed query skips the sweep", async () => {
    readStale.mockRejectedValue(new Error("db down"));
    const { sweepForPage } = await import("./sweep");
    await expect(sweepForPage(supabase)).resolves.toMatchObject({ changed: 0 });
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      "[checkout] sweep skipped",
      "db down",
    );
  });

  it("does nothing at all when checkout is off", async () => {
    process.env.SWEEP_TEST_OFF = "1";
    const { sweepForPage } = await import("./sweep");
    await sweepForPage(supabase);
    expect(calls).toEqual([]);
  });
});

describe("sweepOne", () => {
  it("returns the order as Midtrans left it, after io()", async () => {
    const expired = { ...order, status: "expired" } as OrderRow;
    sweep.mockResolvedValue({
      checked: 1,
      changed: 1,
      updated: [expired],
      timedOut: false,
    });
    const { sweepOne } = await import("./sweep");
    expect(await sweepOne(supabase, order)).toBe(expired);
    expect(calls).toEqual(["io", "sweep"]);
    expect((sweep.mock.calls[0][0] as { now: Date }).now).toEqual(AFTER_IO);
  });

  it("skips orders that aren't pending, and survives a failure", async () => {
    const { sweepOne } = await import("./sweep");
    const paid = { ...order, status: "paid" } as OrderRow;
    expect(await sweepOne(supabase, paid)).toBe(paid);
    expect(calls).toEqual([]);
    sweep.mockRejectedValue(new Error("boom"));
    expect(await sweepOne(supabase, order)).toBe(order);
  });
});
