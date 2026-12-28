-- An invoice with a different amount, damaged goods and extra carrier charges in the profit. Rolled back.
\set ON_ERROR_STOP 1
\set QUIET 1
begin;

create schema tests;
grant usage on schema tests to authenticated, service_role;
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

\set owner '24000000-0000-0000-0000-0000000000a1'
insert into auth.users (id) values (:'owner');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', :'owner', 'role', 'authenticated')::text, true);
select id as org from public.create_organization('Profit Test', 'profit-test') \gset
select id as loc from public.inventory_locations where organization_id = :'org' \gset
insert into public.products (organization_id, name, status) values (:'org', 'Wallet', 'active') returning id as product \gset
insert into public.product_variants (organization_id, product_id, sku, price_cents, cost_cents)
  values (:'org', :'product', 'WAL', 20000, 8000) returning id as v \gset
select public.adjust_inventory(:'v', :'loc', 'receipt', 20, 'stock');
insert into public.shipping_providers (organization_id, name, kind, adapter_key) values (:'org', 'Sendit', 'api', 'sendit') returning id as sendit \gset
reset role;

-- One wallet at 200 MAD, carrier cost 30 MAD, taken to p_status.
create function tests.parcel(p_org uuid, p_provider uuid, p_variant uuid, p_code text, p_status text) returns uuid language plpgsql as $$
declare v_id uuid;
begin
  v_id := (public.create_order(p_org, jsonb_build_object('customer', jsonb_build_object('full_name', 'Client ' || p_code, 'phone', '+2126120000' || right(p_code, 2)),
    'items', jsonb_build_array(jsonb_build_object('variant_id', p_variant, 'quantity', 1)), 'shipping_fee_cents', 0))).id;
  perform public.log_call_attempt(v_id, 'confirmed');
  perform public.register_carrier_shipment(v_id, p_provider, p_code, 3000);
  perform public.update_shipment_status((select id from public.shipments where tracking_number = p_code), 'picked_up');
  if p_status <> 'picked_up' then
    perform public.update_shipment_status((select id from public.shipments where tracking_number = p_code), p_status::public.shipment_status);
  end if;
  return v_id;
end; $$;
create function tests.figure(p_org uuid, p_key text) returns bigint language sql as $$
  select (public.report_summary(p_org, current_date - 1, current_date + 1) ->> p_key)::bigint;
$$;

set local role authenticated;
select tests.parcel(:'org', :'sendit', :'v', 'DHP01', 'delivered') as o1 \gset
select tests.parcel(:'org', :'sendit', :'v', 'DHP02', 'delivered') as o2 \gset
select tests.parcel(:'org', :'sendit', :'v', 'DHP03', 'returned_to_sender') as o3 \gset
select tests.parcel(:'org', :'sendit', :'v', 'DHP04', 'returned_to_sender') as o4 \gset
select tests.parcel(:'org', :'sendit', :'v', 'DHP05', 'delivered') as o5 \gset
-- 3 sold (600 - 240 cost), 5 parcels at 30.
select tests.eq(tests.figure(:'org', 'net_profit_cents'), 21000::bigint, 'start: 600 - 240 - 150 = 210 MAD');

-- 10. Damaged goods ---------------------------------------------------------------
select id as r3 from public.returns where order_id = :'o3' \gset
select id as r4 from public.returns where order_id = :'o4' \gset
select public.receive_return(:'r3');
select public.receive_return(:'r4');
select public.inspect_return_item((select id from public.return_items where return_id = :'r3'), 'resellable');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), 21000::bigint, '10: a refused piece in good state costs nothing more');
select public.inspect_return_item((select id from public.return_items where return_id = :'r4'), 'damaged');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), 13000::bigint, '10: a refused piece that comes back damaged is a loss of its cost');
select public.adjust_inventory(:'v', :'loc', 'mark_damaged', 1, 'wet');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), 5000::bigint, '10: a piece marked damaged in stock too');
select public.adjust_inventory(:'v', :'loc', 'write_off', 2, 'thrown away');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), 5000::bigint, '10: throwing away damaged pieces does not count them again');
select tests.eq(tests.figure(:'org', 'damaged_cents'), 16000::bigint, '10: the loss has its own figure');
select tests.eq(tests.figure(:'org', 'cogs_cents'), 24000::bigint, '10: the cost of goods sold is still that of sold goods');
-- A delivered piece returned damaged is already in the cost of goods sold.
select public.transition_order(:'o5', 'returned', 'broken');
select id as r5 from public.returns where order_id = :'o5' \gset
select public.receive_return(:'r5');
select public.inspect_return_item((select id from public.return_items where return_id = :'r5'), 'damaged');
select tests.eq(tests.figure(:'org', 'damaged_cents'), 16000::bigint, '10: a sold piece that comes back damaged is not counted twice');

-- 9. One amount differs -------------------------------------------------------------
\set items '[{"tracking_number": "DHP01", "collected_cents": 20000, "fee_cents": 3000}, {"tracking_number": "DHP02", "collected_cents": 15000, "fee_cents": 3000}]'
select tests.expect_error(format($$select public.record_carrier_invoice(%L, %L, 'INV1', current_date, %L, 24000)$$, :'org', :'sendit', :'items'), 'COD_AMOUNT_MISMATCH');
-- 350 collected - 60 fees - 30 refusal of DHP03 - 20 pickup = 240 paid.
select id as inv from public.record_carrier_invoice(:'org', :'sendit', 'INV1', current_date, :'items', 24000, '', true, array['DHP03']) \gset
select tests.eq((select array_agg(payment_status::text) from public.orders where id in (:'o1', :'o2')), array['settled', 'settled'], '9: the whole invoice is recorded');
select tests.eq((select row(gross_collected_cents, fees_cents, other_charges_cents, net_received_cents)::text from public.cod_remittances where id = :'inv'),
  row(35000::bigint, 6000::bigint, 5000::bigint, 24000::bigint)::text, '9: with the money that really arrived');
select tests.eq((select array_agg(difference_cents order by difference_cents) from public.cod_remittance_items where remittance_id = :'inv'), array[0, 5000]::bigint[], '9: the difference is recorded on its order');
select tests.eq((select count(*)::int from public.order_events where order_id = :'o2' and note like '%INV1%50.00 MAD%'), 1, '9: and in the history of the order');
select tests.eq(tests.figure(:'org', 'cod_difference_cents'), 5000::bigint, '9: and has its own figure in the report');

-- 10. What the carrier charged beyond the cost already counted ------------------------
select tests.eq(tests.figure(:'org', 'shipping_cost_cents'), 17000::bigint, '10: the pickup fee is added, the refusal fee is not counted twice');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), (5000 - 5000 - 2000)::bigint, 'profit = 50 - 50 difference - 20 pickup');

-- The missing 50 comes with a later invoice, as a credit; DHP04's refusal cost 35 and not 30.
select public.record_carrier_invoice(:'org', :'sendit', 'INV2', current_date, '[]', 1500, '', false, array['DHP04', 'DHP03']);
select tests.eq(tests.figure(:'org', 'net_profit_cents'), (-2000 + 5000 - 500)::bigint, 'a credit gives it back, and a dearer refusal counts its 5');
-- Collected less than the fee: the order is recorded all the same.
select public.record_carrier_invoice(:'org', :'sendit', 'INV3', current_date, '[{"tracking_number": "DHP05", "collected_cents": 1000, "fee_cents": 3000}]', -2000, '', true);
select tests.eq(tests.figure(:'org', 'net_profit_cents'), (2500 - 19000)::bigint, '9: 10 collected for 200, with a fee of 30');
-- A parcel on its way is not in the costs yet: its fee counts once, before and after.
select tests.parcel(:'org', :'sendit', :'v', 'DHP06', 'picked_up') as o6 \gset
select public.record_carrier_invoice(:'org', :'sendit', 'INV4', current_date, '[]', -3000, '', false, array['DHP06']);
select tests.eq(tests.figure(:'org', 'net_profit_cents'), (-16500 - 3000)::bigint, '10: charged before the parcel is closed');
select public.update_shipment_status((select id from public.shipments where tracking_number = 'DHP06'), 'returned_to_sender');
select tests.eq(tests.figure(:'org', 'net_profit_cents'), (-16500 - 3000)::bigint, '10: and not again after');

rollback;
