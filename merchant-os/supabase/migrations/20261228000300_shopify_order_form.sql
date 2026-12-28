-- Merchant OS — order form on the Shopify product page (1.26.0)
--
-- The shopper fills a short form on the product page. Shopify forwards it to
-- Merchant OS (app proxy, signed with the app's client secret). The order is
-- saved here first, through the same inbox as every store order, then created
-- in Shopify. If Shopify is down the order is kept and sent again later.
--
-- external_orders.external_id is "form:<key>", where the key is made once per
-- form: a double tap or a retry never creates two orders. The Shopify order
-- carries the same reference, so its own webhook is recognised as a duplicate.

-- Shown in Settings once the form is connected. Display only: members may edit
-- their store row, so the server never sends keys to this address; it uses the
-- one saved with the keys in shopify_apps.
alter table public.stores add column shop_domain text
  check (shop_domain is null or shop_domain ~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$');

create table public.shopify_apps (
  store_id uuid primary key references public.stores (id) on delete cascade,
  shop_domain text not null check (shop_domain ~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$'),
  client_id text not null check (char_length(client_id) between 16 and 200),
  client_secret text not null check (char_length(client_secret) between 16 and 200),
  updated_at timestamptz not null default now()
);
revoke all on public.shopify_apps from anon, authenticated;
alter table public.shopify_apps enable row level security;

create table public.shopify_order_pushes (
  external_order_id uuid primary key references public.external_orders (id) on delete cascade,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  store_id uuid not null references public.stores (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sent')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  shopify_order_id text,
  shopify_number text,
  last_error text not null default '' check (char_length(last_error) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index shopify_order_pushes_due_idx on public.shopify_order_pushes (store_id, next_attempt_at) where status = 'pending';
revoke all on public.shopify_order_pushes from anon, authenticated;
grant select on public.shopify_order_pushes to authenticated;
alter table public.shopify_order_pushes enable row level security;
create policy shopify_order_pushes_select on public.shopify_order_pushes for select to authenticated
  using (app.has_role(organization_id, '{owner,admin,operator}'));

-- Keys: owner/admin only, Shopify stores only.
create function public.set_shopify_app(p_store_id uuid, p_shop_domain text, p_client_id text, p_client_secret text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_store public.stores;
begin
  select * into v_store from public.stores where id = p_store_id;
  if not found then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  perform app.require_role(v_store.organization_id, array['owner', 'admin']::public.member_role[]);
  if v_store.platform <> 'shopify' or lower(btrim(coalesce(p_shop_domain, ''))) !~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$' then
    raise exception 'INVALID_INPUT' using errcode = 'P0001';
  end if;
  if char_length(btrim(coalesce(p_client_id, ''))) < 16 or char_length(btrim(coalesce(p_client_secret, ''))) < 16 then
    raise exception 'SECRET_TOO_SHORT' using errcode = 'P0001';
  end if;
  insert into public.shopify_apps (store_id, shop_domain, client_id, client_secret)
  values (p_store_id, lower(btrim(p_shop_domain)), btrim(p_client_id), btrim(p_client_secret))
  on conflict (store_id) do update
    set shop_domain = excluded.shop_domain, client_id = excluded.client_id, client_secret = excluded.client_secret, updated_at = now();
  update public.stores set shop_domain = lower(btrim(p_shop_domain)) where id = p_store_id;
end;
$$;

-- An order from the form. Same checks as any store order, plus limits on
-- repeated orders, then queued for Shopify.
create function public.place_storefront_order(p_store_id uuid, p_order jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_store public.stores;
  v_row public.external_orders;
  v_ref text := coalesce(p_order ->> 'external_id', '');
  v_phone text := coalesce(p_order #>> '{customer,phone}', '');
  v_client text := coalesce(p_order ->> 'client', '');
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

-- Takes one order to send. Only one caller gets it; it becomes due again later
-- if that caller dies. p_force lets the merchant retry without waiting.
create function public.claim_shopify_push(p_external_order_id uuid, p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_push public.shopify_order_pushes;
begin
  update public.shopify_order_pushes p
  set attempts = p.attempts + 1, updated_at = now(),
      next_attempt_at = now() + least(interval '2 minutes' * power(2, least(p.attempts, 8)), interval '6 hours')
  where p.external_order_id = p_external_order_id and p.status = 'pending'
    and (p.next_attempt_at <= now() or (p_force and p.updated_at < now() - interval '30 seconds'))
  returning * into v_push;
  if not found then
    return null;
  end if;
  return (select jsonb_build_object('attempts', v_push.attempts, 'order', e.payload,
            'number', (select o.order_number from public.orders o where o.id = e.order_id))
          from public.external_orders e where e.id = p_external_order_id);
end;
$$;

create function public.finish_shopify_push(p_external_order_id uuid, p_shopify_order_id text, p_shopify_number text, p_error text) returns void
language sql security definer set search_path = '' as $$
  update public.shopify_order_pushes
  set status = case when nullif(p_shopify_order_id, '') is null then status else 'sent' end,
      shopify_order_id = coalesce(nullif(p_shopify_order_id, ''), shopify_order_id),
      shopify_number = coalesce(nullif(p_shopify_number, ''), shopify_number),
      last_error = left(coalesce(p_error, ''), 500), updated_at = now()
  where external_order_id = p_external_order_id and status = 'pending';
$$;

revoke execute on function public.set_shopify_app(uuid, text, text, text) from public, anon;
grant execute on function public.set_shopify_app(uuid, text, text, text) to authenticated;
revoke execute on function public.place_storefront_order(uuid, jsonb), public.claim_shopify_push(uuid, boolean),
  public.finish_shopify_push(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.place_storefront_order(uuid, jsonb), public.claim_shopify_push(uuid, boolean),
  public.finish_shopify_push(uuid, text, text, text) to service_role;
