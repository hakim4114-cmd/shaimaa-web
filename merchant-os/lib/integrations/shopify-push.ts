import "server-only";
import { reportSystemEvent } from "@/lib/data/system-events";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createOrder, findOrder, type ShopifyApp } from "./shopify-api";
import { orderCreateVariables } from "./shopify-form";

type Admin = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;
type Claimed = { attempts: number; number: string | null; order: Parameters<typeof orderCreateVariables>[0] };

export async function loadShopifyApp(admin: Admin, storeId: string): Promise<ShopifyApp | null> {
  const { data } = await admin.from("shopify_apps").select("shop_domain, client_id, client_secret, stores(sync_products)").eq("store_id", storeId).maybeSingle();
  return data ? { shopDomain: data.shop_domain, clientId: data.client_id, clientSecret: data.client_secret, sendsStock: data.stores?.sync_products ?? false } : null;
}

/** Creates one saved order in Shopify. Never throws: the order is already safe here, and a failure is sent again later. */
export async function pushOrder(admin: Admin, app: ShopifyApp, organizationId: string, externalOrderId: string, force = false): Promise<boolean> {
  const { data } = await admin.rpc("claim_shopify_push", { p_external_order_id: externalOrderId, p_force: force });
  const claimed = data as unknown as Claimed | null;
  if (!claimed) return false;
  try {
    const existing = claimed.attempts > 1 ? await findOrder(app, claimed.order.external_id) : null;
    const created = existing ?? (await createOrder(app, orderCreateVariables(claimed.order, claimed.number, app.sendsStock)));
    await admin.rpc("finish_shopify_push", { p_external_order_id: externalOrderId, p_shopify_order_id: created.id, p_shopify_number: created.name, p_error: "" });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    await admin.rpc("finish_shopify_push", { p_external_order_id: externalOrderId, p_shopify_order_id: "", p_shopify_number: "", p_error: message });
    await reportSystemEvent(admin, organizationId, "store_webhook", `Order saved here but not in Shopify: ${message}`);
    return false;
  }
}

/** Sends the orders still waiting, oldest first. */
export async function pushWaiting(admin: Admin, app: ShopifyApp, organizationId: string, storeId: string, { limit = 3, force = false } = {}): Promise<{ sent: number; left: number }> {
  let query = admin.from("shopify_order_pushes").select("external_order_id").eq("store_id", storeId).eq("status", "pending");
  if (!force) query = query.lte("next_attempt_at", new Date().toISOString());
  const { data } = await query.order("created_at").limit(limit);
  let sent = 0;
  for (const row of data ?? []) if (await pushOrder(admin, app, organizationId, row.external_order_id, force)) sent++;
  const { count } = await admin.from("shopify_order_pushes").select("external_order_id", { count: "exact", head: true }).eq("store_id", storeId).eq("status", "pending");
  return { sent, left: count ?? 0 };
}
