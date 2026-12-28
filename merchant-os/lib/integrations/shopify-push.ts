import "server-only";
import { reportSystemEvent } from "@/lib/data/system-events";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { ShopifyError, cancelOrder, cancelledAmong, createOrder, findOrder, orderState, type ShopifyApp } from "./shopify-api";
import { orderCreateVariables } from "./shopify-form";

type Admin = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;
type Claimed = { attempts: number; number: string | null; order: Parameters<typeof orderCreateVariables>[0] };

export async function loadShopifyApp(admin: Admin, storeId: string): Promise<ShopifyApp | null> {
  const { data } = await admin.from("shopify_apps").select("shop_domain, client_id, client_secret, stores(sync_products)").eq("store_id", storeId).maybeSingle();
  return data ? { shopDomain: data.shop_domain, clientId: data.client_id, clientSecret: data.client_secret, sendsStock: data.stores?.sync_products ?? false } : null;
}

/** Creates one saved order in Shopify. Never throws: the order is already safe here, and a failure is sent again later. */
export async function pushOrder(admin: Admin, app: ShopifyApp, organizationId: string, storeId: string, externalOrderId: string, force = false): Promise<boolean> {
  const { data } = await admin.rpc("claim_shopify_push", { p_external_order_id: externalOrderId, p_force: force });
  const claimed = data as unknown as Claimed | null;
  if (!claimed) return false;
  try {
    const existing = claimed.attempts > 1 ? await findOrder(app, claimed.order.external_id) : null;
    const created = existing ?? (await createOrder(app, orderCreateVariables(claimed.order, claimed.number, app.sendsStock)));
    await admin.rpc("finish_shopify_push", { p_external_order_id: externalOrderId, p_shopify_order_id: created.id, p_shopify_number: created.name, p_error: "" });
    // Cancelled here while it was on its way.
    await cancelInShopify(admin, app, organizationId, storeId, { only: externalOrderId });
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
  for (const row of data ?? []) if (await pushOrder(admin, app, organizationId, storeId, row.external_order_id, force)) sent++;
  const { count } = await admin.from("shopify_order_pushes").select("external_order_id", { count: "exact", head: true }).eq("store_id", storeId).eq("status", "pending");
  return { sent, left: count ?? 0 };
}

/** Cancels here the orders cancelled in Shopify; one with a parcel is left alone and told to the owner. Never throws. */
export async function cancelledInShopify(admin: Admin, app: ShopifyApp, organizationId: string, storeId: string): Promise<void> {
  try {
    const { data } = await admin.rpc("shopify_open_orders", { p_store_id: storeId });
    const open = data ?? [];
    if (!open.length) return;
    const cancelled = new Set(await cancelledAmong(app, open.map((o) => o.shopify_order_id)));
    for (const order of open) if (cancelled.has(order.shopify_order_id)) await admin.rpc("cancelled_in_shopify", { p_store_id: storeId, p_external_order_id: order.external_order_id });
  } catch (error) {
    // No answer: asked again when the next page opens.
    if (error instanceof ShopifyError && error.kind === "unavailable") return;
    await reportSystemEvent(admin, organizationId, "other", `Could not read cancelled orders from Shopify: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

type ClaimedCancel = { external_order_id: string; external_id: string; shopify_order_id: string | null; shopify_number: string | null; order_id: string; number: string };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Cancels in Shopify the orders cancelled here. Never throws. Shopify is asked for the order's state first and
 * after, so an order is cancelled, and its pieces given back, once; a failure goes to Problems and is tried again.
 */
export async function cancelInShopify(
  admin: Admin,
  app: ShopifyApp,
  organizationId: string,
  storeId: string,
  { only, force = false, limit = 5, waitMs = 1500 }: { only?: string; force?: boolean; limit?: number; waitMs?: number } = {}
): Promise<{ done: number; failed: number }> {
  const tried: string[] = [];
  let done = 0;
  for (let i = 0; i < limit; i++) {
    const { data } = await admin.rpc("claim_shopify_cancel", { p_store_id: storeId, p_external_order_id: only, p_force: force, p_skip: tried });
    const claimed = data as unknown as ClaimedCancel | null;
    if (!claimed) break;
    tried.push(claimed.external_order_id);
    try {
      const id = claimed.shopify_order_id ?? (await findOrder(app, claimed.external_id))?.id;
      if (id && (await orderState(app, id)) === "open") {
        await cancelOrder(app, id, `Merchant OS ${claimed.number}`);
        // Shopify cancels in the background: "accepted" is not "cancelled".
        let state = await orderState(app, id);
        for (let check = 0; state === "open" && check < 5; check++) {
          await pause(waitMs);
          state = await orderState(app, id);
        }
        if (state === "open") throw new Error("Shopify accepted the cancellation but the order is still open");
      }
      await admin.rpc("finish_shopify_cancel", { p_external_order_id: claimed.external_order_id, p_error: "" });
      done++;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      await admin.rpc("finish_shopify_cancel", { p_external_order_id: claimed.external_order_id, p_error: message });
      await reportSystemEvent(admin, organizationId, "shopify_cancel", `Cancelled here but not in Shopify ${claimed.shopify_number ?? ""}: ${message}`, {}, claimed.order_id);
    }
  }
  return { done, failed: tried.length - done };
}
