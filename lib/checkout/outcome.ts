import type { OrderRow, OrderStatus } from "@/types/supabase";

/**
 * Why an order ended without a payment (Phase 21), for the order pages and the
 * admin list. Worked out from the status and whether Midtrans ever had a
 * transaction for it, so the database needs no reason column.
 */

/** Failed, Expired and Cancelled: shown in red, with a reason. */
export const CLOSED_STATUSES: readonly OrderStatus[] = [
  "failed",
  "expired",
  "cancelled",
];

export const isClosed = (status: OrderStatus): boolean =>
  CLOSED_STATUSES.includes(status);

export type Audience = "buyer" | "admin";

export interface Outcome {
  /** The admin list's short form, e.g. "No method chosen". */
  short: string;
  /** One sentence for the order page. */
  line: string;
}

/** Null for pending and paid orders. */
export function orderOutcome(
  order: Pick<OrderRow, "status" | "midtrans_transaction_id">,
  audience: Audience,
): Outcome | null {
  const hadTransaction = !!order.midtrans_transaction_id;
  switch (order.status) {
    case "failed":
      return hadTransaction
        ? { short: "Declined", line: "The payment was declined." }
        : // Snap refused to start the payment (startCheckout).
          {
            short: "Not started",
            line: "Midtrans couldn't start this payment.",
          };
    case "expired":
      return hadTransaction
        ? {
            short: "Expired by Midtrans",
            line: "Midtrans expired the payment before it was completed.",
          }
        : {
            short: "No method chosen",
            line: "The payment window closed before a payment method was chosen.",
          };
    case "cancelled":
      return {
        short: "Cancelled by buyer",
        line:
          audience === "buyer"
            ? "You cancelled this order."
            : "Cancelled by the buyer.",
      };
    default:
      return null;
  }
}
