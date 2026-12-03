import { describe, expect, it } from "vitest";
import type { OrderStatus } from "@/types/supabase";
import { CLOSED_STATUSES, isClosed, orderOutcome } from "./outcome";

/** Why an order ended without a payment (Phase 21). */

const o = (status: OrderStatus, tx: string | null = null) => ({
  status,
  midtrans_transaction_id: tx,
});

describe("orderOutcome", () => {
  it("gives the admin list's short reasons", () => {
    expect(orderOutcome(o("failed", "tx"), "admin")?.short).toBe("Declined");
    expect(orderOutcome(o("expired"), "admin")?.short).toBe("No method chosen");
    expect(orderOutcome(o("expired", "tx"), "admin")?.short).toBe(
      "Expired by Midtrans",
    );
    expect(orderOutcome(o("cancelled"), "admin")?.short).toBe(
      "Cancelled by buyer",
    );
  });

  it("tells the buyer and the admin about a cancel in their own words", () => {
    expect(orderOutcome(o("cancelled"), "buyer")?.line).toBe(
      "You cancelled this order.",
    );
    expect(orderOutcome(o("cancelled", "tx"), "admin")?.line).toBe(
      "Cancelled by the buyer.",
    );
  });

  it("says what happened to an expired or failed order", () => {
    expect(orderOutcome(o("expired"), "buyer")?.line).toBe(
      "The payment window closed before a payment method was chosen.",
    );
    expect(orderOutcome(o("expired", "tx"), "buyer")?.line).toBe(
      "Midtrans expired the payment before it was completed.",
    );
    expect(orderOutcome(o("failed", "tx"), "buyer")?.line).toBe(
      "The payment was declined.",
    );
    // Failed without a transaction: Snap refused to start the payment.
    expect(orderOutcome(o("failed"), "admin")).toEqual({
      short: "Not started",
      line: "Midtrans couldn't start this payment.",
    });
  });

  it("has nothing to say about pending or paid orders", () => {
    for (const s of ["pending", "paid"] as const) {
      expect(orderOutcome(o(s, "tx"), "buyer")).toBeNull();
      expect(orderOutcome(o(s), "admin")).toBeNull();
    }
  });

  it("treats exactly failed, expired and cancelled as closed (the red badges)", () => {
    expect([...CLOSED_STATUSES].sort()).toEqual([
      "cancelled",
      "expired",
      "failed",
    ]);
    expect(isClosed("pending")).toBe(false);
    expect(isClosed("paid")).toBe(false);
    expect(isClosed("expired")).toBe(true);
  });
});
