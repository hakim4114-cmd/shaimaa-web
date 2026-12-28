-- Claude connector write tools (1.25.0). Rolled back.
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
grant execute on all functions in schema tests to anon, authenticated, service_role;

create function tests.new_confirmed_order(p_org uuid, p_variant uuid, p_phone text) returns uuid language plpgsql as $$
declare v_id uuid;
begin
  v_id := (public.create_order(p_org, jsonb_build_object(
    'customer', jsonb_build_object('full_name', 'Client Test', 'phone', p_phone, 'address', 'Hay Test'),
    'items', jsonb_build_array(jsonb_build_object('variant_id', p_variant, 'quantity', 1)),
    'shipping_fee_cents', 3500))).id;
  perform public.log_call_attempt(v_id, 'confirmed');
  return v_id;
end; $$;
grant execute on function tests.new_confirmed_order(uuid, uuid, text) to authenticated;

\set owner    '61000000-0000-0000-0000-00000000000a'
\set stranger '61000000-0000-0000-0000-00000000000b'
insert into auth.users (id) values (:'owner'), (:'stranger');
set local role authenticated;
select tests.login(:'stranger');
select id as other_org from public.create_organization('Other shop', 'assistant-write-other') \gset
insert into public.products (organization_id, name, status) values (:'other_org', 'Theirs', 'active') returning id as other_product \gset
insert into public.product_variants (organization_id, product_id, sku, price_cents) values (:'other_org', :'other_product', 'THEIRS-1', 5000), (:'other_org', :'other_product', 'TST-WAL-BRN', 7000);
select tests.login(:'owner');
select id as org from public.create_organization('Assistant Write', 'assistant-write') \gset
\set hash 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
select public.create_assistant_token(:'org', 'Claude', :'hash');

-- Called without any session, like the MCP endpoint.
reset role;
select set_config('request.jwt.claims', '', true);
set local role anon;
create function pg_temp.w(p_tool text, p_args jsonb) returns jsonb language sql as $$
  select public.assistant_write('dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', p_tool, p_args) $$;
create function pg_temp.refused(p_tool text, p_args text, p_error text) returns void language sql as $$
  select tests.expect_error(format('select pg_temp.w(%L, %L)', p_tool, p_args), p_error) $$;

-- Same credential as the read tools.
select tests.expect_error($$select public.assistant_write('cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'adjust_stock', '{}')$$, 'INVALID_TOKEN');
select tests.expect_error($$select public.assistant_write(null, 'adjust_stock', '{}')$$, 'INVALID_TOKEN');
select pg_temp.refused('today', '{}', 'UNKNOWN_TOOL');

-- add_product: the owner's test case. The other shop's identical SKU does not matter.
select pg_temp.w('add_product', '{"name":"محفظة (نموذج للاختبار)","option_name":"اللون","variants":[
  {"sku":"TST-WAL-BRN","label":"بني","price_cents":10000,"opening_quantity":3,"min_stock":1},
  {"sku":"TST-WAL-BLK","label":"أسود","price_cents":10000,"cost_cents":4500}]}') as added \gset
select tests.eq(:'added'::jsonb ->> 'name', 'محفظة (نموذج للاختبار)', 'product created');
select tests.eq(jsonb_array_length(:'added'::jsonb -> 'variants'), 2, 'both variants returned');
select tests.eq((:'added'::jsonb -> 'variants' -> 0) - 'variant_id', '{"sku":"TST-WAL-BRN","label":"بني","price_cents":10000,"cost_cents":null,"min_stock":1,"on_hand":3}', 'brown as given; unknown cost stays unknown');
select tests.eq((:'added'::jsonb -> 'variants' -> 1) - 'variant_id', '{"sku":"TST-WAL-BLK","label":"أسود","price_cents":10000,"cost_cents":4500,"min_stock":0,"on_hand":0}', 'black as given');

select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"NEW-1","label":"a","price_cents":100},{"sku":"TST-WAL-BLK","label":"b","price_cents":100}]}', 'SKU_EXISTS');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"tst-wal-blk","price_cents":100}]}', 'SKU_EXISTS');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","label":"a","price_cents":100},{"sku":"n-1","label":"b","price_cents":100}]}', 'DUPLICATE_SKU');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","label":"a","price_cents":100},{"sku":"N-2","label":"A","price_cents":100}]}', 'DUPLICATE_LABEL');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","label":"a","price_cents":100},{"sku":"N-2","price_cents":100}]}', 'INVALID_LABEL');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","label":"a, b","price_cents":100}]}', 'INVALID_LABEL');
select pg_temp.refused('add_product', '{"name":" ","variants":[{"sku":"N-1","price_cents":100}]}', 'NAME_REQUIRED');
select pg_temp.refused('add_product', '{"name":"X","variants":[]}', 'VARIANTS_REQUIRED');
select pg_temp.refused('add_product', '{"name":"X"}', 'VARIANTS_REQUIRED');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"محفظة","price_cents":100}]}', 'INVALID_SKU');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1"}]}', 'PRICE_REQUIRED');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","price_cents":-5}]}', 'PRICE_REQUIRED');
select pg_temp.refused('add_product', '{"name":"X","variants":[{"sku":"N-1","price_cents":100,"opening_quantity":-1}]}', 'INVALID_QUANTITY');
select pg_temp.w('add_product', '{"name":"Belt","variants":[{"sku":"BELT","price_cents":15000}]}');

-- update_variant
select pg_temp.w('update_variant', '{"sku":"TST-WAL-BRN","price_cents":12000}') as changed \gset
select tests.eq(:'changed'::jsonb -> 'before' ->> 'price_cents', '10000', 'price before');
select tests.eq(:'changed'::jsonb -> 'after', '{"label":"بني","price_cents":12000,"cost_cents":null,"min_stock":1}', 'only the price changed');
select tests.eq(pg_temp.w('update_variant', '{"sku":"TST-WAL-BLK","cost_cents":null,"min_stock":4,"label":"أسود غامق"}') -> 'after', '{"label":"أسود غامق","price_cents":10000,"cost_cents":null,"min_stock":4}', 'cost cleared, minimum and label changed');
select tests.eq(pg_temp.w('update_variant', '{"sku":"BELT","label":"Brown"}') -> 'after' ->> 'label', 'Brown', 'label added to a product without options');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN","label":"أسود غامق"}', 'DUPLICATE_LABEL');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN","label":""}', 'INVALID_LABEL');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN","price_cents":0}', 'PRICE_REQUIRED');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN","price_cents":null}', 'PRICE_REQUIRED');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN","min_stock":-1}', 'min_stock_level');
select pg_temp.refused('update_variant', '{"sku":"TST-WAL-BRN"}', 'NOTHING_TO_CHANGE');
select pg_temp.refused('update_variant', '{"sku":"THEIRS-1","price_cents":1}', 'SKU_NOT_FOUND');

-- adjust_stock
select tests.eq((pg_temp.w('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":5,"reason":"receipt"}') ->> 'on_hand')::int, 5, 'receipt adds');
select tests.eq((pg_temp.w('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":-2,"reason":"correction","note":"count"}') ->> 'on_hand')::int, 3, 'correction removes');
select tests.eq((pg_temp.w('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":1,"reason":"return"}') - 'variant_id'), '{"sku":"TST-WAL-BLK","reason":"return","change":1,"on_hand_before":3,"on_hand":4,"reserved":0}', 'return adds');
select pg_temp.refused('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":-5,"reason":"correction"}', 'INSUFFICIENT_STOCK');
select pg_temp.refused('adjust_stock', '{"sku":"BELT","quantity":-1,"reason":"correction"}', 'INSUFFICIENT_STOCK');
select pg_temp.refused('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":-1,"reason":"receipt"}', 'INVALID_QUANTITY');
select pg_temp.refused('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":0,"reason":"correction"}', 'INVALID_QUANTITY');
select pg_temp.refused('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":1,"reason":"gift"}', 'INVALID_REASON');
select pg_temp.refused('adjust_stock', '{"sku":"THEIRS-1","quantity":1,"reason":"receipt"}', 'SKU_NOT_FOUND');
select tests.eq((pg_temp.w('adjust_stock', '{"sku":"TST-WAL-BLK","quantity":-4,"reason":"correction"}') ->> 'on_hand')::int, 0, 'down to exactly zero is allowed');

-- What is left behind: one shop changed, refusals changed nothing, everything is traced.
reset role;
select tests.eq((select count(*)::int from public.products where organization_id = :'org'), 2, 'refused products left nothing');
select tests.eq((select options from public.products where organization_id = :'org' and name like 'محفظة%'), '[{"name":"اللون","values":["بني","أسود غامق"]}]', 'the product form keeps the labels, in order');
select tests.eq((select option_values from public.product_variants where organization_id = :'org' and sku = 'TST-WAL-BLK'), '{"اللون":"أسود غامق"}', 'variant and option agree');
select tests.eq((select count(*)::int from public.inventory_movements where organization_id = :'org' and created_by = :'owner' and note like 'Claude: %'), 5, 'each stock change leaves one movement');
select tests.eq((select count(*)::int from public.product_variants where organization_id = :'other_org' and price_cents in (5000, 7000)), 2, 'the other shop is untouched');

-- Reserved pieces cannot be removed.
set local role authenticated;
select tests.login(:'owner');
select id as brown from public.product_variants where organization_id = :'org' and sku = 'TST-WAL-BRN' \gset
select tests.new_confirmed_order(:'org', :'brown', '+212611000061');
set local role anon;
select pg_temp.refused('adjust_stock', '{"sku":"TST-WAL-BRN","quantity":-3,"reason":"correction"}', 'INSUFFICIENT_STOCK');
select tests.eq((pg_temp.w('adjust_stock', '{"sku":"TST-WAL-BRN","quantity":-2,"reason":"correction"}') ->> 'reserved')::int, 1, 'free pieces can be removed');

-- Two options: one label cannot say which changes.
reset role;
update public.products set options = '[{"name":"Size","values":["S"]},{"name":"Color","values":["Red"]}]' where organization_id = :'org' and name = 'Belt';
set local role anon;
select pg_temp.refused('update_variant', '{"sku":"BELT","label":"Blue"}', 'LABEL_HAS_SEVERAL_OPTIONS');

-- Losing the owner role cuts write access too.
reset role;
insert into public.organization_members (organization_id, user_id, role) values (:'org', :'stranger', 'owner');
update public.organization_members set role = 'operator' where organization_id = :'org' and user_id = :'owner';
set local role anon;
select pg_temp.refused('adjust_stock', '{"sku":"BELT","quantity":1,"reason":"receipt"}', 'FORBIDDEN');

rollback;
