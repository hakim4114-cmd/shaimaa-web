-- Merchant OS — products, prices and stock sent to Shopify (1.27.0)
--
-- Merchant OS is the only place where price and stock change. There are no
-- triggers: each variant keeps what Shopify was last told, and a product is due
-- when that differs from what is true here. Confirming orders therefore takes no
-- new locks, and a missed call is caught by the next one.
--
-- Stock sent = available (on hand - reserved) at the default location, minus the
-- pieces of orders not confirmed yet, never below zero, and zero for anything not
-- active here. Stock is reserved at confirmation only, so without the unconfirmed
-- orders the last piece could be sold twice before the merchant calls.

alter table public.stores add column sync_products boolean not null default false;

-- One row per product sent (or being sent) to one store.
create table public.shopify_product_syncs (
  store_id uuid not null references public.stores (id) on delete cascade,
  product_id uuid not null,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  shopify_product_id text,
  attempts integer not null default 0,
  locked_until timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  last_error text not null default '' check (char_length(last_error) <= 500),
  updated_at timestamptz not null default now(),
  primary key (store_id, product_id),
  foreign key (product_id, organization_id) references public.products (id, organization_id) on delete cascade
);

-- One row per variant that exists in Shopify, with what Shopify was last told.
create table public.shopify_variant_links (
  store_id uuid not null references public.stores (id) on delete cascade,
  variant_id uuid not null,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  shopify_variant_id text not null,
  inventory_item_id text not null,
  sent_sku text,
  sent_price_cents bigint,
  sent_quantity integer,
  updated_at timestamptz not null default now(),
  primary key (store_id, variant_id),
  unique (store_id, shopify_variant_id),
  foreign key (variant_id, organization_id) references public.product_variants (id, organization_id) on delete cascade
);

revoke all on public.shopify_product_syncs, public.shopify_variant_links from anon, authenticated;
grant select on public.shopify_product_syncs, public.shopify_variant_links to authenticated;
alter table public.shopify_product_syncs enable row level security;
alter table public.shopify_variant_links enable row level security;
create policy shopify_product_syncs_select on public.shopify_product_syncs for select to authenticated
  using (app.has_role(organization_id, '{owner,admin,operator}'));
create policy shopify_variant_links_select on public.shopify_variant_links for select to authenticated
  using (app.has_role(organization_id, '{owner,admin,operator}'));

-- What Shopify should show for every variant of a store's business, next to what it was told.
create function app.shopify_wanted(p_store_id uuid)
returns table (product_id uuid, variant_id uuid, live boolean, quantity integer, linked boolean, due boolean)
language sql stable set search_path = '' as $$
  select w.product_id, w.variant_id, w.live, w.quantity, w.shopify_variant_id is not null,
    case when w.shopify_variant_id is null then w.live
         else w.sent_quantity is distinct from w.quantity
           or (w.live and (w.sent_price_cents is distinct from w.price_cents or w.sent_sku is distinct from w.sku)) end
  from (
    select v.product_id, v.id as variant_id, v.sku, v.price_cents,
      p.status = 'active' and v.status = 'active' as live,
      case when p.status = 'active' and v.status = 'active' then greatest(coalesce((
        select l.available from public.inventory_levels l
        join public.inventory_locations loc on loc.id = l.location_id and loc.is_default
        where l.variant_id = v.id), 0) - coalesce(o.pieces, 0), 0) else 0 end as quantity,
      k.shopify_variant_id, k.sent_sku, k.sent_price_cents, k.sent_quantity
    from public.stores s
    join public.products p on p.organization_id = s.organization_id
    join public.product_variants v on v.product_id = p.id
    left join public.shopify_variant_links k on k.store_id = s.id and k.variant_id = v.id
    left join (
      select i.variant_id, sum(i.quantity)::integer as pieces
      from public.stores s2
      join public.orders d on d.organization_id = s2.organization_id and d.status in ('new', 'confirmation_pending')
      join public.order_items i on i.order_id = d.id
      where s2.id = p_store_id group by i.variant_id
    ) o on o.variant_id = v.id
    where s.id = p_store_id
  ) w;
$$;

-- On or off, owner/admin only, once the store's app is connected.
create function public.set_store_product_sync(p_store_id uuid, p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_store public.stores;
begin
  select * into v_store from public.stores where id = p_store_id;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  perform app.require_role(v_store.organization_id, array['owner', 'admin']::public.member_role[]);
  if p_enabled and not exists (select 1 from public.shopify_apps a where a.store_id = p_store_id) then
    raise exception 'INVALID_INPUT' using errcode = 'P0001';
  end if;
  update public.stores set sync_products = coalesce(p_enabled, false) where id = p_store_id;
  -- Turned on again: Shopify may have changed meanwhile, so everything is sent anew.
  if p_enabled and not v_store.sync_products then
    update public.shopify_variant_links set sent_sku = null, sent_price_cents = null, sent_quantity = null where store_id = p_store_id;
    update public.shopify_product_syncs set next_attempt_at = now(), attempts = 0 where store_id = p_store_id;
  end if;
end;
$$;

-- Takes one product to send. Only one caller gets it. It is free again after
-- three minutes if that caller dies. p_skip: products already tried in this run.
create function public.claim_shopify_product(p_store_id uuid, p_force boolean default false, p_skip uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_store public.stores;
  v_candidate uuid;
  v_sync public.shopify_product_syncs;
begin
  select * into v_store from public.stores where id = p_store_id and is_active and sync_products;
  if not found then
    return null;
  end if;
  for v_candidate in
    select w.product_id from app.shopify_wanted(p_store_id) w
    left join public.shopify_product_syncs y on y.store_id = p_store_id and y.product_id = w.product_id
    where w.due and not (w.product_id = any (p_skip))
      and (y.product_id is null or (y.locked_until <= now() and (p_force or y.next_attempt_at <= now())))
    group by w.product_id, y.next_attempt_at
    order by y.next_attempt_at nulls first limit 20
  loop
    insert into public.shopify_product_syncs as y (store_id, product_id, organization_id, locked_until)
    values (p_store_id, v_candidate, v_store.organization_id, now() + interval '3 minutes')
    on conflict (store_id, product_id) do update
      set locked_until = excluded.locked_until, updated_at = now() where y.locked_until <= now()
    returning * into v_sync;
    if found then
      -- Read after the claim, in a new snapshot, so the figures are the latest.
      return (
        select jsonb_build_object('product_id', p.id, 'name', p.name, 'description', p.description, 'options', p.options,
          'shopify_product_id', v_sync.shopify_product_id,
          'variants', (select jsonb_agg(jsonb_build_object(
              'variant_id', v.id, 'sku', v.sku, 'title', v.title, 'option_values', v.option_values, 'price_cents', v.price_cents,
              'live', w.live, 'quantity', w.quantity,
              'shopify_variant_id', k.shopify_variant_id, 'inventory_item_id', k.inventory_item_id) order by v.created_at, v.sku)
            from app.shopify_wanted(p_store_id) w
            join public.product_variants v on v.id = w.variant_id
            left join public.shopify_variant_links k on k.store_id = p_store_id and k.variant_id = v.id
            where w.product_id = p.id and (w.live or w.linked)))
        from public.products p where p.id = v_candidate);
    end if;
  end loop;
  return null;
end;
$$;

-- Records what Shopify accepted. p_variants: [{variant_id, shopify_variant_id,
-- inventory_item_id, sku, price_cents, quantity}], the last three null when not sent.
create function public.finish_shopify_product(p_store_id uuid, p_product_id uuid, p_shopify_product_id text, p_variants jsonb, p_error text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
begin
  update public.shopify_product_syncs
  set shopify_product_id = coalesce(nullif(p_shopify_product_id, ''), shopify_product_id),
      attempts = case when coalesce(p_error, '') = '' then 0 else attempts + 1 end,
      next_attempt_at = case when coalesce(p_error, '') = '' then now()
        else now() + least(interval '2 minutes' * power(2, least(attempts, 8)), interval '6 hours') end,
      last_error = left(coalesce(p_error, ''), 500), locked_until = now(), updated_at = now()
  where store_id = p_store_id and product_id = p_product_id
  returning organization_id into v_org;
  if v_org is null then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  insert into public.shopify_variant_links as k (store_id, variant_id, organization_id, shopify_variant_id, inventory_item_id, sent_sku, sent_price_cents, sent_quantity)
  select p_store_id, v.id, v_org, x ->> 'shopify_variant_id', x ->> 'inventory_item_id', x ->> 'sku', (x ->> 'price_cents')::bigint, (x ->> 'quantity')::integer
  from jsonb_array_elements(coalesce(p_variants, '[]'::jsonb)) x
  join public.product_variants v on v.id = (x ->> 'variant_id')::uuid and v.product_id = p_product_id
  on conflict (store_id, variant_id) do update
    set shopify_variant_id = excluded.shopify_variant_id, inventory_item_id = excluded.inventory_item_id,
        sent_sku = excluded.sent_sku, sent_price_cents = excluded.sent_price_cents, sent_quantity = excluded.sent_quantity, updated_at = now();
end;
$$;

-- For Settings: how many products are in Shopify, how many wait, and why.
create function public.shopify_sync_status(p_store_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_org uuid;
begin
  select organization_id into v_org from public.stores where id = p_store_id;
  if v_org is null then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  perform app.require_role(v_org, array['owner', 'admin']::public.member_role[]);
  return jsonb_build_object(
    'sent', (select count(*) from public.shopify_product_syncs y where y.store_id = p_store_id and y.shopify_product_id is not null),
    'waiting', (select count(distinct w.product_id) from app.shopify_wanted(p_store_id) w where w.due),
    'errors', (select coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'error', y.last_error) order by y.updated_at desc), '[]'::jsonb)
      from public.shopify_product_syncs y join public.products p on p.id = y.product_id
      where y.store_id = p_store_id and y.last_error <> ''));
end;
$$;

-- Same function as 1.26.0, plus one check: once Merchant OS holds the stock, the
-- form is refused when there is not enough, whatever Shopify shows at that moment.
create or replace function public.place_storefront_order(p_store_id uuid, p_order jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_store public.stores;
  v_row public.external_orders;
  v_ref text := coalesce(p_order ->> 'external_id', '');
  v_phone text := coalesce(p_order #>> '{customer,phone}', '');
  v_client text := coalesce(p_order ->> 'client', '');
  v_left integer;
begin
  -- The lock makes two taps wait for each other, so the limits and the duplicate check hold.
  select * into v_store from public.stores where id = p_store_id for update;
  if not found then
    raise exception 'STORE_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_ref !~ '^form:[A-Za-z0-9-]{16,64}$' then
    raise exception 'EXTERNAL_ID_REQUIRED' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.external_orders e where e.store_id = p_store_id and e.external_id = v_ref) then
    if (select count(*) from public.external_orders e
        where e.store_id = p_store_id and e.external_id like 'form:%' and e.received_at > now() - interval '1 hour'
          and e.payload #>> '{customer,phone}' = v_phone) >= 3
      -- Moroccan mobile networks put many shoppers behind one address: keep this limit wide.
      or (v_client <> '' and (select count(*) from public.external_orders e
        where e.store_id = p_store_id and e.external_id like 'form:%' and e.received_at > now() - interval '1 hour'
          and e.payload ->> 'client' = v_client) >= 20) then
      raise exception 'TOO_MANY_ORDERS' using errcode = 'P0001';
    end if;
    if v_store.sync_products then
      select min(w.quantity) into v_left
      from (select lower(btrim(i ->> 'sku')) as sku, sum(greatest(coalesce((i ->> 'quantity')::integer, 1), 1)) as wanted
            from jsonb_array_elements(p_order -> 'items') i group by 1) line
      join public.product_variants v on v.organization_id = v_store.organization_id and lower(v.sku) = line.sku
      join app.shopify_wanted(p_store_id) w on w.variant_id = v.id
      where w.quantity < line.wanted;
      if v_left is not null then
        raise exception 'OUT_OF_STOCK' using errcode = 'P0001', detail = v_left::text;
      end if;
    end if;
  end if;

  v_row := app.import_store_order(v_store, p_order);

  -- A blocked customer is kept in the inbox for the merchant, not sent to Shopify.
  if v_row.reason is distinct from 'customer_blocked' and v_row.status <> 'ignored' then
    insert into public.shopify_order_pushes (external_order_id, organization_id, store_id)
    values (v_row.id, v_row.organization_id, p_store_id)
    on conflict (external_order_id) do nothing;
  end if;
  return jsonb_build_object('id', v_row.id, 'status', v_row.status, 'reason', v_row.reason);
end;
$$;

revoke execute on function app.shopify_wanted(uuid) from public, anon, authenticated;
revoke execute on function public.set_store_product_sync(uuid, boolean), public.shopify_sync_status(uuid) from public, anon;
grant execute on function public.set_store_product_sync(uuid, boolean), public.shopify_sync_status(uuid) to authenticated;
revoke execute on function public.claim_shopify_product(uuid, boolean, uuid[]), public.finish_shopify_product(uuid, uuid, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.claim_shopify_product(uuid, boolean, uuid[]), public.finish_shopify_product(uuid, uuid, text, jsonb, text) to service_role;
