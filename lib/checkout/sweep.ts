import "server-only";
import { io } from "next/cache";
import type { Supabase } from "@/lib/supabase/server";
import type { OrderRow } from "@/types/supabase";
import { checkoutConfig } from "./config";
import { readStalePending } from "./read";
import {
  staleCutoff,
  sweepStaleOrders,
  SWEEP_LIMIT,
  SWEEP_TIMEOUT_MS,
  type SweepResult,
} from "./service";
import { sessionOrderStore } from "./store";

/**
 * The order pages' lazy sweep (Phase 21). Vercel Hobby's cron is too coarse,
 * so pending orders that outlived their payment window are resolved when
 * /orders, /orders/[id], /admin/orders, /admin/orders/[id] or /admin load.
 *
 * - Never during a prerender: `await io()` first (it suspends a prerender and
 *   waits for the dynamic stage of a real request), and the clock is read only
 *   after it.
 * - Never longer than SWEEP_TIMEOUT_MS (2.5 s), never more than SWEEP_LIMIT
 *   orders, and never throws: the page renders whatever happens.
 */

const NOTHING: SweepResult = {
  checked: 0,
  changed: 0,
  updated: [],
  timedOut: false,
};

/** The visitor's own stale orders, or everyone's (`owner` undefined: admins). */
export async function sweepForPage(
  supabase: Supabase,
  owner?: string,
): Promise<SweepResult> {
  const config = checkoutConfig();
  if (!config) return NOTHING;
  await io();
  const now = new Date();
  try {
    const candidates = await readStalePending(
      supabase,
      staleCutoff(now),
      SWEEP_LIMIT,
      owner,
    );
    // The query counts toward the same 2.5 s.
    const left = SWEEP_TIMEOUT_MS - (Date.now() - now.getTime());
    if (!candidates.length || left <= 0) return NOTHING;
    return await sweepStaleOrders(
      {
        config,
        store: sessionOrderStore(supabase, config.writeSecret),
        now,
        timeoutMs: left,
      },
      candidates,
    );
  } catch (e) {
    console.warn(
      "[checkout] sweep skipped",
      e instanceof Error ? e.message : String(e),
    );
    return NOTHING;
  }
}

/** One order (a detail page): resolved if stale; returns it as it now is. */
export async function sweepOne(
  supabase: Supabase,
  order: OrderRow,
): Promise<OrderRow> {
  const config = checkoutConfig();
  if (!config || order.status !== "pending") return order;
  await io();
  const store = sessionOrderStore(supabase, config.writeSecret);
  try {
    const r = await sweepStaleOrders({ config, store, now: new Date() }, [
      order,
    ]);
    return r.updated[0] ?? order;
  } catch (e) {
    console.warn(
      "[checkout] sweep skipped",
      e instanceof Error ? e.message : String(e),
    );
    return order;
  }
}
