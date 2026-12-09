import "server-only";
import { buildOzonParcel, describeOzonError, ozonBaseUrl, readDeliveryNoteRef, readOzonCities, readOzonParcel, type OzonCity, type OzonKeys, type OzonParcel, type OzonParcelOrder } from "./ozon-core";

// Ozon Express REST client. Each organization has its own account: callers
// pass that organization's customer number and API key (ozon-keys.ts reads
// them on the server). The key is part of the URL path, so URLs are never
// logged or returned to the browser.
const baseUrl = ozonBaseUrl(process.env.OZON_API_BASE_URL);

export type OzonErrorCode = "OZON_NOT_CONFIGURED" | "OZON_AUTH_FAILED" | "OZON_REJECTED" | "OZON_UNAVAILABLE";

export class OzonError extends Error {
  constructor(
    public code: OzonErrorCode,
    public detail?: string
  ) {
    super(code);
  }
}

let citiesCache: { at: number; cities: OzonCity[] } | null = null;

/** Public list of Ozon cities with their fees, kept in memory for 6 hours. */
export async function ozonCities(): Promise<OzonCity[]> {
  if (citiesCache && Date.now() - citiesCache.at < 6 * 3600_000) return citiesCache.cities;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/cities`, { headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(20000) });
  } catch {
    throw new OzonError("OZON_UNAVAILABLE");
  }
  if (!response.ok) throw new OzonError("OZON_UNAVAILABLE", `cities ${response.status}`);
  const cities = readOzonCities(await response.json().catch(() => null));
  if (!cities.length) throw new OzonError("OZON_UNAVAILABLE", "empty city list");
  citiesCache = { at: Date.now(), cities };
  return cities;
}

/** Creates the parcel. Throws OzonError; never returns a parcel without a tracking number. */
export async function addOzonParcel(keys: OzonKeys, order: OzonParcelOrder, cityId: string): Promise<OzonParcel> {
  const form = new FormData();
  for (const [key, value] of Object.entries(buildOzonParcel(order, cityId))) form.append(key, value);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/customers/${encodeURIComponent(keys.customerId)}/${encodeURIComponent(keys.apiKey)}/add-parcel`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: form,
      cache: "no-store",
      signal: AbortSignal.timeout(20000)
    });
  } catch {
    throw new OzonError("OZON_UNAVAILABLE");
  }
  const body = (await response.json().catch(() => null)) as unknown;
  if (response.status >= 500) throw new OzonError("OZON_UNAVAILABLE", describeOzonError(body) || undefined);
  if (response.status === 401 || response.status === 403) throw new OzonError("OZON_AUTH_FAILED", describeOzonError(body) || undefined);
  const parcel = response.ok ? readOzonParcel(body) : null;
  if (!parcel) throw new OzonError("OZON_REJECTED", describeOzonError(body) || (response.ok ? "no tracking number in the answer" : `HTTP ${response.status}`));
  return parcel;
}

async function post(keys: OzonKeys, path: string, fields: [string, string][]): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of fields) form.append(key, value);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/customers/${encodeURIComponent(keys.customerId)}/${encodeURIComponent(keys.apiKey)}/${path}`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: form,
      cache: "no-store",
      signal: AbortSignal.timeout(20000)
    });
  } catch {
    throw new OzonError("OZON_UNAVAILABLE");
  }
  const body = (await response.json().catch(() => null)) as unknown;
  if (response.status >= 500) throw new OzonError("OZON_UNAVAILABLE", describeOzonError(body) || undefined);
  if (response.status === 401 || response.status === 403) throw new OzonError("OZON_AUTH_FAILED", describeOzonError(body) || undefined);
  if (!response.ok) throw new OzonError("OZON_REJECTED", describeOzonError(body) || `HTTP ${response.status}`);
  return body;
}

/** Delivery note (bon de livraison) for parcels handed over together: create, add the parcels, save. Returns its reference. */
export async function createOzonDeliveryNote(keys: OzonKeys, codes: string[]): Promise<string> {
  const ref = readDeliveryNoteRef(await post(keys, "add-delivery-note", []));
  if (!ref) throw new OzonError("OZON_REJECTED", "no delivery note reference in the answer");
  await post(keys, "add-parcel-to-delivery-note", [["Ref", ref], ...codes.map((code, i): [string, string] => [`Codes[${i}]`, code])]);
  await post(keys, "save-delivery-note", [["Ref", ref]]);
  return ref;
}
