-- Merchant OS — write tools for the Claude connector (1.25.0)
-- add_product, update_variant and adjust_stock. The read tools keep using
-- public.assistant_call, which this file does not touch. The credential is
-- the same: the hash of the connector link, acting as the person who created
-- it, who must still be owner or admin. Stock goes through the same functions
-- as the app, so every change leaves a movement and an audit entry.
-- Errors are codes; DETAIL carries the SKU or the numbers involved.
create function public.assistant_write(p_token_hash text, p_tool text, p_args jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_token public.assistant_tokens;
  v_org uuid;
  v_location uuid;
  v_name text;
  v_option text;
  v_variants jsonb;
  v_item jsonb;
  v_sku text;
  v_label text;
  v_old_label text;
  v_product public.products;
  v_product_id uuid;
  v_variant public.product_variants;
  v_level public.inventory_levels;
  v_quantity integer;
  v_reason text;
  v_note text;
  v_result jsonb;
begin
  select * into v_token from public.assistant_tokens where token_hash = lower(coalesce(p_token_hash, ''));
  if not found then
    raise exception 'INVALID_TOKEN' using errcode = '42501';
  end if;
  v_org := v_token.organization_id;
  -- Act as the link's creator for this transaction; their role is checked again.
  perform set_config('request.jwt.claims', json_build_object('sub', v_token.user_id, 'role', 'authenticated')::text, true);
  perform app.require_role(v_org, array['owner', 'admin']::public.member_role[]);
  update public.assistant_tokens set last_used_at = now() where id = v_token.id;

  select l.id into v_location from public.inventory_locations l where l.organization_id = v_org and l.is_default;

  case p_tool
    when 'add_product' then
      v_name := btrim(coalesce(p_args ->> 'name', ''));
      if char_length(v_name) not between 1 and 160 then
        raise exception 'NAME_REQUIRED' using errcode = 'P0001';
      end if;
      v_variants := p_args -> 'variants';
      if jsonb_typeof(v_variants) is distinct from 'array' or jsonb_array_length(v_variants) not between 1 and 30 then
        raise exception 'VARIANTS_REQUIRED' using errcode = 'P0001';
      end if;
      v_option := coalesce(nullif(btrim(coalesce(p_args ->> 'option_name', '')), ''), 'Variant');

      for v_item in select * from jsonb_array_elements(v_variants) loop
        v_sku := btrim(coalesce(v_item ->> 'sku', ''));
        if v_sku !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' then
          raise exception 'INVALID_SKU' using errcode = 'P0001', detail = v_sku;
        end if;
        -- Upper and lower case count as the same SKU: two near-identical codes would mix up stock.
        if exists (select 1 from public.product_variants v where v.organization_id = v_org and lower(v.sku) = lower(v_sku)) then
          raise exception 'SKU_EXISTS' using errcode = 'P0001', detail = v_sku;
        end if;
        v_label := btrim(coalesce(v_item ->> 'label', ''));
        -- The product form splits labels on commas and semicolons.
        if char_length(v_label) > 40 or v_label ~ '[,،;\n]' or (v_label = '' and jsonb_array_length(v_variants) > 1) then
          raise exception 'INVALID_LABEL' using errcode = 'P0001', detail = v_sku;
        end if;
        if coalesce((v_item ->> 'price_cents')::bigint, 0) <= 0 then
          raise exception 'PRICE_REQUIRED' using errcode = 'P0001', detail = v_sku;
        end if;
        if coalesce((v_item ->> 'opening_quantity')::integer, 0) < 0 then
          raise exception 'INVALID_QUANTITY' using errcode = 'P0001', detail = v_sku;
        end if;
      end loop;
      if (select count(distinct lower(btrim(x ->> 'sku'))) from jsonb_array_elements(v_variants) x) < jsonb_array_length(v_variants) then
        raise exception 'DUPLICATE_SKU' using errcode = 'P0001';
      end if;
      if (select count(distinct lower(btrim(coalesce(x ->> 'label', '')))) from jsonb_array_elements(v_variants) x) < jsonb_array_length(v_variants) then
        raise exception 'DUPLICATE_LABEL' using errcode = 'P0001';
      end if;

      v_product_id := public.save_product(v_org, jsonb_build_object(
        'name', v_name,
        'status', 'active',
        'options', (
          select case when count(*) = 0 then '[]'::jsonb
                 else jsonb_build_array(jsonb_build_object('name', v_option, 'values', jsonb_agg(btrim(x ->> 'label') order by n))) end
          from jsonb_array_elements(v_variants) with ordinality as t(x, n) where btrim(coalesce(x ->> 'label', '')) <> ''),
        'variants', (
          select jsonb_agg(jsonb_build_object(
            'sku', btrim(x ->> 'sku'),
            'title', btrim(coalesce(x ->> 'label', '')),
            'option_values', case when btrim(coalesce(x ->> 'label', '')) = '' then '{}'::jsonb else jsonb_build_object(v_option, btrim(x ->> 'label')) end,
            'price_cents', (x ->> 'price_cents')::bigint,
            'cost_cents', (x ->> 'cost_cents')::bigint,
            'min_stock_level', coalesce((x ->> 'min_stock')::integer, 0)) order by n)
          from jsonb_array_elements(v_variants) with ordinality as t(x, n))));

      for v_item in select * from jsonb_array_elements(v_variants) loop
        v_quantity := coalesce((v_item ->> 'opening_quantity')::integer, 0);
        if v_quantity > 0 then
          perform public.adjust_inventory(v.id, v_location, 'receipt', v_quantity, 'Claude: opening stock')
          from public.product_variants v where v.organization_id = v_org and v.sku = btrim(v_item ->> 'sku');
        end if;
      end loop;

      select jsonb_build_object('product_id', v_product_id, 'name', v_name, 'variants', jsonb_agg(jsonb_build_object(
        'variant_id', v.id, 'sku', v.sku, 'label', v.title, 'price_cents', v.price_cents, 'cost_cents', v.cost_cents,
        'min_stock', v.min_stock_level,
        'on_hand', (select coalesce(sum(l.on_hand), 0) from public.inventory_levels l where l.variant_id = v.id)) order by t.n))
      into v_result
      from jsonb_array_elements(v_variants) with ordinality as t(x, n)
      join public.product_variants v on v.product_id = v_product_id and v.sku = btrim(t.x ->> 'sku');

    when 'update_variant' then
      v_sku := btrim(coalesce(p_args ->> 'sku', ''));
      if not p_args ?| array['price_cents', 'cost_cents', 'min_stock', 'label'] then
        raise exception 'NOTHING_TO_CHANGE' using errcode = 'P0001';
      end if;
      -- Product first, then variant: two label changes of one product wait for each other.
      select p.* into v_product from public.products p
      join public.product_variants v on v.product_id = p.id
      where v.organization_id = v_org and v.sku = v_sku for update of p;
      select * into v_variant from public.product_variants where organization_id = v_org and sku = v_sku for update;
      if not found then
        raise exception 'SKU_NOT_FOUND' using errcode = 'P0002', detail = v_sku;
      end if;
      if p_args ? 'price_cents' and coalesce((p_args ->> 'price_cents')::bigint, 0) <= 0 then
        raise exception 'PRICE_REQUIRED' using errcode = 'P0001', detail = v_sku;
      end if;

      if p_args ? 'label' then
        v_label := btrim(coalesce(p_args ->> 'label', ''));
        if char_length(v_label) not between 1 and 40 or v_label ~ '[,،;\n]' then
          raise exception 'INVALID_LABEL' using errcode = 'P0001', detail = v_sku;
        end if;
        -- With Size and Color, one label cannot say which of the two changes.
        if jsonb_array_length(v_product.options) > 1 then
          raise exception 'LABEL_HAS_SEVERAL_OPTIONS' using errcode = 'P0001', detail = v_sku;
        end if;
        if exists (select 1 from public.product_variants v where v.product_id = v_product.id and v.id <> v_variant.id and lower(v.title) = lower(v_label)) then
          raise exception 'DUPLICATE_LABEL' using errcode = 'P0001';
        end if;
        -- The product form rebuilds titles from the option, so both change together.
        v_option := coalesce(v_product.options -> 0 ->> 'name', 'Variant');
        v_old_label := v_variant.option_values ->> v_option;
        update public.products p set options = jsonb_build_array(jsonb_build_object('name', v_option, 'values', (
          select jsonb_agg(value order by n) from (
            select case when value = v_old_label then v_label else value end as value, n
            from jsonb_array_elements_text(coalesce(p.options -> 0 -> 'values', '[]'::jsonb)) with ordinality as o(value, n)
            union all
            select v_label, 1000 where v_old_label is null or not coalesce(p.options -> 0 -> 'values', '[]'::jsonb) ? v_old_label
          ) all_values)))
        where p.id = v_product.id;
      end if;

      update public.product_variants set
        price_cents = case when p_args ? 'price_cents' then (p_args ->> 'price_cents')::bigint else price_cents end,
        cost_cents = case when p_args ? 'cost_cents' then (p_args ->> 'cost_cents')::bigint else cost_cents end,
        min_stock_level = case when p_args ? 'min_stock' then (p_args ->> 'min_stock')::integer else min_stock_level end,
        title = case when p_args ? 'label' then v_label else title end,
        option_values = case when p_args ? 'label' then jsonb_build_object(v_option, v_label) else option_values end
      where id = v_variant.id;

      select jsonb_build_object(
        'variant_id', v.id, 'product_id', v.product_id, 'sku', v.sku,
        'before', jsonb_build_object('label', v_variant.title, 'price_cents', v_variant.price_cents, 'cost_cents', v_variant.cost_cents, 'min_stock', v_variant.min_stock_level),
        'after', jsonb_build_object('label', v.title, 'price_cents', v.price_cents, 'cost_cents', v.cost_cents, 'min_stock', v.min_stock_level))
      into v_result from public.product_variants v where v.id = v_variant.id;

    when 'adjust_stock' then
      v_sku := btrim(coalesce(p_args ->> 'sku', ''));
      v_quantity := coalesce((p_args ->> 'quantity')::integer, 0);
      v_reason := p_args ->> 'reason';
      v_note := btrim(coalesce(p_args ->> 'note', ''));
      if v_reason is null or v_reason not in ('receipt', 'correction', 'return') then
        raise exception 'INVALID_REASON' using errcode = 'P0001';
      end if;
      if v_quantity = 0 or (v_quantity < 0 and v_reason <> 'correction') then
        raise exception 'INVALID_QUANTITY' using errcode = 'P0001';
      end if;
      select * into v_variant from public.product_variants where organization_id = v_org and sku = v_sku;
      if not found then
        raise exception 'SKU_NOT_FOUND' using errcode = 'P0002', detail = v_sku;
      end if;
      begin
        -- A return is logged as an adjustment: 'restock' belongs to the returns workflow.
        v_level := public.adjust_inventory(v_variant.id, v_location,
          (case when v_reason = 'receipt' then 'receipt' else 'adjustment' end)::public.inventory_movement_type,
          v_quantity, left('Claude: ' || v_reason || case when v_note = '' then '' else ' - ' || v_note end, 500));
      exception when raise_exception then
        if sqlerrm <> 'INSUFFICIENT_STOCK' then
          raise;
        end if;
        select * into v_level from public.inventory_levels where variant_id = v_variant.id and location_id = v_location;
        raise exception 'INSUFFICIENT_STOCK' using errcode = 'P0001',
          detail = format('%s in stock, %s of them reserved for orders', coalesce(v_level.on_hand, 0), coalesce(v_level.reserved, 0));
      end;
      v_result := jsonb_build_object(
        'variant_id', v_variant.id, 'sku', v_variant.sku, 'reason', v_reason, 'change', v_quantity,
        'on_hand_before', v_level.on_hand - v_quantity, 'on_hand', v_level.on_hand, 'reserved', v_level.reserved);

    else
      raise exception 'UNKNOWN_TOOL' using errcode = 'P0001';
  end case;
  return v_result;
end;
$$;

revoke execute on function public.assistant_write(text, text, jsonb) from public;
grant execute on function public.assistant_write(text, text, jsonb) to anon, authenticated;
