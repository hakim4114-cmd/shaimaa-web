import "server-only";
import { shipsLater } from "@/lib/orders/delivery-day";
import { businessDay } from "@/lib/datetime";
import type { AppErrorCode } from "@/lib/data/errors";
import { mapDatabaseError } from "@/lib/data/errors";
import type { requireOrganization } from "@/lib/data/context";
import { getOrder, type OrderDetail } from "@/lib/data/orders";
import { reportSystemEvent } from "@/lib/data/system-events";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getOzonProvider, getSenditProvider, type OzonProvider, type SenditProvider } from "@/lib/data/shipping";
import type { Json } from "@/lib/supabase/database.types";
import { SenditError, createDelivery, deleteDelivery, searchDistricts, type SenditKeys } from "./sendit";
import { buildDeliveryPayload, pickDistrictForCity } from "./sendit-core";
import { loadSenditKeys } from "./sendit-keys";
import { OzonError, addOzonParcel, ozonCities } from "./ozon";
import { pickOzonCity, type OzonKeys } from "./ozon-core";
import { loadOzonKeys } from "./ozon-keys";

type Ctx = Awaited<ReturnType<typeof requireOrganization>>;
export type District = { id: string; name: string; feeCents: number };
export type ShipOutcome = { code?: string; error?: AppErrorCode; detail?: string };

/**
 * True while a parcel for this order may exist at Sendit without us knowing its code. The owner looks there,
 * then marks the problem as handled, which allows sending again.
 */
async function parcelInDoubt(organizationId: string, orderId: string): Promise<boolean> {
  const admin = createSupabaseAdminClient();
  if (!admin) return false;
  const { data, error } = await admin
    .from("system_events")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("order_id", orderId)
    .eq("source", "sendit_api")
    .eq("details->>explain", "parcel_unsure")
    .is("resolved_at", null)
    .limit(1);
  // Not knowing is a doubt too: a second parcel costs more than a wait.
  return !!error || (data ?? []).length > 0;
}

async function reportDoubt(organizationId: string, order: OrderDetail, code = "") {
  const admin = createSupabaseAdminClient();
  if (admin) await reportSystemEvent(admin, organizationId, "sendit_api", `A parcel ${code ? `${code} ` : ""}may exist at Sendit for ${order.orderNumber}`, { explain: "parcel_unsure" }, order.id);
}

/**
 * Creates the Sendit parcel for a confirmed order and registers it. Shared by
 * the manual "Ship with Sendit" button and automatic sending on confirmation.
 * The district chosen is remembered for the order's city.
 */
export async function shipOrder(ctx: Ctx, provider: SenditProvider, keys: SenditKeys, order: OrderDetail, district: District): Promise<ShipOutcome> {
  const { supabase, organizationId } = ctx;
  if (!order.contact) return { error: "NOT_FOUND" };
  if (!["confirmed", "preparing", "ready_to_ship"].includes(order.status)) return { error: "ORDER_NOT_SHIPPABLE" };

  if (await parcelInDoubt(organizationId, order.id)) return { error: "SENDIT_PARCEL_UNSURE" };

  // Exchange replacement: tell Sendit which parcel to bring back.
  const { data: link } = await supabase.from("orders").select("exchange_of_order_id").eq("id", order.id).maybeSingle();
  let exchangeOfCode: string | null = null;
  if (link?.exchange_of_order_id) {
    const { data: original } = await supabase
      .from("shipments")
      .select("tracking_number")
      .eq("order_id", link.exchange_of_order_id)
      .eq("provider_id", provider.id)
      .neq("status", "cancelled")
      .maybeSingle();
    exchangeOfCode = original?.tracking_number ?? null;
  }

  const payload = buildDeliveryPayload(
    {
      orderNumber: order.orderNumber,
      fullName: order.contact.fullName,
      phone: order.contact.phone,
      address: [order.contact.address, order.city].filter(Boolean).join(", "),
      codAmountCents: order.codAmountCents,
      notes: order.notes,
      items: order.items
    },
    Number(district.id),
    provider.settings,
    exchangeOfCode
  );

  let parcel: Awaited<ReturnType<typeof createDelivery>>;
  try {
    parcel = await createDelivery(keys, payload);
  } catch (error) {
    if (error instanceof SenditError && error.code === "SENDIT_PARCEL_UNSURE") await reportDoubt(organizationId, order);
    return error instanceof SenditError ? { error: error.code, detail: error.detail } : { error: "UNKNOWN" };
  }

  const { error } = await supabase.rpc("register_carrier_shipment", {
    p_order_id: order.id,
    p_provider_id: provider.id,
    p_tracking_number: parcel.code,
    p_shipping_cost_cents: parcel.feeCents || district.feeCents,
    p_carrier: { district_id: district.id, district_name: district.name, status: parcel.status } as unknown as Json
  });
  if (error) {
    // Do not leave a parcel at Sendit that the app does not know about.
    try {
      await deleteDelivery(keys, parcel.code);
    } catch {
      await reportDoubt(organizationId, order, parcel.code);
      return { error: "SENDIT_PARCEL_UNSURE", detail: parcel.code };
    }
    return { error: mapDatabaseError(error) };
  }

  if (order.cityId !== null) {
    await supabase.from("carrier_city_districts").upsert(
      { provider_id: provider.id, city_id: order.cityId, organization_id: organizationId, district_id: district.id, district_name: district.name.slice(0, 160), updated_at: new Date().toISOString() },
      { onConflict: "provider_id,city_id" }
    );
  }
  return { code: parcel.code };
}

/**
 * Creates the Ozon Express parcel for a confirmed order and registers it.
 * Ozon has no API to delete a parcel that we know of, so if registering
 * fails after Ozon accepted it, the tracking number is reported in the error
 * for the merchant to cancel it on Ozon's side.
 */
export async function shipOrderWithOzon(ctx: Ctx, provider: OzonProvider, keys: OzonKeys, order: OrderDetail, city: { id: string; name: string; feeCents: number }): Promise<ShipOutcome> {
  const { supabase, organizationId } = ctx;
  if (!order.contact) return { error: "NOT_FOUND" };
  if (!["confirmed", "preparing", "ready_to_ship"].includes(order.status)) return { error: "ORDER_NOT_SHIPPABLE" };

  let parcel: Awaited<ReturnType<typeof addOzonParcel>>;
  try {
    parcel = await addOzonParcel(
      keys,
      { fullName: order.contact.fullName, phone: order.contact.phone, address: [order.contact.address, order.city].filter(Boolean).join(", "), codAmountCents: order.codAmountCents },
      city.id
    );
  } catch (error) {
    return error instanceof OzonError ? { error: error.code, detail: error.detail } : { error: "UNKNOWN" };
  }

  const { error } = await supabase.rpc("register_carrier_shipment", {
    p_order_id: order.id,
    p_provider_id: provider.id,
    p_tracking_number: parcel.trackingNumber,
    p_shipping_cost_cents: parcel.feeCents || city.feeCents,
    p_carrier: { district_id: city.id, district_name: parcel.cityName || city.name } as unknown as Json
  });
  if (error) return { error: mapDatabaseError(error), detail: `Ozon ${parcel.trackingNumber}` };

  if (order.cityId !== null) {
    await supabase.from("carrier_city_districts").upsert(
      { provider_id: provider.id, city_id: order.cityId, organization_id: organizationId, district_id: city.id, district_name: city.name.slice(0, 160), updated_at: new Date().toISOString() },
      { onConflict: "provider_id,city_id" }
    );
  }
  return { code: parcel.trackingNumber };
}

export type AutoShipResult =
  | { status: "off" }
  | { status: "shipped"; code: string; district: string; carrier: "sendit" | "ozon" }
  | { status: "skipped"; reason: "district_unknown" | "no_keys" | "not_allowed" | "scheduled" }
  | { status: "failed"; error: AppErrorCode; detail?: string };

/**
 * After a confirmation: sends the parcel with the carrier the merchant chose
 * for automatic sending (at most one), when the destination is certain.
 */
export async function autoShipAfterConfirmation(ctx: Ctx, orderId: string): Promise<AutoShipResult> {
  const { supabase, organizationId, can } = ctx;
  const [sendit, ozon] = await Promise.all([getSenditProvider(supabase, organizationId), getOzonProvider(supabase, organizationId)]);
  const useOzon = !!ozon && ozon.isActive && ozon.settings.autoShip;
  const useSendit = !useOzon && !!sendit && sendit.isActive && sendit.settings.autoShip;
  if (!useOzon && !useSendit) return { status: "off" };
  if (!can.prepareOrders || !can.seeContacts) return { status: "skipped", reason: "not_allowed" };
  const order = await getOrder(supabase, organizationId, orderId, { withContacts: true, withCalls: false });
  if (!order || order.status !== "confirmed") return { status: "off" };
  // The customer asked for a later day: it is sent the day before, not now.
  if (shipsLater(order.deliverOn, businessDay(new Date()))) return { status: "skipped", reason: "scheduled" };
  return useOzon && ozon ? autoShipOzon(ctx, ozon, order) : autoShipSendit(ctx, sendit as SenditProvider, order);
}

async function rememberedDestination(ctx: Ctx, providerId: string, cityId: number | null) {
  if (cityId === null) return null;
  const { data } = await ctx.supabase
    .from("carrier_city_districts")
    .select("district_id, district_name")
    .eq("provider_id", providerId)
    .eq("city_id", cityId)
    .maybeSingle();
  return data ? { id: data.district_id, name: data.district_name, feeCents: 0 } : null;
}

async function autoShipOzon(ctx: Ctx, provider: OzonProvider, order: OrderDetail): Promise<AutoShipResult> {
  const keys = await loadOzonKeys(ctx.organizationId);
  if (!keys) return { status: "skipped", reason: "no_keys" };
  let city = await rememberedDestination(ctx, provider.id, order.cityId);
  if (!city && order.city.trim()) {
    try {
      const found = pickOzonCity(order.city, await ozonCities());
      if (found) city = { id: found.id, name: found.name, feeCents: found.feeCents };
    } catch {
      // City list unavailable: leave it for manual shipping.
    }
  }
  if (!city) return { status: "skipped", reason: "district_unknown" };
  const outcome = await shipOrderWithOzon(ctx, provider, keys, order, city);
  if (outcome.error || !outcome.code) return { status: "failed", error: outcome.error ?? "UNKNOWN", detail: outcome.detail };
  await ctx.supabase.rpc("add_order_note", { p_order_id: order.id, p_note: `Ozon Express: ${outcome.code} (auto, ${city.name})` });
  return { status: "shipped", code: outcome.code, district: city.name, carrier: "ozon" };
}

async function autoShipSendit(ctx: Ctx, provider: SenditProvider, order: OrderDetail): Promise<AutoShipResult> {
  const keys = await loadSenditKeys(ctx.organizationId);
  if (!keys) return { status: "skipped", reason: "no_keys" };
  let district: District | null = await rememberedDestination(ctx, provider.id, order.cityId);
  if (!district && order.city.trim()) {
    try {
      const found = pickDistrictForCity(order.city, await searchDistricts(keys, order.city, provider.settings.pickupDistrictId));
      if (found) district = { id: found.id, name: found.name, feeCents: found.feeCents };
    } catch {
      // Lookup failed: leave it for manual shipping.
    }
  }
  if (!district) return { status: "skipped", reason: "district_unknown" };

  const outcome = await shipOrder(ctx, provider, keys, order, district);
  if (outcome.error || !outcome.code) return { status: "failed", error: outcome.error ?? "UNKNOWN", detail: outcome.detail };
  await ctx.supabase.rpc("add_order_note", { p_order_id: order.id, p_note: `Sendit: ${outcome.code} (auto, ${district.name})` });
  return { status: "shipped", code: outcome.code, district: district.name, carrier: "sendit" };
}
