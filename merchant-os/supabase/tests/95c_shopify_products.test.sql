-- Products, prices and stock sent to Shopify (1.27.0). Rolled back.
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

\set owner    '22000000-0000-0000-0000-0000000000a1'
\set operator '22000000-0000-0000-0000-0000000000a2'
\set viewer   '22000000-0000-0000-0000-0000000000a3'
\set stranger '22000000-0000-0000-0000-0000000000a4'
insert into auth.users (id) values (:'owner'), (:'operator'), (:'viewer'), (:'stranger');

set local role authenticated;
select tests.login(:'owner');
select id as org from public.create_organization('Store Test', 'sync-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.organization_members (organization_id, user_id, role) values (:'org', :'operator', 'operator'), (:'org', :'viewer', 'viewer');
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, price_cents, cost_cents)
  values (:'org', :'product', 'WAL-BLK', 14900, 5000) returning id as v1 \gset
select public.adjust_inventory(:'v1', :'loc', 'receipt', 10, 'stock');

select id as shop from public.create_store_connection(:'org', 'Matine', 'shopify', null, 'shpss_0123456789abcdef') \gset
select id as site from public.create_store_connection(:'org', 'Site', 'custom', null, 'custom_0123456789abcdef') \gset


-- On and off ---------------------------------------------------------------------
select tests.expect_error(format($$select public.set_store_product_sync(%L, true)$$, :'shop'), 'INVALID_INPUT');
select public.set_shopify_app(:'shop', 'matine-1.myshopify.com', 'client_0123456789ab', 'secret_0123456789ab');
select tests.login(:'operator');
select tests.expect_error(format($$select public.set_store_product_sync(%L, true)$$, :'shop'), 'FORBIDDEN');
select tests.expect_error(format($$select public.claim_shopify_product(%L)$$, :'shop'), 'permission denied');
select tests.login(:'stranger');
select tests.expect_error(format($$select public.shopify_sync_status(%L)$$, :'shop'), 'FORBIDDEN');
reset role;
set local role service_role;
select tests.eq(public.claim_shopify_product(:'shop') is null, true, 'nothing is sent while it is off');
select public.place_storefront_order(:'shop', jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa0', 'WAL-BLK', '+212611223300'), '{items,0,quantity}', '20'));
select tests.eq((select count(*) from public.external_orders where external_id = 'form:aaaaaaaaaaaaaaaa0'), 1::bigint, 'and the form does not check stock');
reset role;
update public.orders set status = 'cancelled' where external_id = 'form:aaaaaaaaaaaaaaaa0';
set local role authenticated;
select tests.login(:'owner');
insert into public.products (organization_id, name, status) values (:'org', 'Draft', 'draft') returning id as draft \gset
insert into public.product_variants (organization_id, product_id, sku, price_cents) values (:'org', :'draft', 'DRAFT-1', 100);
insert into public.product_variants (organization_id, product_id, sku, price_cents, title) values (:'org', :'product', 'WAL-BRN', 14900, 'Brown') returning id as v2 \gset
select public.set_store_product_sync(:'shop', true);
select tests.eq((public.shopify_sync_status(:'shop') ->> 'waiting')::int, 1, 'only the active product waits');

-- Sending --------------------------------------------------------------------------
reset role;
set local role service_role;
select c::text as c1 from (select public.claim_shopify_product(:'shop') c) x \gset
select tests.eq(:'c1'::jsonb ->> 'name', 'Wallet', 'the product is taken');
select tests.eq(:'c1'::jsonb #>> '{variants,0,quantity}', '10', 'with the stock it can sell');
select tests.eq(public.claim_shopify_product(:'shop', true) is null, true, 'a second caller gets nothing, even by force');
select public.finish_shopify_product(:'shop', :'product', null, null, 'timeout');
select tests.eq(public.claim_shopify_product(:'shop') is null, true, 'after a failure it waits');
select tests.eq(public.claim_shopify_product(:'shop', true, array[:'product']::uuid[]) is null, true, 'a product already tried is skipped');
select tests.eq(public.claim_shopify_product(:'shop', true) is not null, true, 'the merchant can retry at once');
select public.finish_shopify_product(:'shop', :'product', 'gid://p/1', jsonb_build_array(
  jsonb_build_object('variant_id', :'v1', 'shopify_variant_id', 'gid://v/1', 'inventory_item_id', 'gid://i/1', 'sku', 'WAL-BLK', 'price_cents', 14900, 'quantity', 10),
  jsonb_build_object('variant_id', :'v2', 'shopify_variant_id', 'gid://v/2', 'inventory_item_id', 'gid://i/2', 'sku', 'WAL-BRN', 'price_cents', 14900, 'quantity', 0)), null);
select tests.eq(public.claim_shopify_product(:'shop', true) is null, true, 'once sent nothing is left to send');

-- What makes it due again ------------------------------------------------------------
reset role;
set local role authenticated;
select tests.login(:'owner');
select public.adjust_inventory(:'v1', :'loc', 'adjustment', -9, 'count');
reset role;
set local role service_role;
select tests.eq(public.claim_shopify_product(:'shop') #>> '{variants,0,quantity}', '1', 'a stock change is sent');
select public.finish_shopify_product(:'shop', :'product', 'gid://p/1', jsonb_build_array(
  jsonb_build_object('variant_id', :'v1', 'shopify_variant_id', 'gid://v/1', 'inventory_item_id', 'gid://i/1', 'sku', 'WAL-BLK', 'price_cents', 14900, 'quantity', 1)), null);

-- The form never sells more than there is -----------------------------------------------
select tests.expect_error(format($$select public.place_storefront_order(%L, tests.order_payload('form:aaaaaaaaaaaaaaaa2', 'WAL-BLK', '+212611223355'))$$, :'shop'), 'OUT_OF_STOCK');
select tests.expect_error(format($$select public.place_storefront_order(%L, jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa3', 'wal-brn', '+212611223355'), '{items,0,quantity}', '1'))$$, :'shop'), 'OUT_OF_STOCK');
select tests.eq((select count(*) from public.external_orders where external_id in ('form:aaaaaaaaaaaaaaaa2', 'form:aaaaaaaaaaaaaaaa3')), 0::bigint, 'a refused order is not kept');
select r ->> 'status' as s4 from (select public.place_storefront_order(:'shop', jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa4', 'WAL-BLK', '+212611223355'), '{items,0,quantity}', '1')) r) x \gset
select tests.eq(:'s4'::text, 'imported'::text, 'the last piece can be ordered');
select tests.eq(public.claim_shopify_product(:'shop') #>> '{variants,0,quantity}', '0', 'an order not confirmed yet holds its piece');
select public.finish_shopify_product(:'shop', :'product', 'gid://p/1', jsonb_build_array(
  jsonb_build_object('variant_id', :'v1', 'shopify_variant_id', 'gid://v/1', 'inventory_item_id', 'gid://i/1', 'sku', 'WAL-BLK', 'price_cents', 14900, 'quantity', 0)), null);
select tests.expect_error(format($$select public.place_storefront_order(%L, jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa5', 'WAL-BLK', '+212611223366'), '{items,0,quantity}', '1'))$$, :'shop'), 'OUT_OF_STOCK');
select r ->> 'status' as s5 from (select public.place_storefront_order(:'shop', jsonb_set(tests.order_payload('form:aaaaaaaaaaaaaaaa4', 'WAL-BLK', '+212611223355'), '{items,0,quantity}', '1')) r) x \gset
select tests.eq(:'s5'::text, 'imported'::text, 'a double tap on the last piece is still answered yes');
reset role;
select id as o4 from public.orders where external_id = 'form:aaaaaaaaaaaaaaaa4' \gset
set local role authenticated;
select tests.login(:'owner');
select public.transition_order(:'o4', 'confirmed');
reset role;
set local role service_role;
select tests.eq(public.claim_shopify_product(:'shop') is null, true, 'confirming changes nothing in Shopify');
reset role;
set local role authenticated;
select tests.login(:'owner');
select public.transition_order(:'o4', 'cancelled', 'customer_cancelled');
update public.product_variants set price_cents = 9900 where id = :'v1';
reset role;
set local role service_role;
select c::text as c2 from (select public.claim_shopify_product(:'shop') c) x \gset
select tests.eq((:'c2'::jsonb #>> '{variants,0,quantity}') || ' ' || (:'c2'::jsonb #>> '{variants,0,price_cents}'), '1 9900', 'a cancelled order gives the piece back, and a new price is sent');
select public.finish_shopify_product(:'shop', :'product', 'gid://p/1', jsonb_build_array(
  jsonb_build_object('variant_id', :'v1', 'shopify_variant_id', 'gid://v/1', 'inventory_item_id', 'gid://i/1', 'sku', 'WAL-BLK', 'price_cents', 9900, 'quantity', 1)), null);
reset role;
set local role authenticated;
select tests.login(:'owner');
update public.products set status = 'archived' where id = :'product';
reset role;
set local role service_role;
select tests.eq(public.claim_shopify_product(:'shop') #>> '{variants,0,quantity}', '0', 'an archived product stops selling');
rollback;
