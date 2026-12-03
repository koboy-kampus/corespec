import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPreset } from "@/lib/presets";
import type { OrderRow, OrderStatus } from "@/types/supabase";
import { snapRequestBody } from "./midtrans";
import {
  cancelOrder,
  handleNotification,
  isStale,
  resetSignatureKeyWarning,
  staleCutoff,
  STALE_AFTER_MINUTES,
  sweepStaleOrders,
  SWEEP_LIMIT,
  OrderLimitError,
  OrderNoTakenError,
  refreshOrder,
  resumePayment,
  startCheckout,
  type NewOrder,
  type OrderStore,
  type PaymentPatch,
} from "./service";

/**
 * The checkout's server steps with Midtrans (`fetch`) mocked and an in-memory
 * order store that follows the same status rules as set_order_payment (the
 * real rules are tested against Postgres in supabase/tests/rls.sql).
 */

const config = {
  serverKey: "SB-Mid-server-UNIT-TEST",
  clientKey: "SB-Mid-client-UNIT-TEST",
  writeSecret: "unit-test-secret",
  signatureKey: "unit-test-signature-secret-key",
};
const alice = {
  id: "a0000000-0000-4000-8000-000000000001",
  displayName: "Alice",
  role: "user" as const,
};
const bob = {
  id: "b0000000-0000-4000-8000-000000000002",
  displayName: "Bob",
  role: "user" as const,
};
const budget = getPreset("budget-1080p")!;

class MemoryStore implements OrderStore {
  rows: OrderRow[] = [];
  /** Whose session the store reads as (RLS: own rows, or all for an admin). */
  constructor(private viewer: { id: string; role: string } | null = alice) {}
  as(viewer: { id: string; role: string } | null) {
    const s = new MemoryStore(viewer);
    s.rows = this.rows;
    return s;
  }
  async read(id: string) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || !this.viewer) return null;
    return this.viewer.role === "admin" || row.owner === this.viewer.id
      ? { ...row }
      : null;
  }
  async create(o: NewOrder) {
    if (this.rows.some((r) => r.order_no === o.orderNo))
      throw new OrderNoTakenError("taken");
    if (
      this.rows.filter((r) => r.owner === o.owner && r.status === "pending")
        .length >= 5
    )
      throw new OrderLimitError("limit");
    const row: OrderRow = {
      id: crypto.randomUUID(),
      order_no: o.orderNo,
      owner: o.owner,
      build_name: o.buildName,
      parts: o.parts,
      items: o.items,
      pc_idr: o.pcIDR,
      setup_idr: o.setupIDR,
      total_idr: o.totalIDR,
      status: "pending",
      payment_type: null,
      midtrans_transaction_id: null,
      snap_token: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      paid_at: null,
      verified_at: null,
      verified_by: null,
      verified_by_name: null,
    };
    this.rows.push(row);
    return { ...row };
  }
  async setPayment(orderNo: string, p: PaymentPatch) {
    const row = this.rows.find((r) => r.order_no === orderNo);
    if (!row) return null;
    const s = p.status ?? null;
    // Phase 21: a cancel only gives way to paid.
    const accept =
      s === null ||
      s === row.status ||
      (row.status !== "paid" &&
        s !== "pending" &&
        (row.status !== "cancelled" || s === "paid"));
    if (accept && s) row.status = s;
    if (accept) {
      row.payment_type = p.paymentType ?? row.payment_type;
      row.midtrans_transaction_id =
        p.transactionId ?? row.midtrans_transaction_id;
    }
    row.snap_token = p.snapToken ?? row.snap_token;
    if (row.status === "paid") row.paid_at ??= new Date().toISOString();
    return { ...row };
  }
}

// --- fetch mock -------------------------------------------------------------

type Reply = { status: number; body: unknown } | Error;
let replies: Reply[];
let calls: { url: string; init: RequestInit }[];

beforeEach(() => {
  replies = [];
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies.shift();
      if (!r) throw new Error(`unexpected fetch to ${url}`);
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.body), { status: r.status });
    }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const snapOk = {
  status: 201,
  body: {
    token: "snap-token-1",
    redirect_url: "https://app.sandbox.midtrans.com/x",
  },
};
const statusReply = (
  order: OrderRow,
  transaction_status: string,
  extra: Record<string, string> = {},
): Reply => ({
  status: 200,
  body: {
    status_code: transaction_status === "pending" ? "201" : "200",
    order_id: order.order_no,
    transaction_status,
    gross_amount: `${order.total_idr}.00`,
    payment_type: "bank_transfer",
    transaction_id: "tx-1",
    ...extra,
  },
});

async function newOrder(store: MemoryStore, buyer = alice) {
  replies.push(snapOk);
  const r = await startCheckout(
    { config, store, buyer },
    { name: "Budget", parts: budget.parts },
  );
  if (!r.ok) throw new Error(r.error);
  return store.rows.find((o) => o.id === r.orderId)!;
}

// --- startCheckout ------------------------------------------------------------

describe("startCheckout", () => {
  it("creates the order from catalogue prices, asks Snap, stores the token", async () => {
    const store = new MemoryStore();
    replies.push(snapOk);
    const r = await startCheckout(
      { config, store, buyer: alice },
      { name: "  Budget  ", parts: { ...budget.parts, totalIDR: 1 } },
    );
    expect(r).toMatchObject({ ok: true, token: "snap-token-1" });
    const row = store.rows[0];
    expect(row).toMatchObject({
      owner: alice.id,
      build_name: "Budget",
      snap_token: "snap-token-1",
      status: "pending",
    });
    expect(row.order_no).toMatch(/^CS-\d{8}-[A-Z0-9]{6}$/);

    // One request, to the sandbox, with Basic auth and the right body.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://app.sandbox.midtrans.com/snap/v1/transactions",
    );
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from(`${config.serverKey}:`).toString("base64")}`,
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(body).toEqual(
      JSON.parse(
        JSON.stringify(
          snapRequestBody({
            orderNo: row.order_no,
            totalIDR: row.total_idr,
            items: row.items,
            displayName: "Alice",
          }),
        ),
      ),
    );
    expect(body.transaction_details.gross_amount).toBe(row.total_idr);
    expect(
      body.item_details.reduce(
        (s: number, i: { price: number }) => s + i.price,
        0,
      ),
    ).toBe(row.total_idr);
    expect(body.expiry).toEqual({ unit: "minutes", duration: 60 });
    // The display name only, never an email.
    expect(body.customer_details).toEqual({ first_name: "Alice" });
    expect(JSON.stringify(body)).not.toMatch(/@|email/i);
  });

  it("refuses an empty or incompatible build without touching the store or Midtrans", async () => {
    const store = new MemoryStore();
    expect(
      await startCheckout({ config, store, buyer: alice }, { parts: {} }),
    ).toMatchObject({ ok: false, code: "empty" });
    expect(
      await startCheckout(
        { config, store, buyer: alice },
        {
          parts: {
            cpu: "cpu-amd-ryzen-5-5600",
            motherboard: "motherboard-msi-b650m-gaming-plus-wifi",
          },
        },
      ),
    ).toEqual({
      ok: false,
      code: "incompatible",
      error: "Fix 1 compatibility error to check out.",
    });
    expect(store.rows).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("explains the spam cap", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 5; i++) await newOrder(store);
    const r = await startCheckout(
      { config, store, buyer: alice },
      { parts: budget.parts },
    );
    expect(r).toMatchObject({ ok: false, code: "limit" });
    expect(calls).toHaveLength(5);
  });

  it("tries a new order number once on a clash", async () => {
    const store = new MemoryStore();
    const first = await newOrder(store);
    const numbers = [first.order_no, "CS-20261119-NEWONE"];
    replies.push(snapOk);
    const r = await startCheckout(
      { config, store, buyer: alice, orderNo: () => numbers.shift()! },
      { parts: budget.parts },
    );
    expect(r).toMatchObject({ ok: true, orderNo: "CS-20261119-NEWONE" });
  });

  it("marks the order failed when Snap refuses it, or Midtrans can't be reached", async () => {
    const store = new MemoryStore();
    replies.push({
      status: 400,
      body: {
        error_messages: [
          "transaction_details.gross_amount is not equal to the sum of item_details",
        ],
      },
    });
    expect(
      await startCheckout(
        { config, store, buyer: alice },
        { parts: budget.parts },
      ),
    ).toMatchObject({ ok: false, code: "midtrans" });
    expect(store.rows[0].status).toBe("failed");

    replies.push(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    expect(
      await startCheckout(
        { config, store, buyer: alice },
        { parts: budget.parts },
      ),
    ).toMatchObject({ ok: false, code: "midtrans" });
    expect(store.rows[1].status).toBe("failed");
    // Neither error message contains the key.
    for (const call of vi.mocked(console.error).mock.calls)
      expect(JSON.stringify(call)).not.toContain(config.serverKey);
  });
});

// --- refreshOrder -------------------------------------------------------------

describe("refreshOrder", () => {
  it("records a settlement as paid, with the payment details", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(
      statusReply(order, "settlement", {
        payment_type: "qris",
        transaction_id: "tx-9",
      }),
    );
    const r = await refreshOrder({ config, store }, order.id);
    expect(r).toMatchObject({
      ok: true,
      changed: true,
      order: {
        status: "paid",
        payment_type: "qris",
        midtrans_transaction_id: "tx-9",
      },
    });
    expect(calls.at(-1)!.url).toBe(
      `https://api.sandbox.midtrans.com/v2/${order.order_no}/status`,
    );
    expect(calls.at(-1)!.init.method).toBe("GET");
  });

  it("treats a 404 from the status API (no payment method chosen yet) as still pending", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push({
      status: 404,
      body: {
        status_code: "404",
        status_message: "Transaction doesn't exist.",
      },
    });
    expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
      ok: true,
      changed: false,
      order: { status: "pending" },
    });
    // Midtrans also answers HTTP 200 with status_code "404" in the body.
    replies.push({
      status: 200,
      body: {
        status_code: "404",
        status_message: "Transaction doesn't exist.",
      },
    });
    expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
      ok: true,
      order: { status: "pending" },
    });
  });

  it("ignores Midtrans's answer when the amount or the order id doesn't match", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(
      statusReply(order, "settlement", { gross_amount: "10000.00" }),
    );
    expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
      ok: false,
      code: "failed",
    });
    replies.push(
      statusReply(order, "settlement", { order_id: "CS-SOMEONE-ELSE" }),
    );
    expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
      ok: false,
    });
    expect(store.rows[0].status).toBe("pending");
  });

  it("maps expire, cancel and deny, and never un-pays a paid order", async () => {
    const store = new MemoryStore();
    const cases: [string, OrderStatus][] = [
      ["expire", "expired"],
      ["cancel", "cancelled"],
      ["deny", "failed"],
    ];
    for (const [midtrans, ours] of cases) {
      const order = await newOrder(store);
      replies.push(statusReply(order, midtrans));
      expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
        ok: true,
        order: { status: ours },
      });
    }
    const paid = await newOrder(store);
    replies.push(statusReply(paid, "settlement"));
    await refreshOrder({ config, store }, paid.id);
    // A paid order isn't sent to Midtrans again.
    const before = calls.length;
    expect(await refreshOrder({ config, store }, paid.id)).toMatchObject({
      ok: true,
      changed: false,
      order: { status: "paid" },
    });
    expect(calls.length).toBe(before);
  });

  it("only the owner or an admin can refresh; anything else is not found", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    expect(
      await refreshOrder({ config, store: store.as(bob) }, order.id),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(await refreshOrder({ config, store }, "not-a-uuid")).toMatchObject({
      ok: false,
      code: "not-found",
    });
    expect(
      await refreshOrder({ config, store }, crypto.randomUUID()),
    ).toMatchObject({ ok: false, code: "not-found" });
    replies.push(statusReply(order, "pending"));
    expect(
      await refreshOrder(
        { config, store: store.as({ id: "admin", role: "admin" }) },
        order.id,
      ),
    ).toMatchObject({ ok: true });
  });

  it("reports Midtrans being down without changing the order", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push({ status: 500, body: {} });
    expect(await refreshOrder({ config, store }, order.id)).toMatchObject({
      ok: false,
      code: "midtrans",
    });
    expect(store.rows[0].status).toBe("pending");
  });
});

// --- resumePayment ------------------------------------------------------------

describe("resumePayment", () => {
  it("returns the stored token to the owner of a pending order only", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    expect(await resumePayment({ store, buyer: alice }, order.id)).toEqual({
      ok: true,
      token: "snap-token-1",
    });
    expect(
      await resumePayment({ store: store.as(bob), buyer: bob }, order.id),
    ).toMatchObject({ ok: false, code: "not-found" });
    // An admin can read it but not pay for someone else.
    const admin = {
      id: "c0000000-0000-4000-8000-000000000003",
      displayName: "Carol",
      role: "admin" as const,
    };
    expect(
      await resumePayment({ store: store.as(admin), buyer: admin }, order.id),
    ).toMatchObject({ ok: false, code: "not-found" });
    await store.setPayment(order.order_no, { status: "expired" });
    expect(
      await resumePayment({ store, buyer: alice }, order.id),
    ).toMatchObject({ ok: false, code: "failed" });
  });
});

// --- handleNotification ---------------------------------------------------------

describe("handleNotification", () => {
  const sign = (b: {
    order_id: string;
    status_code: string;
    gross_amount: string;
  }) =>
    createHash("sha512")
      .update(b.order_id + b.status_code + b.gross_amount + config.signatureKey)
      .digest("hex");
  const notification = (
    order: OrderRow,
    transaction_status: string,
    extra: Record<string, string> = {},
  ) => {
    const b = {
      order_id: order.order_no,
      status_code: transaction_status === "pending" ? "201" : "200",
      gross_amount: `${order.total_idr}.00`,
      transaction_status,
      payment_type: "qris",
      transaction_id: "tx-n",
      ...extra,
    };
    return { ...b, signature_key: sign(b) };
  };

  it("refuses a notification signed with the server key (Midtrans's old scheme)", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    const n = { ...notification(order, "settlement") };
    n.signature_key = createHash("sha512")
      .update(n.order_id + n.status_code + n.gross_amount + config.serverKey)
      .digest("hex");
    expect(await handleNotification({ config, store }, n)).toMatchObject({
      status: 403,
      note: "bad signature",
    });
    expect(store.rows[0].status).toBe("pending");
  });

  it("refuses every notification without MIDTRANS_SIGNATURE_KEY, warning once", async () => {
    resetSignatureKeyWarning();
    const store = new MemoryStore();
    const order = await newOrder(store);
    const noKey = { ...config, signatureKey: null };
    for (let i = 0; i < 2; i++)
      expect(
        await handleNotification(
          { config: noKey, store },
          notification(order, "settlement"),
        ),
      ).toMatchObject({ status: 403, note: "no signature key" });
    expect(store.rows[0].status).toBe("pending");
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["[midtrans] MIDTRANS_SIGNATURE_KEY not set"],
    ]);
  });

  it("refuses a bad signature with 403 and changes nothing (and logs no secrets)", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    const n = {
      ...notification(order, "settlement"),
      signature_key: "0".repeat(128),
    };
    expect(await handleNotification({ config, store }, n)).toMatchObject({
      status: 403,
    });
    // Signed with a different key.
    const forged = { ...notification(order, "settlement") };
    forged.signature_key = createHash("sha512")
      .update(
        forged.order_id + forged.status_code + forged.gross_amount + "wrong",
      )
      .digest("hex");
    expect(await handleNotification({ config, store }, forged)).toMatchObject({
      status: 403,
    });
    // The amount changed after signing.
    expect(
      await handleNotification(
        { config, store },
        { ...notification(order, "settlement"), gross_amount: "1.00" },
      ),
    ).toMatchObject({ status: 403 });
    expect(store.rows[0].status).toBe("pending");
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain(config.serverKey);
    expect(logged).not.toContain(config.signatureKey);
    expect(logged).not.toContain(n.signature_key);
    expect(await handleNotification({ config, store }, "nope")).toMatchObject({
      status: 400,
    });
    expect(await handleNotification({ config, store }, [])).toMatchObject({
      status: 400,
    });
  });

  it("confirms with the status API and applies that, not the notification", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    // The notification says settlement, the status API still says pending.
    replies.push(statusReply(order, "pending"));
    expect(
      await handleNotification(
        { config, store },
        notification(order, "settlement"),
      ),
    ).toMatchObject({ status: 200 });
    expect(store.rows[0].status).toBe("pending");
    replies.push(statusReply(order, "settlement"));
    expect(
      await handleNotification(
        { config, store },
        notification(order, "settlement"),
      ),
    ).toMatchObject({ status: 200, note: "paid" });
    expect(store.rows[0].status).toBe("paid");
  });

  it("handles duplicates and out-of-order notifications", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(statusReply(order, "settlement"));
    await handleNotification(
      { config, store },
      notification(order, "settlement"),
    );
    const paidAt = store.rows[0].paid_at;
    // The same notification again, then a late "pending" and an "expire": no change, no Midtrans call.
    const before = calls.length;
    for (const s of ["settlement", "pending", "expire"])
      expect(
        await handleNotification({ config, store }, notification(order, s)),
      ).toMatchObject({ status: 200, note: "already paid" });
    expect(calls.length).toBe(before);
    expect(store.rows[0]).toMatchObject({ status: "paid", paid_at: paidAt });
  });

  it("answers 200 for an unknown order, a wrong amount, a 404 and a Midtrans error", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    const unknown = notification(
      { ...order, order_no: "CS-NOT-OURS" },
      "settlement",
    );
    expect(await handleNotification({ config, store }, unknown)).toEqual({
      status: 200,
      note: "unknown order",
    });
    // Signed correctly, but not this order's amount.
    expect(
      await handleNotification(
        { config, store },
        notification(order, "settlement", { gross_amount: "10000.00" }),
      ),
    ).toEqual({ status: 200, note: "amount mismatch" });
    replies.push({ status: 404, body: { status_code: "404" } });
    expect(
      await handleNotification(
        { config, store },
        notification(order, "pending"),
      ),
    ).toEqual({ status: 200, note: "no transaction yet" });
    replies.push(new Error("network down"));
    expect(
      await handleNotification(
        { config, store },
        notification(order, "settlement"),
      ),
    ).toEqual({ status: 200, note: "not applied" });
    // The status API's amount is checked too.
    replies.push(statusReply(order, "settlement", { gross_amount: "1.00" }));
    expect(
      await handleNotification(
        { config, store },
        notification(order, "settlement"),
      ),
    ).toEqual({ status: 200, note: "amount mismatch" });
    expect(store.rows[0].status).toBe("pending");
  });

  it("waits at most a few seconds for the status API (Midtrans wants an answer in 5 s)", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(statusReply(order, "settlement"));
    await handleNotification(
      { config, store },
      notification(order, "settlement"),
    );
    const signal = calls.at(-1)!.init.signal as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

// --- cancelOrder (Phase 21) -----------------------------------------------------

describe("cancelOrder", () => {
  const cancelReply = (order: OrderRow): Reply => ({
    status: 200,
    body: {
      status_code: "200",
      status_message: "Success, transaction is canceled",
      order_id: order.order_no,
      transaction_status: "cancel",
    },
  });

  it("cancels at Midtrans first, then marks the order cancelled", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(cancelReply(order));
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({ ok: true, order: { status: "cancelled" } });
    expect(calls.at(-1)!.url).toBe(
      `https://api.sandbox.midtrans.com/v2/${order.order_no}/cancel`,
    );
    expect(calls.at(-1)!.init.method).toBe("POST");
    expect(
      (calls.at(-1)!.init.headers as Record<string, string>).Authorization,
    ).toBe(`Basic ${Buffer.from(`${config.serverKey}:`).toString("base64")}`);
  });

  it("cancels locally when Midtrans has no transaction (404: no method chosen)", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push({
      status: 404,
      body: {
        status_code: "404",
        status_message: "Transaction doesn't exist.",
      },
    });
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({ ok: true, order: { status: "cancelled" } });
    // Midtrans's code in the body on an HTTP 200 means the same.
    const other = await newOrder(store);
    replies.push({ status: 200, body: { status_code: "404" } });
    expect(
      await cancelOrder({ config, store, buyer: alice }, other.id),
    ).toMatchObject({ ok: true, order: { status: "cancelled" } });
  });

  it("when Midtrans refuses (412), records Midtrans's status and says why", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(
      {
        status: 412,
        body: {
          status_code: "412",
          status_message:
            "Merchant cannot modify the status of the transaction",
        },
      },
      statusReply(order, "settlement"),
    );
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({
      ok: false,
      code: "failed",
      error: expect.stringMatching(/already received this payment/),
    });
    expect(store.rows.find((r) => r.id === order.id)!.status).toBe("paid");

    const expired = await newOrder(store);
    replies.push(
      { status: 200, body: { status_code: "412" } },
      statusReply(expired, "expire"),
    );
    expect(
      await cancelOrder({ config, store, buyer: alice }, expired.id),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/is expired, so it wasn't cancelled/),
    });
  });

  it("only the buyer cancels: not an admin, not someone else", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    const admin = { id: "admin", displayName: "Admin", role: "admin" as const };
    expect(
      await cancelOrder(
        { config, store: store.as(admin), buyer: admin },
        order.id,
      ),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(
      await cancelOrder({ config, store: store.as(bob), buyer: bob }, order.id),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(
      await cancelOrder({ config, store, buyer: alice }, "not-a-uuid"),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(calls.filter((c) => c.url.endsWith("/cancel"))).toHaveLength(0);
    expect(store.rows[0].status).toBe("pending");
  });

  it("refuses an order that isn't pending, without asking Midtrans", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    await store.setPayment(order.order_no, { status: "paid" });
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({
      ok: false,
      code: "failed",
      error: "This order is already paid.",
    });
    expect(calls.filter((c) => c.url.endsWith("/cancel"))).toHaveLength(0);
  });

  it("leaves the order alone when Midtrans can't be reached", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(new TypeError("fetch failed"));
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({ ok: false, code: "midtrans" });
    replies.push({ status: 500, body: { status_message: "oops" } });
    expect(
      await cancelOrder({ config, store, buyer: alice }, order.id),
    ).toMatchObject({ ok: false, code: "midtrans" });
    expect(store.rows[0].status).toBe("pending");
  });

  it("a cancel sticks: a late expire or deny doesn't undo it, but paid does", async () => {
    const store = new MemoryStore();
    const order = await newOrder(store);
    replies.push(cancelReply(order));
    await cancelOrder({ config, store, buyer: alice }, order.id);
    for (const late of ["expire", "deny"]) {
      replies.push(statusReply(order, late));
      await refreshOrder({ config, store }, order.id);
      expect(store.rows[0].status).toBe("cancelled");
    }
    replies.push(statusReply(order, "settlement"));
    await refreshOrder({ config, store }, order.id);
    expect(store.rows[0].status).toBe("paid");
  });
});

// --- Stale pending orders (Phase 21) ------------------------------------------

describe("stale pending orders", () => {
  const NOW = new Date("2026-12-03T10:00:00.000Z");
  const minutesAgo = (m: number) =>
    new Date(NOW.getTime() - m * 60_000).toISOString();
  /** A pending order created `m` minutes before NOW (a copy, as a page reads it). */
  async function aged(store: MemoryStore, m: number, buyer = alice) {
    const order = await newOrder(store, buyer);
    order.created_at = minutesAgo(m);
    return { ...order };
  }
  const notFound: Reply = {
    status: 404,
    body: { status_code: "404", status_message: "Transaction doesn't exist." },
  };

  it("is stale after the 60-minute payment window plus 10 minutes' grace", () => {
    expect(STALE_AFTER_MINUTES).toBe(70);
    expect(
      isStale({ status: "pending", created_at: minutesAgo(69) }, NOW),
    ).toBe(false);
    expect(
      isStale({ status: "pending", created_at: minutesAgo(70) }, NOW),
    ).toBe(true);
    expect(
      isStale({ status: "pending", created_at: minutesAgo(60 * 24 * 14) }, NOW),
    ).toBe(true);
    for (const s of ["paid", "failed", "expired", "cancelled"] as const)
      expect(isStale({ status: s, created_at: minutesAgo(500) }, NOW)).toBe(
        false,
      );
    expect(staleCutoff(NOW)).toBe("2026-12-03T08:50:00.000Z");
  });

  it("marks an order with no Midtrans transaction expired (404)", async () => {
    const store = new MemoryStore();
    const order = await aged(store, 71);
    replies.push(notFound);
    const r = await sweepStaleOrders({ config, store, now: NOW }, [order]);
    expect(r).toMatchObject({ checked: 1, changed: 1, timedOut: false });
    expect(r.updated[0]).toMatchObject({ id: order.id, status: "expired" });
    expect(calls[calls.length - 1].url).toMatch(/\/status$/);
  });

  it("uses Midtrans's status when there is one: expire, or a late payment", async () => {
    const store = new MemoryStore();
    const a = await aged(store, 100);
    const b = await aged(store, 90);
    replies.push(statusReply(a, "expire"), statusReply(b, "settlement"));
    const r = await sweepStaleOrders({ config, store, now: NOW }, [a, b]);
    expect(r.changed).toBe(2);
    expect(store.rows.find((o) => o.id === a.id)!.status).toBe("expired");
    expect(store.rows.find((o) => o.id === b.id)!.status).toBe("paid");
  });

  it("leaves an order alone while Midtrans still says pending, or before it's stale", async () => {
    const store = new MemoryStore();
    const a = await aged(store, 80);
    const fresh = await aged(store, 30);
    replies.push(statusReply(a, "pending"));
    const r = await sweepStaleOrders({ config, store, now: NOW }, [a, fresh]);
    expect(r).toMatchObject({ checked: 1, changed: 0 });
    expect(store.rows.every((o) => o.status === "pending")).toBe(true);
    // Only the stale one was asked about.
    expect(calls.filter((c) => c.url.endsWith("/status"))).toHaveLength(1);
  });

  it("resolves at most 5 per load, oldest first", async () => {
    expect(SWEEP_LIMIT).toBe(5);
    const store = new MemoryStore();
    const orders: OrderRow[] = [];
    // Created in a scattered order; ages 71..77 minutes. Several buyers, as
    // an admin's sweep sees them (one buyer can't have 7 pending orders).
    for (const [i, m] of [73, 77, 71, 75, 72, 76, 74].entries())
      orders.push(
        await aged(store, m, { ...alice, id: `${alice.id.slice(0, -1)}${i}` }),
      );
    for (let i = 0; i < 5; i++) replies.push(notFound);
    const r = await sweepStaleOrders({ config, store, now: NOW }, orders);
    expect(r).toMatchObject({ checked: 5, changed: 5 });
    const asked = calls
      .filter((c) => c.url.endsWith("/status"))
      .map((c) => decodeURIComponent(c.url.split("/").at(-2)!));
    const oldest = [...orders]
      .sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at))
      .slice(0, 5)
      .map((o) => o.order_no);
    expect(asked).toEqual(oldest);
    // The two youngest are left for the next load.
    expect(store.rows.filter((o) => o.status === "pending")).toHaveLength(2);
  });

  it("logs and skips an order Midtrans can't answer for, without throwing", async () => {
    const store = new MemoryStore();
    const a = await aged(store, 80);
    const b = await aged(store, 75);
    replies.push(new TypeError("fetch failed"), notFound);
    const r = await sweepStaleOrders({ config, store, now: NOW }, [a, b]);
    expect(r.changed).toBe(1);
    expect(store.rows.find((o) => o.id === a.id)!.status).toBe("pending");
    expect(store.rows.find((o) => o.id === b.id)!.status).toBe("expired");
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      `[checkout] couldn't resolve stale order ${a.order_no}`,
      expect.any(String),
    );
  });

  it("never waits longer than its timeout", async () => {
    const store = new MemoryStore();
    const a = await aged(store, 80);
    vi.useFakeTimers();
    try {
      // Midtrans never answers (until the request's own timeout aborts it).
      vi.mocked(fetch).mockImplementationOnce(
        (_url, init) =>
          new Promise((_, reject) =>
            (init as RequestInit).signal!.addEventListener("abort", () =>
              reject(
                Object.assign(new Error("aborted"), { name: "TimeoutError" }),
              ),
            ),
          ),
      );
      const done = vi.fn();
      const p = sweepStaleOrders({ config, store, now: NOW, timeoutMs: 2500 }, [
        a,
      ]).then(done);
      await vi.advanceTimersByTimeAsync(2499);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(done).toHaveBeenCalledWith(
        expect.objectContaining({ timedOut: true, changed: 0 }),
      );
    } finally {
      vi.useRealTimers();
    }
    expect(store.rows[0].status).toBe("pending");
  });

  it("does nothing (and asks nobody) without stale orders", async () => {
    const store = new MemoryStore();
    const fresh = await aged(store, 5);
    const before = calls.length;
    expect(
      await sweepStaleOrders({ config, store, now: NOW }, [fresh]),
    ).toEqual({ checked: 0, changed: 0, updated: [], timedOut: false });
    expect(calls.length).toBe(before);
  });
});
