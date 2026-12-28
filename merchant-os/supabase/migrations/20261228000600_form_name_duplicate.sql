-- Merchant OS — store orders: the name typed on the order, and probable duplicates (1.28.2)
--
-- Replaces one function, app.import_store_order (last version: 20261119000200_order_core.sql).
-- No table, column or existing row changes. To go back, run
-- supabase/rollback/20261228000600_form_name_duplicate.down.sql.

create or replace function app.import_store_order(p_store public.stores, p_order jsonb) returns public.external_orders
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := p_store.organization_id;
  v_external_id text := btrim(coalesce(p_order ->> 'external_id', ''));
  v_customer jsonb := coalesce(p_order -> 'customer', '{}'::jsonb);
  v_phone text := btrim(coalesce(v_customer ->> 'phone', ''));
  v_row public.external_orders;
  v_reason text;
  v_detail text := '';
  v_missing text;
  v_item jsonb;
  v_variant record;
  v_qty integer;
  v_price bigint;
  v_city_id integer;
  v_city_name text;
  v_location uuid;
  v_customer_id uuid;
  v_order public.orders;
  v_subtotal bigint := 0;
  v_discount bigint := greatest(coalesce((p_order ->> 'discount_cents')::bigint, 0), 0);
  v_shipping bigint := greatest(coalesce((p_order ->> 'shipping_cents')::bigint, 0), 0);
  v_total bigint;
  v_twin text;
begin
  if v_external_id = '' then
    raise exception 'EXTERNAL_ID_REQUIRED' using errcode = 'P0001';
  end if;

  select * into v_row from public.external_orders where store_id = p_store.id and external_id = v_external_id for update;
  if found and v_row.status in ('imported', 'ignored') then
    return v_row; -- duplicate delivery or dismissed: nothing to do
  end if;

  -- Checks, cheapest first. The first problem found is reported.
  if not p_store.is_active then
    v_reason := 'store_inactive';
  elsif upper(coalesce(p_order ->> 'currency', 'MAD')) <> 'MAD' then
    v_reason := 'currency'; v_detail := upper(p_order ->> 'currency');
  elsif jsonb_typeof(p_order -> 'items') is distinct from 'array' or jsonb_array_length(p_order -> 'items') = 0 then
    v_reason := 'no_items';
  elsif jsonb_array_length(p_order -> 'items') > 50 then
    v_reason := 'invalid_order'; v_detail := 'too many items';
  elsif v_phone !~ '^\+212[5-7][0-9]{8}$' then
    v_reason := 'invalid_phone'; v_detail := left(v_phone, 40);
  elsif exists (select 1 from public.customer_blocklist b where b.organization_id = v_org and b.phone = v_phone) then
    v_reason := 'customer_blocked';
  else
    select string_agg(coalesce(nullif(btrim(i ->> 'sku'), ''), '(' || coalesce(i ->> 'title', '?') || ')'), ', ') into v_missing
    from jsonb_array_elements(p_order -> 'items') i
    where not exists (
      select 1 from public.product_variants v join public.products p on p.id = v.product_id
      where v.organization_id = v_org and lower(v.sku) = lower(btrim(coalesce(i ->> 'sku', '')))
        and v.status = 'active' and p.status = 'active');
    if v_missing is not null then
      v_reason := 'unknown_sku'; v_detail := left(v_missing, 500);
    end if;
  end if;

  if v_reason is null then
    v_location := (select l.id from public.inventory_locations l where l.organization_id = v_org and l.is_default);
    if v_location is null then
      v_reason := 'no_location';
    end if;
  end if;

  if v_reason is null then
    v_city_id := app.match_city(v_org, v_customer ->> 'city');
    v_city_name := coalesce((select c.name_fr from public.cities c where c.id = v_city_id), left(btrim(coalesce(v_customer ->> 'city', '')), 80));

    v_customer_id := app.upsert_order_customer(v_org, v_customer ->> 'full_name', v_phone, v_city_name, v_customer ->> 'address', false);

    insert into public.orders (organization_id, store_id, external_id, order_number, customer_id, location_id, source, city, city_id, notes, internal_notes)
    values (
      v_org, p_store.id, v_external_id,
      app.next_order_number(v_org),
      v_customer_id, v_location, 'website', v_city_name, v_city_id,
      left(coalesce(p_order ->> 'note', ''), 1000),
      left(p_store.name || ' ' || coalesce(nullif(p_order ->> 'number', ''), v_external_id), 500)
    ) returning * into v_order;

    insert into public.order_contacts (order_id, organization_id, full_name, phone, address)
    -- The parcel carries the name typed on this order; the customer card keeps the name it already had.
    select v_order.id, v_org,
           case when char_length(btrim(coalesce(v_customer ->> 'full_name', ''))) >= 2 then left(btrim(v_customer ->> 'full_name'), 120) else c.full_name end,
           c.phone, c.address
    from public.customers c where c.id = v_customer_id;

    -- Lines keep the price the customer saw in the store.
    for v_item in select * from jsonb_array_elements(p_order -> 'items') loop
      v_qty := greatest(coalesce((v_item ->> 'quantity')::integer, 1), 1);
      select v.id, v.sku, v.title, v.price_cents, v.cost_cents, p.name as product_name into v_variant
      from public.product_variants v join public.products p on p.id = v.product_id
      where v.organization_id = v_org and lower(v.sku) = lower(btrim(v_item ->> 'sku'));
      v_price := coalesce((v_item ->> 'unit_price_cents')::bigint, v_variant.price_cents);
      if v_price < 0 then v_price := v_variant.price_cents; end if;
      insert into public.order_items (organization_id, order_id, variant_id, product_name, variant_title, sku, quantity, unit_price_cents, unit_cost_cents)
      values (v_org, v_order.id, v_variant.id, v_variant.product_name, v_variant.title, v_variant.sku, v_qty, v_price, v_variant.cost_cents);
      v_subtotal := v_subtotal + v_qty * v_price;
    end loop;

    v_discount := least(v_discount, v_subtotal);
    v_total := v_subtotal - v_discount + v_shipping;
    update public.orders
    set subtotal_cents = v_subtotal, discount_cents = v_discount, shipping_fee_cents = v_shipping, total_cents = v_total,
        cod_amount_cents = case when coalesce((p_order ->> 'paid')::boolean, false) then 0 else v_total end
    where id = v_order.id
    returning * into v_order;

    -- Same phone and same item in another open order of the last 24 hours: both are kept, and the
    -- internal note says so, so the person who calls asks before two parcels leave.
    select string_agg(o.order_number, ', ' order by o.created_at) into v_twin
    from public.orders o join public.customers c on c.id = o.customer_id
    where o.organization_id = v_org and o.id <> v_order.id and c.id = v_customer_id
      and o.status in ('new', 'confirmation_pending', 'confirmed') and o.created_at > now() - interval '24 hours'
      and exists (select 1 from public.order_items a join public.order_items b on b.variant_id = a.variant_id
                  where a.order_id = o.id and b.order_id = v_order.id);
    if v_twin is not null then
      update public.orders set internal_notes = left(internal_notes || E'\n' || 'احتمال تكرار: ' || v_twin || ' (نفس الهاتف ونفس المنتج)', 4000)
      where id = v_order.id returning * into v_order;
    end if;

    perform app.add_order_event(v_order, 'created', null, 'new', 'store: ' || p_store.name);
    update public.stores set last_order_at = now() where id = p_store.id;
  end if;

  insert into public.external_orders as e (organization_id, store_id, external_id, external_number, status, reason, reason_detail, payload, order_id)
  values (v_org, p_store.id, v_external_id, left(coalesce(p_order ->> 'number', ''), 60),
          case when v_reason is null then 'imported' else 'needs_attention' end, v_reason, v_detail, p_order, v_order.id)
  on conflict (store_id, external_id) do update
    set status = excluded.status, reason = excluded.reason, reason_detail = excluded.reason_detail,
        payload = excluded.payload, order_id = excluded.order_id, attempts = e.attempts + 1, updated_at = now()
  returning * into v_row;
  return v_row;
end;
$$;
