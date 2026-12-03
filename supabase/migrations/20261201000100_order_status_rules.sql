-- Phase 21: a buyer's cancel sticks.
--
-- Until now any status other than paid could replace any other status except
-- pending, so a late "expire" or "deny" notification from Midtrans could turn
-- an order the buyer had just cancelled into expired or failed. From now on:
--
-- * paid is final (unchanged);
-- * pending never replaces another status (unchanged);
-- * cancelled only moves to paid: if Midtrans later says the payment went
--   through after all, that wins, because money moved; nothing else replaces
--   a cancel;
-- * failed and expired still move to paid, cancelled or each other (a denied
--   card can be retried, and an order our sweep marked expired can still turn
--   out paid);
-- * paid_at is set once (unchanged).
--
-- Only set_order_payment changes: same name, arguments, grants and behaviour
-- otherwise. No new columns, functions or grants.
--
-- Rerunnable. Run after 20261125000100_order_verification.sql.

create or replace function public.set_order_payment(
  p_secret text,
  p_order_no text,
  p_status text,
  p_payment_type text,
  p_transaction_id text,
  p_snap_token text
)
returns setof public.orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  cur public.orders;
  next_status text;
  accept boolean;
begin
  perform public.check_order_secret(p_secret);

  if p_status is not null
     and p_status not in ('pending', 'paid', 'failed', 'expired', 'cancelled') then
    raise exception 'Unknown status %', p_status using errcode = '22023';
  end if;

  select * into cur from public.orders where order_no = p_order_no for update;
  if not found then
    return;
  end if;

  accept := p_status is null
    or p_status = cur.status
    or (cur.status <> 'paid' and p_status <> 'pending'
        and (cur.status <> 'cancelled' or p_status = 'paid'));
  next_status := case when accept and p_status is not null then p_status else cur.status end;

  if next_status is distinct from cur.status
     or (accept and p_payment_type is not null
         and p_payment_type is distinct from cur.payment_type)
     or (accept and p_transaction_id is not null
         and p_transaction_id is distinct from cur.midtrans_transaction_id)
     or (p_snap_token is not null and p_snap_token is distinct from cur.snap_token) then
    update public.orders set
      status = next_status,
      payment_type = case when accept then coalesce(p_payment_type, payment_type) else payment_type end,
      midtrans_transaction_id = case when accept
        then coalesce(p_transaction_id, midtrans_transaction_id) else midtrans_transaction_id end,
      snap_token = coalesce(p_snap_token, snap_token),
      paid_at = case when next_status = 'paid' then coalesce(paid_at, now()) else paid_at end
    where id = cur.id
    returning * into cur;
  end if;

  return next cur;
end;
$$;

revoke all on function public.set_order_payment(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.set_order_payment(text, text, text, text, text, text)
  to anon, authenticated;
