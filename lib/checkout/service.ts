import "server-only";
import type { OrderRow, OrderStatus } from "@/types/supabase";
import type { CheckoutConfig } from "./config";
import { STATUS_LABEL } from "./labels";
import {
  cancelTransaction,
  createSnapToken,
  fetchStatus,
  MidtransError,
  PAYMENT_EXPIRY_MINUTES,
  type MidtransTransaction,
} from "./midtrans";
import {
  amountMatches,
  buildOrderDraft,
  mapMidtransStatus,
  newOrderNo,
} from "./order";
import { verifySignature } from "./signature";

/**
 * The checkout's server-side steps (Phase 17a), with the database and the
 * visitor passed in, so the Server Actions (actions.ts) and the notification
 * Route Handler stay thin and these can be tested with `fetch` mocked.
 */

export interface PaymentPatch {
  status?: OrderStatus | null;
  paymentType?: string | null;
  transactionId?: string | null;
  snapToken?: string | null;
}

export interface NewOrder {
  owner: string;
  orderNo: string;
  buildName: string;
  parts: Record<string, string>;
  items: OrderRow["items"];
  pcIDR: number;
  setupIDR: number;
  totalIDR: number;
}

/** Where orders live (lib/checkout/store.ts is the Supabase one). */
export interface OrderStore {
  /** Reads as the visitor, under RLS: their own order, or any order for an admin. */
  read(id: string): Promise<OrderRow | null>;
  /** create_order. Throws OrderLimitError at the spam cap, OrderNoTakenError on a clash. */
  create(order: NewOrder): Promise<OrderRow>;
  /** set_order_payment. An empty patch reads the order. Null for an unknown order_no. */
  setPayment(orderNo: string, patch: PaymentPatch): Promise<OrderRow | null>;
}

export class OrderLimitError extends Error {}
export class OrderNoTakenError extends Error {}

export interface Buyer {
  id: string;
  displayName: string;
  role: "user" | "admin";
}

export type CheckoutError =
  | "not-configured"
  | "login"
  | "empty"
  | "incompatible"
  | "limit"
  | "not-found"
  | "midtrans"
  | "failed";

export type Failure = { ok: false; code: CheckoutError; error: string };

const fail = (code: CheckoutError, error: string): Failure => ({
  ok: false,
  code,
  error,
});

const MIDTRANS_DOWN = "Couldn't reach Midtrans. Try again in a moment.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a well-formed order id (a UUID); anything else is "not found". */
export const isOrderId = (id: unknown): id is string =>
  typeof id === "string" && UUID.test(id);

// ---------------------------------------------------------------------------
// Start a checkout
// ---------------------------------------------------------------------------

export type StartResult =
  { ok: true; orderId: string; orderNo: string; token: string } | Failure;

export async function startCheckout(
  deps: {
    config: CheckoutConfig;
    store: OrderStore;
    buyer: Buyer;
    orderNo?: () => string;
  },
  input: { name?: unknown; parts?: unknown },
): Promise<StartResult> {
  const { config, store, buyer } = deps;
  const draft = buildOrderDraft(input?.parts, input?.name);
  if (!draft.ok)
    return draft.reason === "empty"
      ? fail("empty", "Add at least one part to check out.")
      : fail(
          "incompatible",
          `Fix ${draft.errors} compatibility error${draft.errors === 1 ? "" : "s"} to check out.`,
        );

  let order: OrderRow | undefined;
  for (let attempt = 0; !order; attempt++) {
    try {
      order = await store.create({
        owner: buyer.id,
        orderNo: (deps.orderNo ?? newOrderNo)(),
        buildName: draft.buildName,
        parts: draft.parts as Record<string, string>,
        items: draft.items,
        pcIDR: draft.pcIDR,
        setupIDR: draft.setupIDR,
        totalIDR: draft.totalIDR,
      });
    } catch (e) {
      if (e instanceof OrderLimitError)
        return fail(
          "limit",
          "You have 5 unpaid orders from the last hour. Finish one or wait for it to expire, then try again.",
        );
      // A clash of random order numbers: try a new one, once.
      if (e instanceof OrderNoTakenError && attempt === 0) continue;
      console.error("[checkout] couldn't create the order", errorText(e));
      return fail("failed", "Couldn't start the checkout. Try again.");
    }
  }

  let token: string;
  try {
    ({ token } = await createSnapToken(
      {
        orderNo: order.order_no,
        totalIDR: order.total_idr,
        items: order.items,
        displayName: buyer.displayName,
      },
      config.serverKey,
    ));
  } catch (e) {
    console.error(
      `[checkout] Snap refused order ${order.order_no}`,
      errorText(e),
    );
    // Don't leave a pending order nobody can pay (it would count toward the cap).
    await store
      .setPayment(order.order_no, { status: "failed" })
      .catch(() => undefined);
    return fail("midtrans", MIDTRANS_DOWN);
  }

  try {
    await store.setPayment(order.order_no, { snapToken: token });
  } catch (e) {
    // The pop-up still works with this token; only "Continue payment" won't.
    console.error(
      `[checkout] couldn't store the token for ${order.order_no}`,
      errorText(e),
    );
  }
  return { ok: true, orderId: order.id, orderNo: order.order_no, token };
}

// ---------------------------------------------------------------------------
// Ask Midtrans what happened (the main path: works where the webhook can't)
// ---------------------------------------------------------------------------

export type RefreshResult =
  { ok: true; order: OrderRow; changed: boolean } | Failure;

/**
 * Applies what Midtrans says about a transaction to the order, after checking
 * it is this order and this amount. Returns the order as it now is.
 */
async function applyTransaction(
  store: OrderStore,
  order: OrderRow,
  tx: MidtransTransaction,
): Promise<{ order: OrderRow; applied: boolean; mismatch?: string }> {
  if (tx.order_id !== undefined && tx.order_id !== order.order_no)
    return { order, applied: false, mismatch: "order id" };
  if (!amountMatches(tx.gross_amount, order.total_idr))
    return { order, applied: false, mismatch: "amount" };
  const status = mapMidtransStatus(tx);
  if (!status) return { order, applied: false };
  const next = await store.setPayment(order.order_no, {
    status,
    paymentType: tx.payment_type ?? null,
    transactionId: tx.transaction_id ?? null,
  });
  return { order: next ?? order, applied: true };
}

export async function refreshOrder(
  deps: { config: CheckoutConfig; store: OrderStore },
  orderId: unknown,
): Promise<RefreshResult> {
  const { config, store } = deps;
  if (!isOrderId(orderId)) return fail("not-found", "Order not found.");
  const order = await store.read(orderId);
  if (!order) return fail("not-found", "Order not found.");
  // Paid is final: nothing Midtrans says can change it.
  if (order.status === "paid") return { ok: true, order, changed: false };

  let result: Awaited<ReturnType<typeof fetchStatus>>;
  try {
    result = await fetchStatus(order.order_no, config.serverKey);
  } catch (e) {
    console.error(
      `[checkout] status check failed for ${order.order_no}`,
      errorText(e),
    );
    return fail("midtrans", MIDTRANS_DOWN);
  }
  // No transaction yet (no payment method chosen): still pending.
  if (!result.found) return { ok: true, order, changed: false };

  const applied = await applyTransaction(store, order, result.transaction);
  if (applied.mismatch) {
    console.warn(
      `[checkout] Midtrans's ${applied.mismatch} doesn't match order ${order.order_no}; ignored`,
    );
    return fail(
      "failed",
      "Midtrans's record doesn't match this order, so it wasn't changed.",
    );
  }
  return {
    ok: true,
    order: applied.order,
    changed: applied.order.status !== order.status,
  };
}

// ---------------------------------------------------------------------------
// Continue paying a pending order
// ---------------------------------------------------------------------------

export type ResumeResult = { ok: true; token: string } | Failure;

export async function resumePayment(
  deps: { store: OrderStore; buyer: Buyer },
  orderId: unknown,
): Promise<ResumeResult> {
  if (!isOrderId(orderId)) return fail("not-found", "Order not found.");
  const order = await deps.store.read(orderId);
  // Only the buyer pays: an admin can see the order, not continue its payment.
  if (!order || order.owner !== deps.buyer.id)
    return fail("not-found", "Order not found.");
  if (order.status !== "pending" || !order.snap_token)
    return fail("failed", "This order can't be paid any more.");
  return { ok: true, token: order.snap_token };
}

// ---------------------------------------------------------------------------
// Cancel a pending order (Phase 21: the buyer only)
// ---------------------------------------------------------------------------

export type CancelResult = { ok: true; order: OrderRow } | Failure;

/**
 * The buyer cancels their own pending order. Midtrans is asked to cancel the
 * transaction first, then the order is marked cancelled; with no transaction
 * at Midtrans yet (Snap closed before a method was chosen) there is nothing to
 * cancel there. Admins can't cancel: only the owner passes the check below,
 * whatever RLS lets an admin read.
 *
 * If Midtrans refuses (412: already paid, expired or cancelled there), the
 * order gets Midtrans's own status instead, and the buyer is told why it
 * wasn't cancelled.
 */
export async function cancelOrder(
  deps: { config: CheckoutConfig; store: OrderStore; buyer: Buyer },
  orderId: unknown,
): Promise<CancelResult> {
  const { config, store, buyer } = deps;
  if (!isOrderId(orderId)) return fail("not-found", "Order not found.");
  const order = await store.read(orderId);
  if (!order || order.owner !== buyer.id)
    return fail("not-found", "Order not found.");
  if (order.status !== "pending")
    return fail(
      "failed",
      `This order is already ${STATUS_LABEL[order.status].toLowerCase()}.`,
    );

  let outcome: Awaited<ReturnType<typeof cancelTransaction>>;
  try {
    outcome = await cancelTransaction(order.order_no, config.serverKey);
  } catch (e) {
    console.error(
      `[checkout] cancel failed for ${order.order_no}`,
      errorText(e),
    );
    return fail("midtrans", MIDTRANS_DOWN);
  }

  if (outcome === "refused") {
    const now = await refreshOrder(deps, orderId);
    if (!now.ok) return now;
    return fail(
      "failed",
      now.order.status === "paid"
        ? "Midtrans has already received this payment, so it can't be cancelled."
        : now.order.status === "pending"
          ? "Midtrans wouldn't cancel this payment. Try again in a moment."
          : `Midtrans says this order is ${STATUS_LABEL[now.order.status].toLowerCase()}, so it wasn't cancelled.`,
    );
  }

  const next = await store.setPayment(order.order_no, { status: "cancelled" });
  if (!next) return fail("not-found", "Order not found.");
  // A notification can land in between: paid stays paid.
  if (next.status !== "cancelled")
    return fail(
      "failed",
      `This order is already ${STATUS_LABEL[next.status].toLowerCase()}.`,
    );
  return { ok: true, order: next };
}

// ---------------------------------------------------------------------------
// Stale pending orders (Phase 21): resolved when the order pages load
// ---------------------------------------------------------------------------

/**
 * A pending order this long after it was created has outlived Snap's payment
 * window (PAYMENT_EXPIRY_MINUTES) plus a grace period, so Midtrans has either
 * expired its transaction or never had one.
 */
export const STALE_AFTER_MINUTES = PAYMENT_EXPIRY_MINUTES + 10;
/** At most this many stale orders are resolved per page load. */
export const SWEEP_LIMIT = 5;
/** And a page never waits longer than this for them. */
export const SWEEP_TIMEOUT_MS = 2500;

const STALE_AFTER_MS = STALE_AFTER_MINUTES * 60_000;

/** Created before this moment (ISO) and still pending = stale. */
export function staleCutoff(now: Date): string {
  return new Date(now.getTime() - STALE_AFTER_MS).toISOString();
}

export function isStale(
  order: Pick<OrderRow, "status" | "created_at">,
  now: Date,
): boolean {
  return (
    order.status === "pending" &&
    Date.parse(order.created_at) <= now.getTime() - STALE_AFTER_MS
  );
}

/**
 * One stale order: Midtrans's status if it has a transaction (usually
 * "expire" → expired; a late settlement → paid), otherwise expired, because
 * without a transaction Midtrans never sends "expire" and the Snap token has
 * run out.
 */
async function resolveStale(
  deps: { config: CheckoutConfig; store: OrderStore },
  order: OrderRow,
  timeoutMs: number,
): Promise<OrderRow> {
  const result = await fetchStatus(
    order.order_no,
    deps.config.serverKey,
    timeoutMs,
  );
  if (!result.found)
    return (
      (await deps.store.setPayment(order.order_no, { status: "expired" })) ??
      order
    );
  const applied = await applyTransaction(deps.store, order, result.transaction);
  if (applied.mismatch)
    console.warn(
      `[checkout] Midtrans's ${applied.mismatch} doesn't match stale order ${order.order_no}; ignored`,
    );
  return applied.order;
}

export interface SweepResult {
  /** Stale orders looked at (at most SWEEP_LIMIT). */
  checked: number;
  /** How many of them changed status. */
  changed: number;
  /** The orders that changed, as they now are. */
  updated: OrderRow[];
  /** True if the time ran out first (the rest are left for the next load). */
  timedOut: boolean;
}

/**
 * Resolves up to SWEEP_LIMIT stale pending orders from `orders` (oldest
 * first, in parallel) and never takes longer than `timeoutMs`: work still
 * running then is left to finish or not (the next load tries again). Errors
 * are logged, never thrown, so a page always renders.
 */
export async function sweepStaleOrders(
  deps: {
    config: CheckoutConfig;
    store: OrderStore;
    now: Date;
    timeoutMs?: number;
  },
  orders: readonly OrderRow[],
): Promise<SweepResult> {
  const timeoutMs = deps.timeoutMs ?? SWEEP_TIMEOUT_MS;
  const stale = orders
    .filter((o) => isStale(o, deps.now))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .slice(0, SWEEP_LIMIT);
  if (!stale.length)
    return { checked: 0, changed: 0, updated: [], timedOut: false };

  const updated: OrderRow[] = [];
  const work = Promise.all(
    stale.map((o) =>
      resolveStale(deps, o, timeoutMs).then(
        (next) => {
          if (next.status !== o.status) updated.push(next);
        },
        (e) =>
          console.warn(
            `[checkout] couldn't resolve stale order ${o.order_no}`,
            errorText(e),
          ),
      ),
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const outcome = await Promise.race([
    work.then(() => "done" as const),
    deadline,
  ]);
  clearTimeout(timer);
  return {
    checked: stale.length,
    changed: updated.length,
    updated: [...updated],
    timedOut: outcome === "timeout",
  };
}

// ---------------------------------------------------------------------------
// Midtrans's notification (webhook)
// ---------------------------------------------------------------------------

/** How long the webhook waits for the status API (Midtrans wants an answer in 5 s). */
export const NOTIFICATION_STATUS_TIMEOUT_MS = 3500;

export interface NotificationResult {
  status: 200 | 400 | 403;
  note: string;
}

let warnedNoSignatureKey = false;

/** Test hook: forget that the missing-key warning was logged. */
export function resetSignatureKeyWarning(): void {
  warnedNoSignatureKey = false;
}

/**
 * Handles one notification. Without MIDTRANS_SIGNATURE_KEY nothing can be
 * verified, so every notification is a 403 (one warning per server process);
 * the order page's "Check payment status" still works. A bad signature is a
 * 403; once the signature is good the answer is always 200 (so Midtrans stops retrying), whatever happened
 * next. The notification itself is never trusted for the status: the order is
 * checked against the body's amount, then Midtrans's status API is asked, and
 * that answer is applied (with the status rules in the database).
 */
export async function handleNotification(
  deps: {
    config: CheckoutConfig;
    store: OrderStore;
    statusTimeoutMs?: number;
  },
  body: unknown,
): Promise<NotificationResult> {
  const { config, store } = deps;
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { status: 400, note: "not a JSON object" };
  const n = body as Record<string, unknown>;
  if (!config.signatureKey) {
    if (!warnedNoSignatureKey) {
      warnedNoSignatureKey = true;
      console.warn("[midtrans] MIDTRANS_SIGNATURE_KEY not set");
    }
    return { status: 403, note: "no signature key" };
  }
  if (!verifySignature(n, config.signatureKey)) {
    console.warn(
      `[midtrans] notification with a bad signature (order_id ${printable(n.order_id)}, status_code ${printable(n.status_code)})`,
    );
    return { status: 403, note: "bad signature" };
  }
  const orderNo = n.order_id as string;

  try {
    // An empty patch reads the order (there's no session here).
    const order = await store.setPayment(orderNo, {});
    if (!order) return { status: 200, note: "unknown order" };
    if (!amountMatches(n.gross_amount, order.total_idr)) {
      console.warn(
        `[midtrans] notification amount doesn't match order ${orderNo}; ignored`,
      );
      return { status: 200, note: "amount mismatch" };
    }
    if (order.status === "paid") return { status: 200, note: "already paid" };

    const result = await fetchStatus(
      orderNo,
      config.serverKey,
      deps.statusTimeoutMs ?? NOTIFICATION_STATUS_TIMEOUT_MS,
    );
    if (!result.found) return { status: 200, note: "no transaction yet" };
    const applied = await applyTransaction(store, order, result.transaction);
    if (applied.mismatch) {
      console.warn(
        `[midtrans] status API ${applied.mismatch} doesn't match order ${orderNo}; ignored`,
      );
      return { status: 200, note: `${applied.mismatch} mismatch` };
    }
    return {
      status: 200,
      note: applied.applied ? applied.order.status : "no change",
    };
  } catch (e) {
    // Logged; refreshOrder (the order page) will catch up.
    console.error(
      `[midtrans] notification for ${orderNo} not applied`,
      errorText(e),
    );
    return { status: 200, note: "not applied" };
  }
}

/** A short, safe rendering of an untrusted value for the log. */
function printable(v: unknown): string {
  return typeof v === "string"
    ? JSON.stringify(v.slice(0, 60).replace(/[^\x20-\x7e]/g, "?"))
    : typeof v;
}

function errorText(e: unknown): string {
  if (e instanceof MidtransError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
