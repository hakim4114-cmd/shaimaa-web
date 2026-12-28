-- Order form on the Shopify product page (1.26.0): saved once, limited, then sent to Shopify. Rolled back.
\set ON_ERROR_STOP 1
\set QUIET 1
begin;

create schema tests;
grant usage on schema tests to anon, authenticated, service_role;
create function tests.expect_error(p_sql text, p_expected text) returns void language plpgsql as $$
begin
  begin execute p_sql;
  exception when others then
    if sqlerrm not like '%' || p_expected || '%' then
      raise exception 'Expected error "%" but got "%" for: %', p_expected, sqlerrm, p_sql;
    end if;
    return;
  end;
  raise exception 'Expected error "%" but statement succeeded: %', p_expected, p_sql;
end; $$;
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
create function tests.order_payload(p_id text, p_sku text, p_phone text) returns jsonb language sql as $$
  select jsonb_build_object(
    'external_id', p_id, 'number', '#' || p_id, 'currency', 'MAD', 'paid', false,
    'customer', jsonb_build_object('full_name', 'Salma B', 'phone', p_phone, 'city', 'kenitra', 'address', 'Hay Saknia'),
    'items', jsonb_build_array(jsonb_build_object('sku', p_sku, 'title', 'Wallet', 'quantity', 2, 'unit_price_cents', 12000)),
    'shipping_cents', 3000, 'discount_cents', 4000, 'note', 'Call after 6pm');
$$;
grant execute on all functions in schema tests to anon, authenticated, service_role;

\set owner    '21000000-0000-0000-0000-0000000000a1'
\set operator '21000000-0000-0000-0000-0000000000a2'
\set viewer   '21000000-0000-0000-0000-0000000000a3'
\set stranger '21000000-0000-0000-0000-0000000000a4'
insert into auth.users (id) values (:'owner'), (:'operator'), (:'viewer'), (:'stranger');

set local role authenticated;
select tests.login(:'owner');
select id as org from public.create_organization('Store Test', 'form-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.organization_members (organization_id, user_id, role) values (:'org', :'operator', 'operator'), (:'org', :'viewer', 'viewer');
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, price_cents, cost_cents)
  values (:'org', :'product', 'WAL-BLK', 14900, 5000) returning id as v1 \gset
select public.adjust_inventory(:'v1', :'loc', 'receipt', 10, 'stock');

select id as shop from public.create_store_connection(:'org', 'Matine', 'shopify', null, 'shpss_0123456789abcdef') \gset
select id as site from public.create_store_connection(:'org', 'Site', 'custom', null, 'custom_0123456789abcdef') \gset

-- Keys -------------------------------------------------------------------------
select tests.expect_error(format($$select public.set_shopify_app(%L, 'evil.example.com', 'client_0123456789ab', 'secret_0123456789ab')$$, :'shop'), 'INVALID_INPUT');
select tests.expect_error(format($$select public.set_shopify_app(%L, 'x.myshopify.com', 'client_0123456789ab', 'secret_0123456789ab')$$, :'site'), 'INVALID_INPUT');
select tests.expect_error(format($$select public.set_shopify_app(%L, 'x.myshopify.com', 'client_0123456789ab', 'short')$$, :'shop'), 'SECRET_TOO_SHORT');
select public.set_shopify_app(:'shop', ' Matine-1.myshopify.com ', 'client_0123456789ab', 'secret_0123456789ab');
select tests.eq((select shop_domain from public.stores where id = :'shop'), 'matine-1.myshopify.com', 'the store address is kept, cleaned');
select tests.expect_error('select * from public.shopify_apps', 'permission denied');
update public.stores set shop_domain = 'other.myshopify.com' where id = :'shop';
reset role;
select tests.eq((select shop_domain from public.shopify_apps where store_id = :'shop'), 'matine-1.myshopify.com', 'editing the store row does not move the keys to another shop');
set local role authenticated;
select tests.login(:'owner');
select tests.expect_error(format($$select public.place_storefront_order(%L, '{}')$$, :'shop'), 'permission denied');
select tests.expect_error(format($$select public.claim_shopify_push(%L)$$, :'shop'), 'permission denied');
select tests.login(:'operator');
select tests.expect_error(format($$select public.set_shopify_app(%L, 'x.myshopify.com', 'client_0123456789ab', 'secret_0123456789ab')$$, :'shop'), 'FORBIDDEN');

-- Orders -----------------------------------------------------------------------
reset role;
insert into public.customer_blocklist (organization_id, phone, reason) values (:'org', '+212699999999', 'refused twice');
set local role service_role;
select tests.expect_error(format($$select public.place_storefront_order(%L, tests.order_payload('1001', 'WAL-BLK', '+212611223344'))$$, :'shop'), 'EXTERNAL_ID_REQUIRED');
select r ->> 'id' as e1, r ->> 'status' as s1 from (select public.place_storefront_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa1', 'WAL-BLK', '+212611223344')) r) x \gset
select tests.eq(:'s1'::text, 'imported'::text, 'a form order becomes an order');
select r ->> 'id' as e1b from (select public.place_storefront_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa1', 'WAL-BLK', '+212611223344')) r) x \gset
select tests.eq(:'e1b'::text, :'e1'::text, 'a double tap returns the same order');
select tests.eq((select count(*) from public.orders where store_id = :'shop'), 1::bigint, 'and creates no second one');
select public.ingest_store_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa1', 'WAL-BLK', '+212611223344'));
select tests.eq((select count(*) from public.orders where store_id = :'shop'), 1::bigint, 'the Shopify webhook of the same order is a duplicate');

-- Without a price from Shopify, the Merchant OS price is used.
select public.place_storefront_order(:'shop', jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa2', 'WAL-BLK', '+212611223355') || '{"shipping_cents":0,"discount_cents":0}', '{items,0}', '{"sku":"WAL-BLK","title":"Wallet","quantity":2}'));
select tests.eq((select total_cents from public.orders where external_id = 'form:aaaaaaaaaaaaaaaa2'), 29800::bigint, 'missing price falls back to the catalogue');

-- An unknown SKU is never lost: it waits in the inbox and still goes to Shopify.
select r ->> 'id' as e3, r ->> 'status' as s3 from (select public.place_storefront_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa3', 'NOPE', '+212611223366')) r) x \gset
select tests.eq(:'s3'::text, 'needs_attention'::text, 'unknown SKU waits for the merchant');
select tests.eq((select count(*) from public.shopify_order_pushes where external_order_id = :'e3'), 1::bigint, 'and is queued for Shopify');
select r ->> 'id' as e4 from (select public.place_storefront_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa4', 'WAL-BLK', '+212699999999')) r) x \gset
select tests.eq((select count(*) from public.shopify_order_pushes where external_order_id = :'e4'), 0::bigint, 'a blocked customer is not sent to Shopify');

-- Limits -----------------------------------------------------------------------
select public.place_storefront_order(:'shop', tests.order_payload('form:bbbbbbbbbbbbbbbb' || n, 'WAL-BLK', '+212611223344')) from generate_series(1, 2) n;
select tests.expect_error(format($$select public.place_storefront_order(%L, tests.order_payload('form:bbbbbbbbbbbbbbbb9', 'WAL-BLK', '+212611223344'))$$, :'shop'), 'TOO_MANY_ORDERS');
select public.place_storefront_order(:'shop', tests.order_payload('form:aaaaaaaaaaaaaaaa1', 'WAL-BLK', '+212611223344'));
select public.place_storefront_order(:'shop', tests.order_payload('form:cccccccccccccccc' || n, 'WAL-BLK', '+2126222233' || n) || '{"client":"same"}') from generate_series(10, 29) n;
select tests.expect_error(format($$select public.place_storefront_order(%L, tests.order_payload('form:cccccccccccccccc99', 'WAL-BLK', '+212622223399') || '{"client":"same"}')$$, :'shop'), 'TOO_MANY_ORDERS');

-- Sending to Shopify -------------------------------------------------------------
select tests.eq((public.claim_shopify_push(:'e1') ->> 'attempts')::int, 1, 'the first caller takes the order');
select tests.eq(public.claim_shopify_push(:'e1') is null, true, 'a second caller does not');
select tests.eq(public.claim_shopify_push(:'e1', true) is null, true, 'not even by force while it is being sent');
select public.finish_shopify_push(:'e1', null, null, 'timeout');
select tests.eq((select status || ' ' || last_error from public.shopify_order_pushes where external_order_id = :'e1'), 'pending timeout', 'a failure stays pending with its cause');
update public.shopify_order_pushes set next_attempt_at = now() where external_order_id = :'e1';
select tests.eq((public.claim_shopify_push(:'e1') ->> 'attempts')::int, 2, 'and is taken again when due');
select public.finish_shopify_push(:'e1', 'gid://shopify/Order/1', '#1001', null);
select tests.eq((select status || ' ' || shopify_number from public.shopify_order_pushes where external_order_id = :'e1'), 'sent #1001', 'a success is recorded');
select tests.eq(public.claim_shopify_push(:'e1', true) is null, true, 'a sent order is never sent again');

-- An order cancelled here is cancelled in Shopify, once (1.28.0) -------------------
reset role;
select o.id as o1 from public.orders o join public.external_orders e on e.order_id = o.id where e.id = :'e1' \gset
select r ->> 'id' as x1 from (select public.place_storefront_order(:'shop', tests.order_payload('form:dddddddddddddddd1', 'WAL-BLK', '+212633333331')) r) x \gset
select r ->> 'id' as x2 from (select public.place_storefront_order(:'shop', tests.order_payload('form:dddddddddddddddd2', 'WAL-BLK', '+212633333332')) r) x \gset
set local role authenticated;
select tests.login(:'owner');
select tests.expect_error(format($$select public.claim_shopify_cancel(%L)$$, :'shop'), 'permission denied');
select tests.expect_error(format($$select public.finish_shopify_cancel(%L, '')$$, :'e1'), 'permission denied');
reset role;
set local role service_role;
select tests.eq(public.claim_shopify_cancel(:'shop') is null, true, 'nothing to cancel while the order is open');
reset role;
set local role authenticated;
select tests.login(:'owner');
select waiting as w0 from public.shopify_orders_waiting(:'org') where store_id = :'shop' \gset
select public.transition_order(:'o1', 'cancelled', 'customer_cancelled');
select tests.eq((select waiting from public.shopify_orders_waiting(:'org') where store_id = :'shop'), :w0 + 1, 'Settings counts the cancellation as waiting');
reset role;
set local role service_role;
select c::text as c1 from (select public.claim_shopify_cancel(:'shop') c) x \gset
select tests.eq((:'c1'::jsonb ->> 'shopify_order_id') || ' ' || (:'c1'::jsonb ->> 'external_order_id'), 'gid://shopify/Order/1 ' || :'e1', 'the cancelled order is taken');
select tests.eq(public.claim_shopify_cancel(:'shop') is null, true, 'a second caller does not get it');
select tests.eq(public.claim_shopify_cancel(:'shop', null, true) is null, true, 'not even by force while it is being cancelled');
select public.finish_shopify_cancel(:'e1', 'timeout');
select tests.eq((select cancel_status || ' ' || cancel_error from public.shopify_order_pushes where external_order_id = :'e1'), 'none timeout', 'a failure stays to do, with its cause');
reset role;
update public.shopify_order_pushes set cancel_next_at = now() where external_order_id = :'e1';
set local role service_role;
select tests.eq(public.claim_shopify_cancel(:'shop', null, false, array[:'e1']::uuid[]) is null, true, 'an order already tried in this run is skipped');
select tests.eq(public.claim_shopify_cancel(:'shop', :'e1') is not null, true, 'and is taken again when due');
select public.finish_shopify_cancel(:'e1', '');
reset role;
update public.shopify_order_pushes set cancel_next_at = now() - interval '1 day', updated_at = now() - interval '1 day' where external_order_id = :'e1';
set local role service_role;
select tests.eq(public.claim_shopify_cancel(:'shop', :'e1', true) is null, true, 'once done it is never cancelled again');

-- Cancelled before Shopify received it: it is not sent at all.
reset role;
update public.orders set status = 'cancelled' where external_id in ('form:dddddddddddddddd1', 'form:dddddddddddddddd2');
update public.shopify_order_pushes set attempts = 1, updated_at = now() where external_order_id = :'x2';
set local role service_role;
select tests.eq(public.claim_shopify_push(:'x1', true) is null, true, 'a cancelled order is not sent');
select tests.eq(public.claim_shopify_cancel(:'shop', :'x1') is null, true, 'and there is nothing to cancel');
select tests.eq((select status || ' ' || cancel_status from public.shopify_order_pushes where external_order_id = :'x1'), 'skipped done', 'it is closed');

-- Cancelled while it is on its way: wait for Shopify's answer, then cancel.
select tests.eq(public.claim_shopify_cancel(:'shop', :'x2') is null, true, 'an order on its way is left alone');
select public.finish_shopify_push(:'x2', 'gid://shopify/Order/2', '#1002', null);
select tests.eq(public.claim_shopify_cancel(:'shop', :'x2') ->> 'shopify_order_id', 'gid://shopify/Order/2', 'and cancelled as soon as Shopify has it');
select public.report_system_event(:'org', 'shopify_cancel', 'Cancelled here but not in Shopify');

-- Reading ------------------------------------------------------------------------
reset role;
set local role authenticated;
select tests.login(:'stranger');
select tests.eq((select count(*) from public.shopify_order_pushes), 0::bigint, 'another business sees nothing');
select tests.login(:'operator');
select tests.eq((select count(*) > 0 from public.shopify_order_pushes), true, 'an operator sees the state');
rollback;
