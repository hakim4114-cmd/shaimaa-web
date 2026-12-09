import type { Database } from "@/lib/supabase/database.types";
import { foldPlace, toSenditPhone } from "./sendit-core";
export { ozonStatusNames } from "./ozon-statuses";

type ShipmentStatus = Database["public"]["Enums"]["shipment_status"];

// Ozon Express: pure helpers (no network), shared by the client, the server
// actions and the unit tests. API facts used here (2026-12): accounts are a
// customer number plus an API key sent in the path; add-parcel takes form
// fields parcel-receiver, parcel-phone, parcel-city (Ozon city id),
// parcel-address, parcel-price (MAD) and parcel-stock (1 = from Ozon's
// warehouse, 0 = the merchant hands the parcel over); the answer carries
// TRACKING-NUMBER and the fees DELIVERED-PRICE / RETURNED-PRICE /
// REFUSED-PRICE. GET /cities is public and lists every city with its fees.

export type OzonKeys = { customerId: string; apiKey: string };

export type OzonCity = { id: string; name: string; feeCents: number; refusedFeeCents: number; returnedFeeCents: number };

export type OzonSettings = {
  /** Send the parcel to Ozon as soon as an order is confirmed (opt-in, only one carrier at a time). */
  autoShip: boolean;
  /** Secret part of the webhook URL (Ozon does not sign its calls). */
  webhookToken: string | null;
};

export const webhookTokenPattern = /^[A-Za-z0-9_-]{32,64}$/;

export function readOzonSettings(value: unknown): OzonSettings {
  const s = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const token = typeof s.webhook_token === "string" && webhookTokenPattern.test(s.webhook_token) ? s.webhook_token : null;
  return { autoShip: s.auto_ship === true, webhookToken: token };
}

/**
 * Ozon status → our shipment status (Ozon's catalogue, 2026-12). NULL = details
 * only: the shipment keeps its status (waiting for pickup, rescheduled, a
 * cancellation or damage the merchant must look at, refund, test).
 * CANCELED is not applied automatically: Ozon sends it both before pickup and
 * at the door, and only the merchant knows which.
 */
const ozonStatusMap: Record<string, ShipmentStatus | null> = {
  NEW_PARCEL: null,
  WAITING_PICKUP: null,
  PRE_PICKED_UP: null,
  PICKED_UP: "picked_up",
  SENT: "in_transit",
  RECEIVED: "in_transit",
  SENT_TO_AGENCY: "in_transit",
  RECEIVED_IN_AGENCY: "in_transit",
  ONV: "in_transit",
  SENT_BY_AMANA: "in_transit",
  DELAYED: "in_transit",
  VLMN: "in_transit",
  DISTRIBUTION: "out_for_delivery",
  IN_PROGRESS: "out_for_delivery",
  PROGRAMED: "out_for_delivery",
  RPO: "out_for_delivery",
  NOANSWER: "failed_attempt",
  NOANSWER_DAY_2: "failed_attempt",
  NOANSWER_DAY_3: "failed_attempt",
  NOANSWER_TEAM: "failed_attempt",
  UNREACHABLE: "failed_attempt",
  UNREACHABLE_TEAM: "failed_attempt",
  VOICEMAIL: "failed_attempt",
  VOICEMAIL_TEAM: "failed_attempt",
  DEPLA: "failed_attempt",
  DEPLA_DAY_2: "failed_attempt",
  DEPLA_DAY_3: "failed_attempt",
  EN: "failed_attempt",
  SANS_ADRE: "failed_attempt",
  OUT_OF_AREA: "failed_attempt",
  SCTR: "failed_attempt",
  NCVRT: "failed_attempt",
  POSTPONED: null,
  POSTPONED_TEAM: null,
  INT: null,
  CANCELED: null,
  CANCELED_TEAM: null,
  DAMAGED: null,
  BAM_SEIZED: null,
  REMBOURSED: null,
  TEST_STATUT: null,
  DELIVERED: "delivered",
  REFUSE: "returned_to_sender",
  DECLINED: "returned_to_sender",
  RETURNED: "returned_to_sender",
  RETURN_BY_AMANA: "returned_to_sender"
};

export function isOzonStatus(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(ozonStatusMap, value);
}

export function mapOzonStatus(status: string): ShipmentStatus | null {
  return isOzonStatus(status) ? (ozonStatusMap[status] ?? null) : null;
}

export type OzonWebhook = { trackingNumber: string; status: string; message: string };

/** Webhook body: {"orderId": "OZ123456", "orderStatus": "DELIVERED", "situation": "Livré au client", "note": ""}. */
export function readOzonWebhook(body: unknown): OzonWebhook | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const tracking = typeof b.orderId === "string" ? b.orderId.trim() : "";
  const status = typeof b.orderStatus === "string" ? b.orderStatus.trim().toUpperCase() : "";
  if (!/^[A-Za-z0-9._/-]{3,64}$/.test(tracking) || !/^[A-Z0-9_]{2,40}$/.test(status)) return null;
  const message = [b.situation, b.note]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim())
    .join(" — ")
    .slice(0, 1000);
  return { trackingNumber: tracking, status, message };
}

/** The real API, unless OZON_API_BASE_URL points to this machine (end-to-end mock). */
export function ozonBaseUrl(override: string | undefined): string {
  const real = "https://api.ozonexpress.ma";
  if (!override) return real;
  try {
    const url = new URL(override);
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return local && (url.protocol === "http:" || url.protocol === "https:") ? override.replace(/\/+$/, "") : real;
  } catch {
    return real;
  }
}

export const ozonCustomerId = /^\d{1,20}$/;
export const ozonApiKey = /^[A-Za-z0-9._-]{8,300}$/;

const toCents = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0;
};

/** Parses GET /cities: {"CITIES": {"37": {"ID": 37, "NAME": "Agadir", "DELIVERED-PRICE": 35, ...}}}. */
export function readOzonCities(body: unknown): OzonCity[] {
  const root = body && typeof body === "object" ? (body as Record<string, unknown>).CITIES : null;
  if (!root || typeof root !== "object") return [];
  const list = Array.isArray(root) ? root : Object.values(root as Record<string, unknown>);
  const cities: OzonCity[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const id = String(c.ID ?? "").trim();
    const name = typeof c.NAME === "string" ? c.NAME.trim() : "";
    if (!/^\d{1,10}$/.test(id) || !name) continue;
    cities.push({
      id,
      name: name.slice(0, 160),
      feeCents: toCents(c["DELIVERED-PRICE"]),
      refusedFeeCents: toCents(c["REFUSED-PRICE"]),
      returnedFeeCents: toCents(c["RETURNED-PRICE"])
    });
  }
  return cities.sort((a, b) => a.name.localeCompare(b.name));
}

/** Cities whose name contains every word typed (accents and case ignored). */
export function searchOzonCities(cities: OzonCity[], query: string, limit = 30): OzonCity[] {
  const words = foldPlace(query).split(" ").filter(Boolean);
  if (!words.length) return [];
  const matches = cities.filter((c) => {
    const name = foldPlace(c.name);
    return words.every((w) => name.includes(w));
  });
  const first = foldPlace(query);
  // Names that start with what was typed first ("Kenitra" before "Sidi ... Kenitra").
  return matches.sort((a, b) => Number(!foldPlace(a.name).startsWith(first)) - Number(!foldPlace(b.name).startsWith(first))).slice(0, limit);
}

/**
 * The Ozon city for an order's city without guessing: the one city named
 * exactly like it, or else the one named "<city> Ville" (Ozon lists
 * "KENITRA VILLE"). Cities split into areas (Casablanca – Maarif, …) stay a
 * manual choice: null.
 */
export function pickOzonCity(city: string, cities: OzonCity[]): OzonCity | null {
  const target = foldPlace(city);
  if (!target) return null;
  const exact = cities.filter((c) => foldPlace(c.name) === target);
  if (exact.length === 1) return exact[0] ?? null;
  if (exact.length > 1) return null;
  const ville = cities.filter((c) => foldPlace(c.name) === `${target} ville`);
  return ville.length === 1 ? (ville[0] ?? null) : null;
}

export type OzonParcelOrder = { fullName: string; phone: string; address: string; codAmountCents: number };

/** Form fields for add-parcel. parcel-stock 0: the merchant keeps the goods and hands the parcel over. */
export function buildOzonParcel(order: OzonParcelOrder, cityId: string): Record<string, string> {
  const cents = Math.max(0, Math.round(order.codAmountCents));
  return {
    "parcel-receiver": order.fullName.trim().slice(0, 120),
    "parcel-phone": toSenditPhone(order.phone),
    "parcel-city": cityId,
    "parcel-address": order.address.trim().slice(0, 250),
    "parcel-price": cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2),
    "parcel-stock": "0"
  };
}

export type OzonParcel = { trackingNumber: string; cityName: string; feeCents: number };

/** Reads the add-parcel answer; the fields may sit at the top level or one level down. */
export function readOzonParcel(body: unknown): OzonParcel | null {
  if (!body || typeof body !== "object") return null;
  const candidates = [body, ...Object.values(body as Record<string, unknown>)].filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v));
  for (const c of candidates) {
    const tracking = typeof c["TRACKING-NUMBER"] === "string" ? c["TRACKING-NUMBER"].trim() : "";
    if (/^[A-Za-z0-9._/-]{3,64}$/.test(tracking)) {
      return { trackingNumber: tracking, cityName: typeof c.CITY_NAME === "string" ? c.CITY_NAME.slice(0, 160) : "", feeCents: toCents(c["DELIVERED-PRICE"]) };
    }
  }
  return null;
}

/** A readable reason from an Ozon error answer (shape not documented: look for a message anywhere shallow). */
export function describeOzonError(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const parts: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 2 || !value || typeof value !== "object") return;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && /message|error|msg/i.test(key)) parts.push(v);
      else visit(v, depth + 1);
    }
  };
  visit(body, 0);
  return parts.join(" ; ").slice(0, 300);
}

/** The delivery note reference from add-delivery-note ({"ref": "BL240115001"}, any key case, shallow). */
export function readDeliveryNoteRef(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const candidates = [body, ...Object.values(body as Record<string, unknown>)].filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v));
  for (const c of candidates) {
    for (const [key, value] of Object.entries(c)) {
      if (key.toLowerCase() === "ref" && typeof value === "string" && /^[A-Za-z0-9_-]{3,40}$/.test(value.trim())) return value.trim();
    }
  }
  return null;
}

/** PDF links Ozon gives for a saved delivery note (opened in the merchant's own browser). */
export function ozonDeliveryNoteLinks(ref: string) {
  const q = encodeURIComponent(ref);
  const base = "https://client.ozoneexpress.ma";
  return {
    note: `${base}/pdf-delivery-note?dn-ref=${q}`,
    labelsA4: `${base}/pdf-delivery-note-tickets?dn-ref=${q}`,
    labels10x10: `${base}/pdf-delivery-note-tickets-4-4?dn-ref=${q}`
  };
}
