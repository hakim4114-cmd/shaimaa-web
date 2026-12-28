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

-- Reading ------------------------------------------------------------------------
reset role;
set local role authenticated;
select tests.login(:'stranger');
select tests.eq((select count(*) from public.shopify_order_pushes), 0::bigint, 'another business sees nothing');
select tests.login(:'operator');
select tests.eq((select count(*) > 0 from public.shopify_order_pushes), true, 'an operator sees the state');
rollback;
