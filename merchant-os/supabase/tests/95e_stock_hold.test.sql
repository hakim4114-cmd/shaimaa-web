-- An order not confirmed yet holds its pieces for 48 hours, then they are for sale again. Rolled back.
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
select id as org from public.create_organization('Hold Test', 'hold-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, title, price_cents, cost_cents) values
  (:'org', :'product', 'WAL-BLK', 'Black', 20000, 9000), (:'org', :'product', 'WAL-BRN', 'Brown', 20000, 9000);
select id as shop from public.create_store_connection(:'org', 'Matine', 'shopify', null, 'shpss_0123456789abcdef') \gset
reset role;
set local role service_role;

reset role;
select id as v from public.product_variants where organization_id = :'org' and sku = 'WAL-BLK' \gset
set local role authenticated;
select tests.login(:'owner');
select public.adjust_inventory(:'v', :'loc', 'receipt', 3, 'stock');
reset role;
update public.stores set sync_products = true where id = :'shop';
create function tests.left(p_shop uuid, p_variant uuid) returns integer language sql security definer as $$
  select quantity from app.shopify_wanted(p_shop) where variant_id = p_variant;
$$;
create function tests.refused(p_shop uuid, p_order jsonb) returns text language plpgsql as $$
begin
  perform public.place_storefront_order(p_shop, p_order);
  return 'accepted';
exception when others then return sqlerrm;
end; $$;

select public.place_storefront_order(:'shop', jsonb_set(tests.payload('form:cccccccccccccccc1', 'Never Answers', '+212611000011'), '{items,0,quantity}', '3'));
select tests.eq(tests.left(:'shop', :'v'), 0, 'an order just received holds its pieces');
update public.orders set created_at = now() - interval '47 hours' where external_id = 'form:cccccccccccccccc1';
select tests.eq(tests.left(:'shop', :'v'), 0, 'still held after 47 hours');
select tests.eq(tests.refused(:'shop', tests.payload('form:cccccccccccccccc2', 'Real', '+212611000012')), 'OUT_OF_STOCK', 'and nobody else can take them');
update public.orders set created_at = now() - interval '49 hours' where external_id = 'form:cccccccccccccccc1';
select tests.eq(tests.left(:'shop', :'v'), 3, 'after 48 hours the pieces are for sale again');
select tests.eq((select status::text from public.orders where external_id = 'form:cccccccccccccccc1'), 'new', 'the order itself stays, unchanged');
select tests.eq(tests.refused(:'shop', tests.payload('form:cccccccccccccccc2', 'Real', '+212611000012')), 'accepted', 'a real shopper can order');
select tests.eq(tests.left(:'shop', :'v'), 2, 'and holds one piece');

-- Confirming still reserves for good, whatever the age, and never more than there is.
select id as fresh from public.orders where external_id = 'form:cccccccccccccccc2' \gset
select id as late from public.orders where external_id = 'form:cccccccccccccccc1' \gset
set local role authenticated;
select tests.login(:'owner');
select public.transition_order(:'fresh', 'confirmed');
reset role;
update public.orders set created_at = now() - interval '10 days' where id = :'fresh';
select tests.eq(tests.left(:'shop', :'v'), 2, 'a confirmed order keeps its piece for good');
create function tests.confirm(p_id uuid) returns text language plpgsql as $$
begin
  perform public.transition_order(p_id, 'confirmed');
  return 'confirmed';
exception when others then return sqlerrm;
end; $$;
grant execute on function tests.confirm(uuid) to authenticated;
set local role authenticated;
select tests.eq(tests.confirm(:'late'), 'INSUFFICIENT_STOCK', 'an old order whose pieces were sold cannot be confirmed by mistake');
rollback;
