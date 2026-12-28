-- Merchant OS — an order not confirmed yet holds its pieces for 48 hours (1.28.3)
--
-- Before, it held them until someone cancelled it, so one false order could stop all
-- sales. After 48 hours the pieces are for sale again; the order itself does not change.
-- Confirming still reserves the stock and still refuses when there is not enough.
--
-- Replaces one function, app.shopify_wanted (last version: 20261228000400_shopify_products.sql).
-- No table, column or existing row changes. To go back, run
-- supabase/rollback/20261228000700_stock_hold.down.sql.

create or replace function app.shopify_wanted(p_store_id uuid)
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
        and d.created_at > now() - interval '48 hours'
      join public.order_items i on i.order_id = d.id
      where s2.id = p_store_id group by i.variant_id
    ) o on o.variant_id = v.id
    where s.id = p_store_id
  ) w;
$$;
