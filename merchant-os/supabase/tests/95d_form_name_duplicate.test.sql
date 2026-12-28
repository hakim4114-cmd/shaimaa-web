-- Order form: the parcel carries the name typed on this order, and a probable duplicate is flagged. Rolled back.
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
create function tests.payload(p_id text, p_name text, p_phone text, p_sku text default 'WAL-BLK', p_address text default 'Hay Saknia 5') returns jsonb language sql as $$
  select jsonb_build_object(
    'external_id', p_id, 'number', '', 'currency', 'MAD', 'paid', false,
    'customer', jsonb_build_object('full_name', p_name, 'phone', p_phone, 'city', 'kenitra', 'address', p_address),
    'items', jsonb_build_array(jsonb_build_object('sku', p_sku, 'title', 'Wallet', 'quantity', 1, 'unit_price_cents', 20000)),
    'shipping_cents', 0, 'discount_cents', 0, 'note', '');
$$;
grant execute on all functions in schema tests to authenticated, service_role;

\set owner '22000000-0000-0000-0000-0000000000a1'
insert into auth.users (id) values (:'owner');
set local role authenticated;
select tests.login(:'owner');
select id as org from public.create_organization('Name Test', 'name-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, title, price_cents, cost_cents) values
  (:'org', :'product', 'WAL-BLK', 'Black', 20000, 9000), (:'org', :'product', 'WAL-BRN', 'Brown', 20000, 9000);
select id as shop from public.create_store_connection(:'org', 'Matine', 'shopify', null, 'shpss_0123456789abcdef') \gset
reset role;
set local role service_role;

-- Name on the parcel (problem 18) -------------------------------------------------
select public.place_storefront_order(:'shop', tests.payload('form:aaaaaaaaaaaaaaaa1', 'Ahmed Alami', '+212611000001'));
select public.place_storefront_order(:'shop', tests.payload('form:aaaaaaaaaaaaaaaa2', 'Fatima Alami', '+212611000001', 'WAL-BRN', 'Hay Riad 9'));
reset role;
select tests.eq((select c.full_name || ' / ' || c.address from public.order_contacts c join public.orders o on o.id = c.order_id where o.external_id = 'form:aaaaaaaaaaaaaaaa2'),
  'Fatima Alami / Hay Riad 9', 'the parcel carries the name typed on this order');
select tests.eq((select c.full_name from public.order_contacts c join public.orders o on o.id = c.order_id where o.external_id = 'form:aaaaaaaaaaaaaaaa1'),
  'Ahmed Alami', 'the earlier order keeps its own name');
select tests.eq((select full_name from public.customers where organization_id = :'org' and phone = '+212611000001'), 'Ahmed Alami', 'the customer card is not renamed');
set local role service_role;
select public.place_storefront_order(:'shop', tests.payload('form:aaaaaaaaaaaaaaaa3', ' ', '+212611000002'));
reset role;
select tests.eq((select c.full_name from public.order_contacts c join public.orders o on o.id = c.order_id where o.external_id = 'form:aaaaaaaaaaaaaaaa3'),
  'Client 0002', 'an order without a name still gets one');

-- Probable duplicate (problem 17) -------------------------------------------------
set local role service_role;
select public.place_storefront_order(:'shop', tests.payload('form:bbbbbbbbbbbbbbbb1', 'Omar B', '+212611000003'));
select public.place_storefront_order(:'shop', tests.payload('form:bbbbbbbbbbbbbbbb2', 'Omar B', '+212611000003', 'WAL-BLK', 'Hay Saknia 5, apt 2'));
select public.place_storefront_order(:'shop', tests.payload('form:bbbbbbbbbbbbbbbb2', 'Omar B', '+212611000003', 'WAL-BLK', 'Hay Saknia 5, apt 2'));
reset role;
select order_number as first_number from public.orders where external_id = 'form:bbbbbbbbbbbbbbbb1' \gset
select tests.eq((select count(*) from public.orders where external_id like 'form:bbbb%'), 2::bigint, 'both orders are kept: nothing is lost');
select tests.eq((select internal_notes like '%احتمال تكرار: ' || :'first_number' || '%' from public.orders where external_id = 'form:bbbbbbbbbbbbbbbb2'), true, 'the second one names the first');
select tests.eq((select internal_notes like '%احتمال تكرار%' from public.orders where external_id = 'form:bbbbbbbbbbbbbbbb1'), false, 'the first one is not flagged');
select tests.eq((select internal_notes like '%احتمال تكرار%' from public.orders where external_id = 'form:aaaaaaaaaaaaaaaa2'), false, 'another colour is not a duplicate');

update public.orders set status = 'cancelled' where external_id like 'form:bbbb%';
set local role service_role;
select public.place_storefront_order(:'shop', tests.payload('form:bbbbbbbbbbbbbbbb3', 'Omar B', '+212611000003'));
reset role;
select tests.eq((select internal_notes like '%احتمال تكرار%' from public.orders where external_id = 'form:bbbbbbbbbbbbbbbb3'), false, 'ordering again after a cancellation is not flagged');
update public.orders set created_at = now() - interval '25 hours' where external_id = 'form:bbbbbbbbbbbbbbbb3';
update public.external_orders set received_at = now() - interval '25 hours' where external_id like 'form:bbbb%';
set local role service_role;
select public.place_storefront_order(:'shop', tests.payload('form:bbbbbbbbbbbbbbbb4', 'Omar B', '+212611000003'));
reset role;
select tests.eq((select internal_notes like '%احتمال تكرار%' from public.orders where external_id = 'form:bbbbbbbbbbbbbbbb4'), false, 'nor is an order a day later');
rollback;
