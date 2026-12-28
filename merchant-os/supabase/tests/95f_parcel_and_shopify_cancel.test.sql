-- A parcel the carrier cancels after pickup, and an order cancelled in Shopify. Rolled back.
\set ON_ERROR_STOP 1
\set QUIET 1
begin;

create schema tests;
grant usage on schema tests to authenticated, service_role;
create function tests.eq(p_actual anyelement, p_expected anyelement, p_label text) returns void language plpgsql as $$
begin
  if p_actual is distinct from p_expected then
    raise exception 'FAIL %: expected %, got %', p_label, p_expected, p_actual;
  end if;
  raise notice 'ok - %', p_label;
end; $$;
create function tests.login(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

\set owner '23000000-0000-0000-0000-0000000000a1'
insert into auth.users (id) values (:'owner');
set local role authenticated;
select tests.login(:'owner');
select id as org from public.create_organization('Parcel Test', 'parcel-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, title, price_cents, cost_cents)
  values (:'org', :'product', 'WAL-BLK', 'Black', 20000, 9000) returning id as v \gset
select public.adjust_inventory(:'v', :'loc', 'receipt', 20, 'stock');
insert into public.shipping_providers (organization_id, name, kind, adapter_key) values (:'org', 'Sendit', 'api', 'sendit') returning id as sendit \gset
select id as shop from public.create_store_connection(:'org', 'Matine', 'shopify', null, 'shpss_0123456789abcdef') \gset
reset role;

-- An order from the product page, already in Shopify; p_until: how far it went here.
create function tests.shop_order(p_shop uuid, p_n integer, p_until text) returns uuid language plpgsql as $$
declare v_external uuid; v_order uuid; v_ref text := 'form:dddddddddddddddd' || p_n;
begin
  perform public.place_storefront_order(p_shop, jsonb_build_object(
    'external_id', v_ref, 'number', '', 'currency', 'MAD', 'paid', false,
    'customer', jsonb_build_object('full_name', 'Client ' || p_n, 'phone', '+21261100010' || p_n, 'city', 'kenitra', 'address', 'Hay ' || p_n),
    'items', jsonb_build_array(jsonb_build_object('sku', 'WAL-BLK', 'title', 'Wallet', 'quantity', 1, 'unit_price_cents', 20000)),
    'shipping_cents', 0, 'discount_cents', 0, 'note', ''));
  select id, order_id into v_external, v_order from public.external_orders where external_id = v_ref;
  insert into public.shopify_order_pushes (external_order_id, organization_id, store_id)
    select v_external, s.organization_id, s.id from public.stores s where s.id = p_shop on conflict do nothing;
  update public.shopify_order_pushes set status = 'sent', shopify_order_id = 'gid://shopify/Order/' || p_n, shopify_number = '#' || p_n where external_order_id = v_external;
  if p_until in ('confirmed', 'preparing') then perform app.apply_order_transition(v_order, 'confirmed', null); end if;
  if p_until = 'preparing' then perform app.apply_order_transition(v_order, 'preparing', null); end if;
  return v_external;
end; $$;
create function tests.order_of(p_external uuid) returns uuid language sql as $$ select order_id from public.external_orders where id = p_external; $$;
create function tests.state(p_external uuid) returns text language sql as $$
  select o.status || '/' || o.stock_state from public.orders o where o.id = tests.order_of(p_external);
$$;

-- 7. Cancelled by the carrier after pickup ------------------------------------
select tests.shop_order(:'shop', 1, 'confirmed') as e1 \gset
select tests.order_of(:'e1') as o1 \gset
set local role authenticated;
select tests.login(:'owner');
select id as s1 from public.register_carrier_shipment(:'o1', :'sendit', 'DHB001', 1900) \gset
reset role;
set local role service_role;
select public.apply_carrier_event(:'sendit', 'DHB001', 'PICKEDUP', 'picked_up', '{"lastActionAt": "1"}');
select public.apply_carrier_event(:'sendit', 'DHB001', 'CANCELED', 'cancelled', '{"lastActionAt": "2"}');
reset role;
select tests.eq((select status::text from public.orders where id = :'o1'), 'refused', '7: a parcel cancelled after pickup closes the order');
select tests.eq((select count(*)::int from public.returns where order_id = :'o1' and status = 'awaiting_receipt'), 1, '7: and its piece is waited for in Returns');
select tests.eq((select on_hand from public.inventory_levels where variant_id = :'v'), 19, '7: the piece is not back in stock before it is received');
select tests.eq((select status::text from public.shipments where id = :'s1'), 'returned_to_sender', '7: the parcel counts as coming back, with its carrier cost');
select tests.eq((select carrier_status from public.shipments where id = :'s1'), 'CANCELED', '7: what the carrier said is kept');
set local role authenticated;
select tests.login(:'owner');
select id as r1 from public.returns where order_id = :'o1' \gset
select public.receive_return(:'r1');
select public.inspect_return_item((select id from public.return_items where return_id = :'r1'), 'resellable');
reset role;
select tests.eq((select on_hand from public.inventory_levels where variant_id = :'v'), 20, '7: received and in good state, it is for sale again');

-- 8. A status recorded by hand counts as news of the parcel --------------------
select tests.shop_order(:'shop', 2, 'confirmed') as e2 \gset
set local role authenticated;
select tests.login(:'owner');
select id as s2 from public.register_carrier_shipment(tests.order_of(:'e2'), :'sendit', 'DHB002', 1900) \gset
reset role;
update public.shipments set carrier_updated_at = now() - interval '9 days' where id = :'s2';
set local role authenticated;
select public.update_shipment_status(:'s2', 'picked_up');
reset role;
select tests.eq((select carrier_updated_at > now() - interval '1 minute' from public.shipments where id = :'s2'), true, '8: a status recorded by hand restarts the count of days');

-- 20. Cancelled in Shopify ------------------------------------------------------
select tests.shop_order(:'shop', 3, 'new') as e3 \gset
select tests.shop_order(:'shop', 4, 'preparing') as e4 \gset
select reserved as reserved_before from public.inventory_levels where variant_id = :'v' \gset
set local role service_role;
select tests.eq((select array_agg(shopify_order_id order by shopify_order_id) from public.shopify_open_orders(:'shop')), array['gid://shopify/Order/2', 'gid://shopify/Order/3', 'gid://shopify/Order/4'], '20: orders still open here are the ones to ask Shopify about');
select tests.eq(public.cancelled_in_shopify(:'shop', :'e3'), 'cancelled', '20: a new order cancelled in Shopify');
select tests.eq(public.cancelled_in_shopify(:'shop', :'e4'), 'cancelled', '20: a confirmed one without a parcel');
reset role;
select tests.eq(tests.state(:'e3'), 'cancelled/none', '20: is cancelled here');
select tests.eq(tests.state(:'e4'), 'cancelled/released', '20: and its reserved piece is free');
select tests.eq((select reserved from public.inventory_levels where variant_id = :'v'), :'reserved_before'::int - 1, '20: once');
set local role service_role;
select tests.eq(public.claim_shopify_cancel(:'shop', null, true), null::jsonb, '20: it is not sent back to Shopify as a cancellation');
select tests.eq(public.cancelled_in_shopify(:'shop', :'e4'), 'ignored', '20: a second time changes nothing');
reset role;
select tests.eq((select reserved from public.inventory_levels where variant_id = :'v'), :'reserved_before'::int - 1, '20: and frees nothing more');

-- With a parcel: never cancelled alone, the owner is told, once.
set local role service_role;
select tests.eq(public.cancelled_in_shopify(:'shop', :'e2'), 'has_parcel', '20: an order whose parcel exists is left as it is');
select public.cancelled_in_shopify(:'shop', :'e2');
reset role;
select tests.eq(tests.state(:'e2'), 'shipped/shipped', '20: still shipped');
select tests.eq((select count(*)::int from public.system_events where order_id = tests.order_of(:'e2') and details ->> 'explain' = 'cancelled_in_shopify'), 1, '20: and is in Problems');
update public.system_events set resolved_at = now() where order_id = tests.order_of(:'e2');
set local role service_role;
select public.cancelled_in_shopify(:'shop', :'e2');
reset role;
select tests.eq((select count(*)::int from public.system_events where order_id = tests.order_of(:'e2')), 1, '20: handled once, it does not come back');

-- Another store cannot touch it, nor can a signed-in user.
set local role service_role;
select tests.eq(public.cancelled_in_shopify(gen_random_uuid(), :'e2'), 'ignored', '20: another store has no say');
reset role;
select tests.eq(has_function_privilege('authenticated', 'public.cancelled_in_shopify(uuid, uuid)', 'execute') or has_function_privilege('anon', 'public.shopify_open_orders(uuid)', 'execute'), false, '20: only the server may call these');

rollback;
