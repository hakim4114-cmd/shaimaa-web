"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOrganization } from "@/lib/data/context";
import { mapDatabaseError, type AppErrorCode } from "@/lib/data/errors";
import { connectablePlatforms } from "@/lib/integrations/platforms";
import { checkShopifyApp, productScopes, ShopifyError } from "@/lib/integrations/shopify-api";
import { shopDomainPattern } from "@/lib/integrations/shopify-form";
import { syncProducts } from "@/lib/integrations/shopify-products";
import { cancelInShopify, loadShopifyApp, pushWaiting } from "@/lib/integrations/shopify-push";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  platform: z.enum(connectablePlatforms),
  url: z.string().trim().max(300).optional().default(""),
  // Shopify signs with a key it shows to the merchant; we generate the others.
  secret: z.string().trim().max(200).optional().default("")
});

/** Creates a store connection. A generated secret is returned once, to paste in the store. */
export async function createStoreConnection(input: unknown): Promise<{ id?: string; secret?: string; error?: AppErrorCode }> {
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) return { error: "INVALID_INPUT" };
  const { name, platform, url } = parsed.data;
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const pasted = platform === "shopify";
  const secret = pasted ? parsed.data.secret : randomBytes(24).toString("base64url");
  if (secret.length < 16) return { error: "SECRET_TOO_SHORT" };
  const { data, error } = await supabase.rpc("create_store_connection", {
    p_organization_id: organizationId,
    p_name: name,
    p_platform: platform,
    p_url: url,
    p_secret: secret
  });
  if (error || !data) return { error: mapDatabaseError(error) };
  revalidatePath("/settings");
  return { id: data.id, secret: pasted ? undefined : secret };
}

/** New secret: pasted (Shopify) or generated and returned once. */
export async function renewStoreSecret(storeId: string, pasted?: string): Promise<{ secret?: string; error?: AppErrorCode }> {
  if (!z.string().uuid().safeParse(storeId).success) return { error: "NOT_FOUND" };
  const { supabase, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const secret = pasted?.trim() || randomBytes(24).toString("base64url");
  const { error } = await supabase.rpc("set_store_secret", { p_store_id: storeId, p_secret: secret });
  if (error) return { error: mapDatabaseError(error) };
  return { secret: pasted?.trim() ? undefined : secret };
}

export async function setStoreActive(storeId: string, active: boolean): Promise<{ ok?: true; error?: AppErrorCode }> {
  if (!z.string().uuid().safeParse(storeId).success) return { error: "NOT_FOUND" };
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const { error, count } = await supabase.from("stores").update({ is_active: active }, { count: "exact" }).eq("organization_id", organizationId).eq("id", storeId);
  if (error) return { error: mapDatabaseError(error) };
  if (!count) return { error: "NOT_FOUND" };
  revalidatePath("/settings");
  return { ok: true };
}

const formSchema = z.object({
  storeId: z.string().uuid(),
  shopDomain: z.string().trim().toLowerCase().max(200).transform((v) => v.replace(/^https?:\/\//, "").replace(/\/.*$/, "")).pipe(z.string().regex(shopDomainPattern)),
  clientId: z.string().trim().min(16).max(200),
  clientSecret: z.string().trim().min(16).max(200)
});

/** Connects the product page order form: the keys are tried with Shopify before they are saved. */
export async function connectShopifyForm(input: unknown): Promise<{ ok?: true; missing?: string[]; error?: AppErrorCode }> {
  const parsed = formSchema.safeParse(input);
  if (!parsed.success) return { error: "SHOPIFY_FORM_INCOMPLETE" };
  const { storeId, ...app } = parsed.data;
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const { data: store } = await supabase.from("stores").select("id").eq("organization_id", organizationId).eq("id", storeId).eq("platform", "shopify").maybeSingle();
  if (!store) return { error: "NOT_FOUND" };
  try {
    const { missing } = await checkShopifyApp(app);
    if (missing.length) return { missing };
  } catch (error) {
    return { error: error instanceof ShopifyError && error.kind === "unavailable" ? "SHOPIFY_UNAVAILABLE" : "SHOPIFY_AUTH_FAILED" };
  }
  const { error } = await supabase.rpc("set_shopify_app", { p_store_id: storeId, p_shop_domain: app.shopDomain, p_client_id: app.clientId, p_client_secret: app.clientSecret });
  if (error) return { error: mapDatabaseError(error) };
  revalidatePath("/settings");
  return { ok: true };
}

/** Sends the orders that are saved here but not in Shopify yet, and the cancellations Shopify did not take. */
export async function resendToShopify(storeId: string): Promise<{ sent?: number; left?: number; error?: AppErrorCode }> {
  if (!z.string().uuid().safeParse(storeId).success) return { error: "NOT_FOUND" };
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const { data: store } = await supabase.from("stores").select("id").eq("organization_id", organizationId).eq("id", storeId).maybeSingle();
  const admin = createSupabaseAdminClient();
  if (!admin) return { error: "SERVICE_KEY_MISSING" };
  const app = store ? await loadShopifyApp(admin, storeId) : null;
  if (!app) return { error: "NOT_FOUND" };
  const result = await pushWaiting(admin, app, organizationId, storeId, { limit: 5, force: true });
  const cancels = await cancelInShopify(admin, app, organizationId, storeId, { force: true });
  revalidatePath("/settings");
  return { sent: result.sent + cancels.done, left: result.left + cancels.failed };
}

/** Turns the sending of products, prices and stock to Shopify on or off. */
export async function setProductSync(storeId: string, enabled: boolean): Promise<{ ok?: true; missing?: string[]; error?: AppErrorCode }> {
  if (!z.string().uuid().safeParse(storeId).success) return { error: "NOT_FOUND" };
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  if (enabled) {
    const { data: store } = await supabase.from("stores").select("id").eq("organization_id", organizationId).eq("id", storeId).maybeSingle();
    const admin = createSupabaseAdminClient();
    if (!admin) return { error: "SERVICE_KEY_MISSING" };
    const app = store ? await loadShopifyApp(admin, storeId) : null;
    if (!app) return { error: "NOT_FOUND" };
    try {
      const { missing } = await checkShopifyApp(app, productScopes);
      if (missing.length) return { missing };
    } catch (error) {
      return { error: error instanceof ShopifyError && error.kind === "unavailable" ? "SHOPIFY_UNAVAILABLE" : "SHOPIFY_AUTH_FAILED" };
    }
  }
  const { error } = await supabase.rpc("set_store_product_sync", { p_store_id: storeId, p_enabled: enabled });
  if (error) return { error: mapDatabaseError(error) };
  revalidatePath("/settings");
  return { ok: true };
}

/** Sends now everything that differs, products that failed included. */
export async function sendProductsNow(storeId: string): Promise<{ sent?: number; failed?: number; error?: AppErrorCode }> {
  if (!z.string().uuid().safeParse(storeId).success) return { error: "NOT_FOUND" };
  const { supabase, organizationId, can } = await requireOrganization();
  if (!can.overrideBlocklist) return { error: "FORBIDDEN" };
  const { data: store } = await supabase.from("stores").select("id").eq("organization_id", organizationId).eq("id", storeId).maybeSingle();
  const admin = createSupabaseAdminClient();
  if (!admin) return { error: "SERVICE_KEY_MISSING" };
  const app = store ? await loadShopifyApp(admin, storeId) : null;
  if (!app) return { error: "NOT_FOUND" };
  const result = await syncProducts(admin, app, organizationId, storeId, { force: true, limit: 15 });
  revalidatePath("/settings");
  return result;
}
