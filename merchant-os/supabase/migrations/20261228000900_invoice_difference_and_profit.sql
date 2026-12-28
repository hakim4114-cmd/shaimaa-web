-- Merchant OS — invoices with a different amount, and a profit without missing costs (1.28.5)
-- 1. One amount that differs no longer refuses the whole carrier invoice: once accepted, the difference
--    is recorded on its order and taken from the profit.
-- 2. The profit takes off damaged pieces and what the carrier charged beyond the parcel costs.
-- New columns and functions only: no saved row changes.
-- To go back: supabase/rollback/20261228000900_invoice_difference_and_profit.down.sql

-- What the order was to bring minus what the carrier collected.
alter table public.cod_remittance_items add column difference_cents bigint not null default 0;
-- A parcel paid less than its fee is still a parcel to record.
alter table public.cod_remittance_items drop constraint cod_remittance_items_check;
alter table public.cod_remittance_items add constraint cod_remittance_items_fee_check check (fee_cents >= 0);

-- The invoice that charged this parcel, so that its cost is counted once.
alter table public.shipments add column carrier_invoice_id uuid;
alter table public.shipments add foreign key (carrier_invoice_id, organization_id) references public.cod_remittances (id, organization_id) deferrable;
create index shipments_carrier_invoice_idx on public.shipments (carrier_invoice_id) where carrier_invoice_id is not null;

-- Same function as 0.7.0, plus p_accept_differences (the owner saw them) and p_other_parcels
-- (tracking numbers of the invoice's refused and cancelled parcels).
drop function public.record_carrier_invoice(uuid, uuid, text, date, jsonb, bigint, text);
create function public.record_carrier_invoice(
  p_organization_id uuid,
  p_provider_id uuid,
  p_reference text,
  p_received_on date,
  p_items jsonb,
  p_invoice_amount_cents bigint,
  p_note text default '',
  p_accept_differences boolean default false,
  p_other_parcels text[] default '{}'
) returns public.cod_remittances
language plpgsql security definer set search_path = '' as $$
declare
  v_remittance public.cod_remittances;
  v_item jsonb;
  v_order public.orders;
  v_collected bigint;
  v_fee bigint;
  v_difference bigint;
  v_gross bigint := 0;
  v_fees bigint := 0;
begin
  perform app.require_role(p_organization_id, array['owner', 'admin', 'finance']::public.member_role[]);
  if coalesce(btrim(p_reference), '') = '' then
    raise exception 'REFERENCE_REQUIRED' using errcode = 'P0001';
  end if;
  if p_received_on is null or p_received_on > (now() at time zone 'Africa/Casablanca')::date then
    raise exception 'INVALID_DATE' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'REMITTANCE_ITEMS_REQUIRED' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.shipping_providers p where p.id = p_provider_id and p.organization_id = p_organization_id) then
    raise exception 'PROVIDER_NOT_FOUND' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.cod_remittances r where r.organization_id = p_organization_id and r.provider_id = p_provider_id and r.reference = btrim(p_reference)) then
    raise exception 'INVOICE_ALREADY_RECORDED' using errcode = 'P0001';
  end if;

  insert into public.cod_remittances (organization_id, provider_id, reference, received_on, gross_collected_cents, fees_cents, other_charges_cents, net_received_cents, note, created_by)
  values (p_organization_id, p_provider_id, btrim(p_reference), p_received_on, 0, 0, 0, 0, coalesce(p_note, ''), auth.uid())
  returning * into v_remittance;

  for v_item in select * from jsonb_array_elements(p_items) loop
    select o.* into v_order
    from public.shipments s
    join public.orders o on o.id = s.order_id
    where s.organization_id = p_organization_id and s.provider_id = p_provider_id
      and s.tracking_number = btrim(v_item ->> 'tracking_number') and s.status <> 'cancelled'
    for update of o;
    if not found then
      raise exception 'PARCEL_NOT_FOUND' using errcode = 'P0002', detail = v_item ->> 'tracking_number';
    end if;
    if v_order.payment_status <> 'awaiting_remittance' then
      raise exception 'ORDER_NOT_AWAITING_REMITTANCE' using errcode = 'P0001', detail = v_order.order_number;
    end if;
    v_collected := (v_item ->> 'collected_cents')::bigint;
    v_fee := coalesce((v_item ->> 'fee_cents')::bigint, 0);
    v_difference := v_order.cod_amount_cents - v_collected;
    if v_difference is null or (v_difference <> 0 and not coalesce(p_accept_differences, false)) then
      raise exception 'COD_AMOUNT_MISMATCH' using errcode = 'P0001', detail = v_order.order_number;
    end if;
    if v_fee < 0 then
      raise exception 'INVALID_FEE' using errcode = 'P0001', detail = v_order.order_number;
    end if;

    insert into public.cod_remittance_items (organization_id, remittance_id, order_id, collected_cents, fee_cents, difference_cents)
    values (p_organization_id, v_remittance.id, v_order.id, v_collected, v_fee, v_difference);
    update public.orders set payment_status = 'settled' where id = v_order.id returning * into v_order;
    perform app.add_order_event(v_order, 'payment', null, null, 'COD settled: ' || v_remittance.reference
      || case when v_difference <> 0 then format(' (order %s MAD, collected %s MAD, difference %s MAD)', to_char(v_order.cod_amount_cents / 100.0, 'FM999999990.00'), to_char(v_collected / 100.0, 'FM999999990.00'), to_char(v_difference / 100.0, 'FM999999990.00')) else '' end);
    v_gross := v_gross + v_collected;
    v_fees := v_fees + v_fee;
  end loop;

  if p_invoice_amount_cents is null then
    raise exception 'INVOICE_AMOUNT_REQUIRED' using errcode = 'P0001';
  end if;

  update public.cod_remittances
  set gross_collected_cents = v_gross, fees_cents = v_fees,
      other_charges_cents = v_gross - v_fees - p_invoice_amount_cents,
      net_received_cents = p_invoice_amount_cents
  where id = v_remittance.id
  returning * into v_remittance;

  -- The parcels this invoice charges: their cost is already in the report. The first invoice keeps a parcel.
  update public.shipments s set carrier_invoice_id = v_remittance.id
  where s.organization_id = p_organization_id and s.provider_id = p_provider_id and s.status <> 'cancelled' and s.carrier_invoice_id is null
    and (s.tracking_number = any (coalesce(p_other_parcels, '{}'))
      or s.tracking_number in (select btrim(i ->> 'tracking_number') from jsonb_array_elements(p_items) i));
  return v_remittance;
end;
$$;
revoke execute on function public.record_carrier_invoice(uuid, uuid, text, date, jsonb, bigint, text, boolean, text[]) from public, anon;
grant execute on function public.record_carrier_invoice(uuid, uuid, text, date, jsonb, bigint, text, boolean, text[]) to authenticated;

create or replace function public.report_summary(p_organization_id uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  tz constant text := 'Africa/Casablanca';
  v jsonb;
  v_created integer; v_cancelled integer; v_confirmed integer; v_booked bigint;
  v_shipped integer; v_delivered integer; v_refused integer; v_returned integer;
  v_revenue bigint; v_refunds bigint; v_cogs bigint; v_cost_missing integer; v_restocked_cost bigint;
  v_ship_cost bigint; v_return_fees bigint; v_opex bigint; v_ads bigint; v_cash bigint; v_receivable bigint; v_cash_out bigint;
  v_damaged bigint; v_damaged_missing integer; v_hand_damaged bigint; v_hand_missing integer; v_difference bigint; v_carrier_extra bigint;
begin
  perform app.require_role(p_organization_id, array['owner', 'admin', 'finance']::public.member_role[]);
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then
    raise exception 'INVALID_RANGE' using errcode = 'P0001';
  end if;

  -- Demand (orders created in the range)
  select count(*), count(*) filter (where o.status = 'cancelled'),
         count(*) filter (where o.confirmed_at is not null),
         coalesce(sum(o.total_cents) filter (where o.status <> 'cancelled'), 0)
  into v_created, v_cancelled, v_confirmed, v_booked
  from public.orders o
  where o.organization_id = p_organization_id and (o.created_at at time zone tz)::date between p_from and p_to;

  -- Outcomes by event date
  select count(*) filter (where (o.shipped_at at time zone tz)::date between p_from and p_to),
         count(*) filter (where (o.delivered_at at time zone tz)::date between p_from and p_to),
         coalesce(sum(o.subtotal_cents - o.discount_cents + o.shipping_fee_cents) filter (where (o.delivered_at at time zone tz)::date between p_from and p_to), 0)
  into v_shipped, v_delivered, v_revenue
  from public.orders o where o.organization_id = p_organization_id;

  select count(*) filter (where r.kind = 'refusal'), count(*) filter (where r.kind = 'return')
  into v_refused, v_returned
  from public.returns r where r.organization_id = p_organization_id and (r.created_at at time zone tz)::date between p_from and p_to;

  select coalesce(sum(r.refund_amount_cents), 0) into v_refunds
  from public.returns r where r.organization_id = p_organization_id and (r.refunded_at at time zone tz)::date between p_from and p_to;

  select coalesce(sum(i.quantity * i.unit_cost_cents) filter (where i.unit_cost_cents is not null), 0),
         count(*) filter (where i.unit_cost_cents is null)
  into v_cogs, v_cost_missing
  from public.order_items i join public.orders o on o.id = i.order_id
  where o.organization_id = p_organization_id and (o.delivered_at at time zone tz)::date between p_from and p_to;

  -- Units of delivered orders that came back resellable are back in stock.
  select coalesce(sum(ri.quantity * oi.unit_cost_cents), 0) into v_restocked_cost
  from public.return_items ri
  join public.order_items oi on oi.id = ri.order_item_id
  join public.orders o on o.id = oi.order_id
  where ri.organization_id = p_organization_id and ri.condition = 'resellable' and oi.unit_cost_cents is not null
    and o.delivered_at is not null and (ri.decided_at at time zone tz)::date between p_from and p_to;

  -- Pieces lost: refused parcels that came back damaged or without them, and pieces marked damaged in
  -- stock. Those of a delivered order are already in the cost of goods sold.
  select coalesce(sum(ri.quantity * oi.unit_cost_cents), 0), count(*) filter (where oi.unit_cost_cents is null)
  into v_damaged, v_damaged_missing
  from public.return_items ri
  join public.order_items oi on oi.id = ri.order_item_id
  join public.orders o on o.id = oi.order_id
  where ri.organization_id = p_organization_id and ri.condition in ('damaged', 'missing')
    and o.delivered_at is null and (ri.decided_at at time zone tz)::date between p_from and p_to;
  select coalesce(sum(m.delta_damaged * v.cost_cents), 0), count(*) filter (where v.cost_cents is null)
  into v_hand_damaged, v_hand_missing
  from public.inventory_movements m
  join public.product_variants v on v.id = m.variant_id
  where m.organization_id = p_organization_id and m.movement_type = 'mark_damaged' and m.reference_type = 'manual'
    and (m.created_at at time zone tz)::date between p_from and p_to;
  v_damaged := v_damaged + v_hand_damaged;
  v_cost_missing := v_cost_missing + v_damaged_missing + v_hand_missing;

  select coalesce(sum(s.shipping_cost_cents), 0) into v_ship_cost
  from public.shipments s
  where s.organization_id = p_organization_id and s.status in ('delivered', 'returned_to_sender')
    and (coalesce(s.shipped_at, s.created_at) at time zone tz)::date between p_from and p_to;
  select coalesce(sum(r.return_shipping_fee_cents), 0) into v_return_fees
  from public.returns r where r.organization_id = p_organization_id and (r.received_at at time zone tz)::date between p_from and p_to;

  -- What the carrier's invoices charge beyond the parcel costs counted above (pickups, dearer parcels, less credits).
  select coalesce(sum(r.fees_cents + r.other_charges_cents), 0) into v_carrier_extra
  from public.cod_remittances r where r.organization_id = p_organization_id and r.received_on between p_from and p_to;
  select v_carrier_extra - coalesce(sum(s.shipping_cost_cents), 0) into v_carrier_extra
  from public.shipments s
  left join public.cod_remittance_items i on i.order_id = s.order_id
  join public.cod_remittances r on r.id = coalesce(s.carrier_invoice_id, i.remittance_id)
  where s.organization_id = p_organization_id and s.status in ('delivered', 'returned_to_sender') and r.received_on between p_from and p_to;
  -- Money of delivered orders that the carrier did not pay.
  select coalesce(sum(i.difference_cents), 0) into v_difference
  from public.cod_remittance_items i join public.cod_remittances r on r.id = i.remittance_id
  where i.organization_id = p_organization_id and r.received_on between p_from and p_to;

  select coalesce(sum(e.amount_cents) filter (where e.category not in ('inventory_purchase', 'production', 'debt_repayment')), 0),
         coalesce(sum(e.amount_cents) filter (where e.category = 'advertising'), 0),
         coalesce(sum(e.amount_cents), 0)
  into v_opex, v_ads, v_cash_out
  from public.expenses e where e.organization_id = p_organization_id and e.incurred_on between p_from and p_to;

  select coalesce(sum(r.net_received_cents), 0) into v_cash
  from public.cod_remittances r where r.organization_id = p_organization_id and r.received_on between p_from and p_to;
  select coalesce(sum(o.cod_amount_cents), 0) into v_receivable
  from public.orders o where o.organization_id = p_organization_id and o.payment_status = 'awaiting_remittance';

  v := jsonb_build_object(
    'orders_created', v_created,
    'orders_cancelled', v_cancelled,
    'orders_confirmed', v_confirmed,
    'booked_value_cents', v_booked,
    'orders_shipped', v_shipped,
    'orders_delivered', v_delivered,
    'orders_refused', v_refused,
    'orders_returned', v_returned,
    'delivered_revenue_cents', v_revenue,
    'refunds_cents', v_refunds,
    'net_revenue_cents', v_revenue - v_refunds,
    'cogs_cents', v_cogs - v_restocked_cost,
    'cost_missing_lines', v_cost_missing,
    'damaged_cents', v_damaged,
    'cod_difference_cents', v_difference,
    'carrier_extra_cents', v_carrier_extra,
    'shipping_cost_cents', v_ship_cost + v_return_fees + v_carrier_extra,
    'operating_expenses_cents', v_opex,
    'advertising_cents', v_ads,
    'net_profit_cents', (v_revenue - v_refunds) - (v_cogs - v_restocked_cost) - (v_ship_cost + v_return_fees + v_carrier_extra) - v_damaged - v_difference - v_opex,
    'cash_collected_cents', v_cash,
    'cod_receivable_cents', v_receivable,
    'cash_out_cents', v_cash_out + v_refunds,
    'confirmation_rate', case when v_created > 0 then round(v_confirmed::numeric / v_created, 4) end,
    'return_rate', case when v_shipped > 0 then round((v_refused + v_returned)::numeric / v_shipped, 4) end,
    'cost_per_delivered_cents', case when v_delivered > 0 then round(v_ads::numeric / v_delivered) end
  );
  return v;
end;
$$;
