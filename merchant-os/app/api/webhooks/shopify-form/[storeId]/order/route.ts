import { after, NextResponse, type NextRequest } from "next/server";
import { reportSystemEvent } from "@/lib/data/system-events";
import { fetchVariant } from "@/lib/integrations/shopify-api";
import { clientHash, parseFormOrder, toStoreOrder, verifyProxySignature, type ShopifyVariant } from "@/lib/integrations/shopify-form";
import { loadShopifyApp, pushOrder, pushWaiting } from "@/lib/integrations/shopify-push";
import { syncProductsSoon } from "@/lib/integrations/shopify-products";
import type { Json } from "@/lib/supabase/database.types";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

// Order form on the Shopify product page → Merchant OS → Shopify.
// Shopify's app proxy forwards the form and signs it. The order is saved here
// before the shopper is told it arrived; Shopify gets it right after.
// Refusals the shopper can act on answer 200 with `error`: Shopify may replace
// the body of an error status with its own page.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (error: string, extra: object = {}) => NextResponse.json({ ok: false, error, ...extra });

export async function POST(request: NextRequest, { params }: { params: Promise<{ storeId: string }> }) {
  const { storeId } = await params;
  if (!uuid.test(storeId)) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  const admin = createSupabaseAdminClient();
  if (!admin) return refuse("unavailable");

  const [{ data: store }, app] = await Promise.all([admin.from("stores").select("id, name, organization_id, is_active").eq("id", storeId).maybeSingle(), loadShopifyApp(admin, storeId)]);
  if (!store || !app) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  const query = request.nextUrl.searchParams;
  if (!verifyProxySignature(query, app.clientSecret) || query.get("shop") !== app.shopDomain) {
    return NextResponse.json({ ok: false, error: "invalid_signature" }, { status: 401 });
  }
  if (!store.is_active) return refuse("unavailable");

  const raw = await request.text();
  if (raw.length > 10_000) return refuse("invalid");
  let body: unknown = null;
  try {
    body = JSON.parse(raw);
  } catch {
    // parseFormOrder refuses null
  }
  const parsed = parseFormOrder(body);
  if ("error" in parsed) return refuse(parsed.error, "fields" in parsed ? { fields: parsed.fields } : {});

  // If Shopify does not answer in time the order still goes through, at the catalogue price.
  let variant: ShopifyVariant | null = null;
  try {
    variant = await fetchVariant(app, parsed.order.variantId);
    if (!variant?.available) {
      // The same form sent again after it took the last piece: the order is here.
      const { data: earlier } = await admin.from("external_orders").select("id").eq("store_id", storeId).eq("external_id", parsed.order.ref).maybeSingle();
      return earlier ? NextResponse.json({ ok: true }) : refuse("sold_out");
    }
  } catch {
    variant = null;
  }

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  const order = toStoreOrder(parsed.order, variant, clientHash(ip, app.clientSecret));
  const { data, error } = await admin.rpc("place_storefront_order", { p_store_id: storeId, p_order: order as unknown as Json });
  if (error) {
    if (/TOO_MANY_ORDERS/.test(error.message)) return refuse("too_many");
    if (/OUT_OF_STOCK/.test(error.message)) return refuse("sold_out");
    await reportSystemEvent(admin, store.organization_id, "store_webhook", `Form order from ${store.name} not saved: ${error.message}`);
    return refuse("unavailable");
  }

  const saved = data as { id: string };
  syncProductsSoon(store.organization_id);
  after(async () => {
    await pushOrder(admin, app, store.organization_id, storeId, saved.id);
    await pushWaiting(admin, app, store.organization_id, storeId);
  });
  return NextResponse.json({ ok: true });
}
