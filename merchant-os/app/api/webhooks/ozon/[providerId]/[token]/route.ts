import { NextResponse, type NextRequest } from "next/server";
import { businessDay } from "@/lib/datetime";
import { reportSystemEvent } from "@/lib/data/system-events";
import { mapOzonStatus, readOzonSettings, readOzonWebhook } from "@/lib/shipping/ozon-core";
import { sameToken } from "@/lib/shipping/ozon-token";
import type { Json } from "@/lib/supabase/database.types";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

// Ozon Express → Merchant OS status updates.
// Ozon does not sign its calls, so the URL carries a long random secret made
// for this organization (Settings → Ozon Express). A call without the right
// secret is refused before anything is read. Body:
// {"orderId": "<tracking number>", "orderStatus": "DELIVERED", "situation": "...", "note": ""}
// Only parcels this organization created are touched; unknown statuses only
// update the details. Ozon retries up to 3 times on a non-2xx answer.
export const dynamic = "force-dynamic";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest, { params }: { params: Promise<{ providerId: string; token: string }> }) {
  const { providerId, token } = await params;
  if (!uuid.test(providerId)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const admin = createSupabaseAdminClient();
  if (!admin) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const { data: provider } = await admin.from("shipping_providers").select("id, organization_id, adapter_key, settings").eq("id", providerId).maybeSingle();
  if (!provider || provider.adapter_key !== "ozon" || !sameToken(token, readOzonSettings(provider.settings).webhookToken)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const raw = await request.text();
  if (raw.length > 20_000) return NextResponse.json({ error: "too_large" }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const event = readOzonWebhook(body);
  if (!event) return NextResponse.json({ error: "missing_fields" }, { status: 400 });

  const { data, error } = await admin.rpc("apply_carrier_event", {
    p_provider_id: provider.id,
    p_tracking_number: event.trackingNumber,
    p_carrier_status: event.status,
    p_status: mapOzonStatus(event.status) as never,
    // The same status on another day (a second "no answer") is a new event.
    p_payload: { source: "ozon_webhook", newStatus: event.status, message: event.message || null, lastActionAt: `${event.status}|${event.message}|${businessDay(new Date())}` } as Json
  });
  if (error) {
    const permanent = /SHIPMENT_CLOSED|PROVIDER_NOT_FOUND|INVALID_TRANSITION/.test(error.message);
    if (!/SHIPMENT_CLOSED/.test(error.message)) {
      await reportSystemEvent(admin, provider.organization_id, "other", `Ozon event not applied: ${error.message}`.slice(0, 300), { tracking: event.trackingNumber, status: event.status });
    }
    return NextResponse.json({ error: permanent ? "rejected" : "temporary" }, { status: permanent ? 200 : 500 });
  }
  return NextResponse.json({ ok: true, outcome: data });
}
