import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { orderCreateVariables, parseFormOrder, refTag, toStoreOrder, verifyProxySignature } from "@/lib/integrations/shopify-form";
import { parseStoreDelivery } from "@/lib/integrations/stores";

const secret = "client_secret_0123456789";
const now = 1_800_000_000;
function signed(pairs: [string, string][], key = secret) {
  const params = new URLSearchParams(pairs);
  const message = [...new Set(params.keys())].map((k) => `${k}=${params.getAll(k).join(",")}`).sort().join("");
  params.set("signature", createHmac("sha256", key).update(message).digest("hex"));
  return params;
}
const base: [string, string][] = [["shop", "x.myshopify.com"], ["logged_in_customer_id", ""], ["path_prefix", "/apps/matine"], ["timestamp", String(now)]];
const form = { key: "0b9f5d0e-3f1a-4c55-9a55-1d2c3b4a5f60", variant: "51888327426305", sku: "WAL", title: "محفظة", quantity: 2, name: "سلمى بناني", phone: "0611223344", city: "القنيطرة", address: "حي الساكنية 5" };

describe("verifyProxySignature", () => {
  it("matches the example in Shopify's documentation", () => {
    // Secret "hush", from "Authenticate app proxies"; the timestamp is the example's own.
    const params = new URLSearchParams("extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb");
    expect(verifyProxySignature(params, "hush", 1317327555)).toBe(true);
  });
  it("accepts a signed call, repeated parameters included", () => {
    expect(verifyProxySignature(signed([...base, ["extra", "1"], ["extra", "2"]]), secret, now)).toBe(true);
  });
  it("refuses another secret, a changed value, an old call and a missing signature", () => {
    expect(verifyProxySignature(signed(base), "another_secret_012345", now)).toBe(false);
    const changed = signed(base);
    changed.set("shop", "evil.myshopify.com");
    expect(verifyProxySignature(changed, secret, now)).toBe(false);
    expect(verifyProxySignature(signed(base), secret, now + 3600)).toBe(false);
    expect(verifyProxySignature(new URLSearchParams(base), secret, now)).toBe(false);
  });
});

describe("parseFormOrder", () => {
  it("cleans a valid form", () => {
    const parsed = parseFormOrder({ ...form, phone: "٠٦ ١١ ٢٢ ٣٣ ٤٤", name: "  سلمى   بناني " });
    expect(parsed).toMatchObject({ order: { ref: `form:${form.key}`, phone: "+212611223344", name: "سلمى بناني", quantity: 2 } });
  });
  it("names the fields to fix", () => {
    expect(parseFormOrder({ ...form, name: "", phone: "123", city: "", address: "" })).toEqual({ error: "fields", fields: ["name", "phone", "city", "address"] });
  });
  it("refuses robots and malformed calls", () => {
    for (const bad of [null, [], { ...form, website: "http://spam" }, { ...form, key: "x" }, { ...form, variant: "1; drop" }, { ...form, quantity: 0 }, { ...form, quantity: 4 }, { ...form, quantity: 500 }]) {
      expect(parseFormOrder(bad)).toEqual({ error: "invalid" });
    }
  });
});

describe("the order", () => {
  const parsed = parseFormOrder(form);
  if ("error" in parsed) throw new Error("fixture");
  const variant = { sku: "TST-WAL-BRN", title: "محفظة بني", priceCents: 10000, available: true };
  it("uses Shopify's price and SKU, not the browser's", () => {
    const order = toStoreOrder(parsed.order, variant);
    expect(order.items[0]).toEqual({ sku: "TST-WAL-BRN", title: "محفظة بني", quantity: 2, unit_price_cents: 10000, variant_id: form.variant });
    expect(order.shipping_cents).toBe(0);
  });
  it("sends no price when Shopify did not answer", () => {
    expect(toStoreOrder(parsed.order, null).items[0]).not.toHaveProperty("unit_price_cents");
  });
  it("becomes an unpaid Shopify order that carries its reference", () => {
    const { order, options } = orderCreateVariables(toStoreOrder(parsed.order, variant), "MO-000003");
    expect(order).toMatchObject({ financialStatus: "PENDING", phone: "+212611223344", note: "Merchant OS MO-000003", shippingAddress: { firstName: "سلمى", lastName: "بناني", countryCode: "MA" } });
    expect(order.tags).toContain(refTag(`form:${form.key}`));
    expect(options.sendReceipt).toBe(false);
  });
  it("is recognised when Shopify's webhook brings it back", () => {
    const back = (value: string) => parseStoreDelivery("shopify", JSON.stringify({ id: 99, note_attributes: [{ name: "merchant_os_ref", value }] }), "orders/create");
    expect(back(`form:${form.key}`)).toMatchObject({ order: { external_id: `form:${form.key}` } });
    expect(back("anything")).toMatchObject({ order: { external_id: "99" } });
  });
  it("carries two black pieces whole, from the form to Shopify", () => {
    const sent = parseFormOrder({ ...form, variant: "51888327459073", sku: "TST-WAL-BLK", title: "محفظة - أسود", quantity: 2 });
    if ("error" in sent) throw new Error("refused");
    const stored = toStoreOrder(sent.order, { sku: "TST-WAL-BLK", title: "محفظة - أسود", priceCents: 20000, available: true });
    expect(stored.items).toEqual([{ sku: "TST-WAL-BLK", title: "محفظة - أسود", quantity: 2, unit_price_cents: 20000, variant_id: "51888327459073" }]);
    const { order } = orderCreateVariables(stored, "MO-000006", true);
    // No price here: Shopify applies the variant's own.
    expect(order.lineItems).toEqual([{ variantId: "gid://shopify/ProductVariant/51888327459073", quantity: 2 }]);
  });
  it("takes three pieces at most", () => {
    expect(parseFormOrder({ ...form, quantity: 3 })).toHaveProperty("order.quantity", 3);
    expect(parseFormOrder({ ...form, quantity: 4 })).toEqual({ error: "invalid" });
  });
  it("carries nothing about the connection: Shopify's servers sit between us and every shopper", () => {
    const sent = parseFormOrder(form);
    if (!("order" in sent)) throw new Error("refused");
    expect(Object.keys(toStoreOrder(sent.order, null))).not.toContain("client");
  });
});
