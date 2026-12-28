-- Merchant OS — parcels cancelled by the carrier after pickup, orders cancelled in Shopify (1.28.4)
-- Functions only: no table and no saved row changes.
-- To go back: supabase/rollback/20261228000800_parcel_and_shopify_cancel.down.sql

-- Same function as 1.11.2, plus: a parcel cancelled after it left us is on its way back, with
-- its carrier cost, so it closes the order as refused and its pieces are waited for in Returns.
create or replace function app.apply_shipment_status(
  p_shipment_id uuid,
  p_status public.shipment_status,
  p_note text,
  p_source public.data_source
) returns public.shipments
language plpgsql security definer set search_path = '' as $$
declare
  v_shipment public.shipments;
  v_order_status public.order_status;
  v_status public.shipment_status := p_status;
  v_note text := nullif(btrim(p_note), '');
begin
  select * into v_shipment from public.shipments where id = p_shipment_id for update;
  if not found then
    raise exception 'SHIPMENT_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_shipment.status in ('delivered', 'returned_to_sender', 'cancelled') then
    raise exception 'SHIPMENT_CLOSED' using errcode = 'P0001';
  end if;
  if p_status = 'pending' then
    raise exception 'INVALID_TRANSITION' using errcode = 'P0001';
  end if;

  select status into v_order_status from public.orders where id = v_shipment.order_id;
  if p_status = 'cancelled' and v_order_status = 'shipped' then
    v_status := 'returned_to_sender';
    v_note := coalesce(v_note, 'Carrier: cancelled after pickup');
  end if;

  update public.shipments
  set status = v_status,
      delivery_attempts = delivery_attempts + case when v_status in ('failed_attempt', 'delivered') then 1 else 0 end,
      shipped_at = coalesce(shipped_at, case when v_status in ('picked_up', 'in_transit', 'out_for_delivery') then now() end),
      delivered_at = case when v_status = 'delivered' then now() else delivered_at end,
      returned_at = case when v_status = 'returned_to_sender' then now() else returned_at end,
      carrier_updated_at = now()
  where id = p_shipment_id
  returning * into v_shipment;

  insert into public.shipment_events (organization_id, shipment_id, status, note, data_source, actor_id)
  values (v_shipment.organization_id, v_shipment.id, v_status, v_note, p_source, auth.uid());

  -- A parcel cancelled before pickup: the order goes back to preparing, so it can be shipped again.
  if v_status = 'cancelled' and v_order_status = 'ready_to_ship' then
    perform app.apply_order_transition(v_shipment.order_id, 'preparing', coalesce(v_note, 'Parcel cancelled before pickup'));
    return v_shipment;
  end if;
  if v_order_status = 'ready_to_ship' and v_status in ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed_attempt', 'returned_to_sender') then
    perform app.apply_order_transition(v_shipment.order_id, 'shipped', 'Carrier: picked up');
    v_order_status := 'shipped';
  end if;

  if v_order_status = 'shipped' and v_status = 'delivered' then
    perform app.apply_order_transition(v_shipment.order_id, 'delivered', 'Carrier: delivered');
  elsif v_order_status = 'shipped' and v_status = 'returned_to_sender' then
    perform app.apply_order_transition(v_shipment.order_id, 'refused', coalesce(v_note, 'Carrier: returned to sender'));
  end if;

  return v_shipment;
end;
$$;

-- Orders sent to Shopify and still open here: the ones to ask Shopify about.
create function public.shopify_open_orders(p_store_id uuid) returns table (external_order_id uuid, shopify_order_id text)
language sql stable security definer set search_path = '' as $$
  select p.external_order_id, p.shopify_order_id
  from public.shopify_order_pushes p
  join public.external_orders e on e.id = p.external_order_id
  join public.orders o on o.id = e.order_id
  where p.store_id = p_store_id and p.status = 'sent' and p.cancel_status = 'none' and p.shopify_order_id is not null
    and o.status in ('new', 'confirmation_pending', 'confirmed', 'preparing', 'ready_to_ship', 'shipped')
  order by o.created_at desc limit 200;
$$;

-- Shopify shows this order cancelled. Without a parcel it is cancelled here too, which frees its
-- pieces; with one, a person must stop the parcel first, so the owner is told once.
create function public.cancelled_in_shopify(p_store_id uuid, p_external_order_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_push public.shopify_order_pushes;
  v_order public.orders;
begin
  select * into v_push from public.shopify_order_pushes
  where external_order_id = p_external_order_id and store_id = p_store_id and status = 'sent' and cancel_status = 'none';
  if not found then
    return 'ignored';
  end if;
  select o.* into v_order from public.orders o join public.external_orders e on e.order_id = o.id
  where e.id = p_external_order_id for update of o;
  if not found or v_order.status not in ('new', 'confirmation_pending', 'confirmed', 'preparing', 'ready_to_ship', 'shipped') then
    return 'ignored';
  end if;

  if v_order.status in ('ready_to_ship', 'shipped')
     or exists (select 1 from public.shipments s where s.order_id = v_order.id and s.status <> 'cancelled') then
    if not exists (select 1 from public.system_events e where e.order_id = v_order.id and e.details ->> 'explain' = 'cancelled_in_shopify') then
      perform app.record_system_event(v_order.organization_id, 'shopify_cancel',
        format('Cancelled in Shopify %s but its parcel exists here', coalesce(v_push.shopify_number, '')), '{"explain": "cancelled_in_shopify"}', v_order.id);
    end if;
    return 'has_parcel';
  end if;

  perform app.apply_order_transition(v_order.id, 'cancelled', 'Cancelled in Shopify');
  -- Already cancelled there: nothing to send back.
  update public.shopify_order_pushes set cancel_status = 'done', updated_at = now() where external_order_id = p_external_order_id;
  return 'cancelled';
end;
$$;

revoke execute on function public.shopify_open_orders(uuid), public.cancelled_in_shopify(uuid, uuid) from public, anon, authenticated;
grant execute on function public.shopify_open_orders(uuid), public.cancelled_in_shopify(uuid, uuid) to service_role;
