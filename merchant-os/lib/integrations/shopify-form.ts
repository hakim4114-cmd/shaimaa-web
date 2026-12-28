// Order form on the Shopify product page. Shopify forwards the form to us
// (app proxy) and signs the query string with the app's client secret.
// Pure functions: no I/O, unit-tested in lib/__tests__/shopify-form.test.ts.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { normalizeMoroccanPhone } from "@/lib/phone";

export const shopDomainPattern = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;
/** Order attribute that ties a Shopify order to the form it came from. */
export const refAttribute = "merchant_os_ref";
export const refPattern = /^form:[A-Za-z0-9-]{16,64}$/;

const maxAgeSeconds = 300;

/** Shopify's rule: "key=value" pairs without `signature`, repeated values joined by ",", sorted, no separator, HMAC-SHA256 hex. */
export function verifyProxySignature(params: URLSearchParams, secret: string, nowSeconds = Date.now() / 1000): boolean {
  const provided = params.get("signature") ?? "";
  if (!secret || !/^[0-9a-f]{64}$/i.test(provided)) return false;
  const message = [...new Set(params.keys())]
    .filter((key) => key !== "signature")
    .map((key) => `${key}=${params.getAll(key).join(",")}`)
    .sort()
    .join("");
  const expected = createHmac("sha256", secret).update(message, "utf8").digest();
  if (!timingSafeEqual(expected, Buffer.from(provided, "hex"))) return false;
  const timestamp = Number(params.get("timestamp"));
  return Number.isFinite(timestamp) && Math.abs(nowSeconds - timestamp) <= maxAgeSeconds;
}

export type FormOrder = { ref: string; variantId: string; sku: string; title: string; quantity: number; name: string; phone: string; city: string; address: string };
export type FormField = "name" | "phone" | "city" | "address";

const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const latinDigits = (value: string) =>
  value.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/** Checks the form again: the browser's own checks can be skipped. `website` is a trap field people never see. */
export function parseFormOrder(input: unknown): { order: FormOrder } | { error: "invalid" } | { error: "fields"; fields: FormField[] } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "invalid" };
  const body = input as Record<string, unknown>;
  const ref = `form:${text(body.key, 80)}`;
  const variantId = String(body.variant ?? "");
  const quantity = Number(body.quantity);
  if (body.website || !refPattern.test(ref) || !/^\d{1,20}$/.test(variantId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) return { error: "invalid" };
  const name = text(body.name, 160);
  const phone = normalizeMoroccanPhone(latinDigits(text(body.phone, 40)));
  const city = text(body.city, 80);
  const address = text(body.address, 500);
  const fields: FormField[] = [];
  if (name.length < 2) fields.push("name");
  if (!phone) fields.push("phone");
  if (city.length < 2) fields.push("city");
  if (address.length < 3) fields.push("address");
  if (fields.length || !phone) return { error: "fields", fields };
  return { order: { ref, variantId, sku: text(body.sku, 100), title: text(body.title, 200), quantity, name, phone, city, address } };
}

/** What Shopify says about the variant: the price the shopper saw, never the one the browser sends. */
export type ShopifyVariant = { sku: string; title: string; priceCents: number; available: boolean };

/** The order as ingest expects it. Without Shopify's answer there is no price: the database uses the catalogue price of the SKU. */
export function toStoreOrder(form: FormOrder, variant: ShopifyVariant | null, client: string) {
  return {
    external_id: form.ref,
    number: "",
    currency: "MAD",
    paid: false,
    customer: { full_name: form.name, phone: form.phone, city: form.city, address: form.address },
    items: [
      {
        sku: variant?.sku || form.sku,
        title: variant?.title || form.title,
        quantity: form.quantity,
        ...(variant ? { unit_price_cents: variant.priceCents } : {}),
        variant_id: form.variantId
      }
    ],
    // The page shows one price with delivery inside; nothing may be added after the shopper agreed to it.
    shipping_cents: 0,
    discount_cents: 0,
    note: "",
    client
  };
}

/** Counts orders per connection without keeping the IP address. */
export function clientHash(ip: string, secret: string): string {
  return ip ? createHash("sha256").update(`${secret}:${ip}`).digest("hex").slice(0, 24) : "";
}

/** Short tag used to find an order again before sending it a second time. */
export const refTag = (ref: string) => `mos-${createHash("sha256").update(ref).digest("hex").slice(0, 20)}`;

type StoredOrder = {
  external_id: string;
  customer: { full_name: string; phone: string; city: string; address: string };
  items: { variant_id?: string; quantity: number }[];
};

/** Variables of Shopify's orderCreate: unpaid, to be collected on delivery, no message sent to the customer. */
export function orderCreateVariables(order: StoredOrder, orderNumber: string | null, sendsStock = false) {
  const { full_name: fullName, phone, city, address } = order.customer;
  const [first, ...rest] = fullName.split(" ");
  return {
    order: {
      currency: "MAD",
      financialStatus: "PENDING",
      phone,
      shippingAddress: { firstName: rest.length ? first : "", lastName: rest.length ? rest.join(" ") : first, phone, address1: address, city, countryCode: "MA" },
      lineItems: order.items.map((item) => ({ variantId: `gid://shopify/ProductVariant/${item.variant_id}`, quantity: item.quantity })),
      shippingLines: [{ title: "Livraison incluse", priceSet: { shopMoney: { amount: "0.00", currencyCode: "MAD" } } }],
      tags: ["COD", refTag(order.external_id)],
      note: orderNumber ? `Merchant OS ${orderNumber}` : "Merchant OS",
      customAttributes: [{ key: refAttribute, value: order.external_id }]
    },
    options: { inventoryBehaviour: sendsStock ? "BYPASS" : "DECREMENT_IGNORING_POLICY", sendReceipt: false, sendFulfillmentReceipt: false }
  };
}
