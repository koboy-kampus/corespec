"use client";

import { useState, useTransition } from "react";
import { XCircle } from "lucide-react";
import { FormMessage } from "@/components/account/field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { cancelOrder } from "@/lib/checkout/actions";

/**
 * "Cancel order" on the buyer's own pending order (Phase 21). Asks first:
 * Midtrans cancels the payment too, and a cancelled order can't be paid. If
 * Midtrans refuses (it was paid or expired meanwhile), the dialog closes and
 * the page shows the order's real status with a toast saying why.
 */
export function CancelOrderButton({
  orderId,
  orderNo,
  disabled,
}: {
  orderId: string;
  orderNo: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function confirm() {
    setError(null);
    startTransition(async () => {
      const r = await cancelOrder(orderId);
      if (r.ok) {
        setOpen(false);
        toast(`Cancelled ${orderNo}`);
      } else if (r.code === "failed") {
        // The order has another status by now; the page refreshes to show it.
        setOpen(false);
        toast(r.error);
      } else {
        setError(r.error);
      }
    });
  }

  return (
    <>
      <Button
        variant="ghost"
        icon={<XCircle />}
        disabled={disabled}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Cancel order
      </Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Cancel order <span className="spec">{orderNo}</span>?
            </DialogTitle>
            <DialogDescription>
              The payment is cancelled at Midtrans too, so this order can&apos;t
              be paid any more. You can start a new checkout from the builder.
            </DialogDescription>
          </DialogHeader>
          {error ? <FormMessage tone="error">{error}</FormMessage> : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Keep order
              </Button>
            </DialogClose>
            <Button
              type="button"
              icon={<XCircle />}
              onClick={confirm}
              disabled={pending}
            >
              {pending ? "Cancelling…" : "Cancel order"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
