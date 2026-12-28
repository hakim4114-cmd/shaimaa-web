-- Merchant OS — an order cancelled here is cancelled in Shopify (1.28.0)
--
-- Same method as the sending of orders: no trigger. An order is due when it is
-- cancelled here and Shopify was not told yet. One caller takes it at a time, and
-- once done it is never taken again, so its pieces are never given back twice.

alter table public.shopify_order_pushes
  add column cancel_status text not null default 'none' check (cancel_status in ('none', 'done')),
  add column cancel_attempts integer not null default 0,
  add column cancel_next_at timestamptz not null default now(),
  add column cancel_error text not null default '' check (char_length(cancel_error) <= 500),
  drop constraint shopify_order_pushes_status_check,
  -- skipped: cancelled here before Shopify ever received it.
  add constraint shopify_order_pushes_status_check check (status in ('pending', 'sent', 'skipped'));

-- Its own line in Problems, with its own explanation.
alter table public.system_events drop constraint system_events_source_check,
  add constraint system_events_source_check check (source in ('sendit_webhook', 'store_webhook', 'auto_ship', 'sendit_api', 'shopify_cancel', 'other'));

-- Orders cancelled here that Shopify was not told about.
create function app.shopify_cancels_due(p_store_id uuid) returns setof uuid
language sql stable set search_path = '' as $$
  select p.external_order_id
  from public.shopify_order_pushes p
  join public.external_orders e on e.id = p.external_order_id
  join public.orders o on o.id = e.order_id and o.status = 'cancelled'
  where p.store_id = p_store_id and p.cancel_status = 'none';
$$;

-- Same function as 1.26.0, plus one rule: a cancelled order is not sent.
create or replace function public.claim_shopify_push(p_external_order_id uuid, p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_push public.shopify_order_pushes;
begin
  update public.shopify_order_pushes p
  set attempts = p.attempts + 1, updated_at = now(),
      next_attempt_at = now() + least(interval '2 minutes' * power(2, least(p.attempts, 8)), interval '6 hours')
  where p.external_order_id = p_external_order_id and p.status = 'pending'
    and (p.next_attempt_at <= now() or (p_force and p.updated_at < now() - interval '30 seconds'))
    and not exists (select 1 from public.external_orders e join public.orders o on o.id = e.order_id
                    where e.id = p.external_order_id and o.status = 'cancelled')
  returning * into v_push;
  if not found then
    return null;
  end if;
  return (select jsonb_build_object('attempts', v_push.attempts, 'order', e.payload,
            'number', (select o.order_number from public.orders o where o.id = e.order_id))
          from public.external_orders e where e.id = p_external_order_id);
end;
$$;

-- Takes one order to cancel in Shopify. p_external_order_id: that one only.
-- p_skip: orders already tried in this run. p_force: without waiting.
create function public.claim_shopify_cancel(p_store_id uuid, p_external_order_id uuid default null, p_force boolean default false, p_skip uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_push public.shopify_order_pushes;
begin
  -- Never sent: there is nothing to cancel there.
  update public.shopify_order_pushes p
  set status = 'skipped', cancel_status = 'done', updated_at = now()
  where p.external_order_id in (select app.shopify_cancels_due(p_store_id)) and p.status = 'pending' and p.attempts = 0;

  update public.shopify_order_pushes p
  set cancel_attempts = p.cancel_attempts + 1, updated_at = now(),
      cancel_next_at = now() + least(interval '2 minutes' * power(2, least(p.cancel_attempts, 8)), interval '6 hours')
  where p.external_order_id = (
      select q.external_order_id from public.shopify_order_pushes q
      where q.external_order_id in (select app.shopify_cancels_due(p_store_id))
        and (p_external_order_id is null or q.external_order_id = p_external_order_id)
        and not (q.external_order_id = any (p_skip))
        -- Its creation may still be on the way to Shopify: wait for the answer.
        and (q.status = 'sent' or q.updated_at < now() - interval '2 minutes')
        and (q.cancel_next_at <= now() or (p_force and q.updated_at < now() - interval '30 seconds'))
      order by q.cancel_next_at limit 1 for update skip locked)
    and p.cancel_status = 'none'
  returning * into v_push;
  if not found then
    return null;
  end if;
  return (select jsonb_build_object('external_order_id', e.id, 'external_id', e.external_id, 'shopify_order_id', v_push.shopify_order_id,
            'shopify_number', v_push.shopify_number, 'order_id', o.id, 'number', o.order_number)
          from public.external_orders e join public.orders o on o.id = e.order_id where e.id = v_push.external_order_id);
end;
$$;

create function public.finish_shopify_cancel(p_external_order_id uuid, p_error text) returns void
language sql security definer set search_path = '' as $$
  update public.shopify_order_pushes
  set cancel_status = case when coalesce(p_error, '') = '' then 'done' else cancel_status end,
      status = case when coalesce(p_error, '') = '' and status = 'pending' then 'skipped' else status end,
      cancel_error = left(coalesce(p_error, ''), 500), updated_at = now()
  where external_order_id = p_external_order_id and cancel_status = 'none';
$$;

-- For Settings: orders to create plus orders to cancel in Shopify, per store.
create function public.shopify_orders_waiting(p_organization_id uuid) returns table (store_id uuid, waiting integer)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_organization_id, array['owner', 'admin', 'operator']::public.member_role[]);
  return query
    select s.id, ((select count(*) from public.shopify_order_pushes p
                   where p.store_id = s.id and p.status = 'pending' and p.external_order_id not in (select app.shopify_cancels_due(s.id)))
                + (select count(*) from app.shopify_cancels_due(s.id)))::integer
    from public.stores s where s.organization_id = p_organization_id;
end;
$$;

revoke execute on function app.shopify_cancels_due(uuid) from public, anon, authenticated;
revoke execute on function public.claim_shopify_cancel(uuid, uuid, boolean, uuid[]), public.finish_shopify_cancel(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_shopify_cancel(uuid, uuid, boolean, uuid[]), public.finish_shopify_cancel(uuid, text) to service_role;
revoke execute on function public.shopify_orders_waiting(uuid) from public, anon;
grant execute on function public.shopify_orders_waiting(uuid) to authenticated;
