import { describe, expect, it } from "vitest";
import { CatalogMismatch, createInputs, goneRows, matchVariants, newProductInput, productHandle, sentRows, skuQuery, updateInputs, type CatalogProduct, type CatalogVariant, type ShopifyProduct } from "@/lib/integrations/shopify-catalog";

const variant = (over: Partial<CatalogVariant> = {}): CatalogVariant => ({
  variant_id: "v1", sku: "WAL-BRN", title: "بني", option_values: { اللون: "بني" }, price_cents: 14950, live: true, quantity: 3, shopify_variant_id: null, inventory_item_id: null, ...over
});
const black = variant({ variant_id: "v2", sku: "WAL-BLK", title: "أسود", option_values: { اللون: "أسود" }, quantity: 0 });
const product = (over: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: "c3028f2e-879f-4a0d-9862-2840672b890f", name: "محفظة", description: "جلد <طبيعي>\nخياطة يدوية", options: [{ name: "اللون", values: ["بني", "أسود"] }], shopify_product_id: null, variants: [variant(), black], ...over
});
const node = (id: string, sku: string | null) => ({ id, sku, inventoryItem: { id: `item-${id}` }, selectedOptions: [] });
const shopify = (nodes: ReturnType<typeof node>[], options = [{ id: "o1", name: "Color" }]): ShopifyProduct => ({ id: "p1", options, variants: { nodes } });

describe("new product", () => {
  it("is hidden, stops at zero and carries price and stock", () => {
    const input = newProductInput(product(), "loc");
    expect(input.status).toBe("DRAFT");
    expect(input.descriptionHtml).toBe("<p>جلد &lt;طبيعي&gt;<br>خياطة يدوية</p>");
    expect(input.productOptions).toEqual([{ name: "اللون", position: 1, values: [{ name: "بني" }, { name: "أسود" }] }]);
    expect(input.variants[0]).toEqual({
      optionValues: [{ optionName: "اللون", name: "بني" }], sku: "WAL-BRN", price: "149.50", inventoryPolicy: "DENY", inventoryItem: { tracked: true },
      inventoryQuantities: [{ locationId: "loc", name: "available", quantity: 3 }]
    });
  });
  it("without options uses Shopify's single default variant", () => {
    const input = newProductInput(product({ options: [], variants: [variant({ option_values: {} })] }), "loc");
    expect(input.productOptions).toEqual([{ name: "Title", position: 1, values: [{ name: "Default Title" }] }]);
  });
  it("leaves out variants switched off here", () => {
    expect(newProductInput(product({ variants: [variant(), { ...black, live: false }] }), "loc").variants).toHaveLength(1);
  });
  it("names the variant whose option is missing", () => {
    expect(() => newProductInput(product({ variants: [variant({ option_values: {} })] }), "loc")).toThrow(/WAL-BRN/);
  });
  it("keeps the same address at every attempt", () => expect(productHandle(product().product_id)).toBe("p-c3028f2e879f4a0d"));
});

describe("product already in Shopify", () => {
  it("pairs by SKU whatever the case, and by link after a SKU change", () => {
    const { found, toCreate } = matchVariants(product({ variants: [variant({ shopify_variant_id: "s1", sku: "NEW" }), black] }), shopify([node("s1", "OLD"), node("s2", "wal-blk")]));
    expect(found.map((f) => f.node.id)).toEqual(["s1", "s2"]);
    expect(toCreate).toEqual([]);
  });
  it("adds only live variants that are missing", () => {
    const off = variant({ variant_id: "v3", sku: "OFF", live: false });
    const { toCreate } = matchVariants(product({ variants: [variant(), black, off] }), shopify([node("s1", "WAL-BRN")]));
    expect(toCreate.map((v) => v.sku)).toEqual(["WAL-BLK"]);
    expect(createInputs(product(), toCreate, shopify([]), "loc")[0]?.optionValues).toEqual([{ optionId: "o1", name: "أسود" }]);
  });
  it("refuses to guess", () => {
    expect(() => matchVariants(product(), shopify([node("a", "WAL-BRN"), node("b", "WAL-BRN")]))).toThrow(CatalogMismatch);
    expect(() => matchVariants(product({ variants: [variant({ shopify_variant_id: "a" }), black] }), shopify([node("a", "WAL-BLK")]))).toThrow(CatalogMismatch);
    expect(() => createInputs(product(), [black], shopify([], [{ id: "t", name: "Title" }]), "loc")).toThrow(CatalogMismatch);
  });
  it("sends price and SKU for live variants only, and always stops at zero", () => {
    const off = variant({ live: false, quantity: 0 });
    const inputs = updateInputs([{ variant: variant(), node: node("s1", "x") }, { variant: off, node: node("s2", "y") }]);
    expect(inputs[0]).toEqual({ id: "s1", inventoryPolicy: "DENY", inventoryItem: { tracked: true, sku: "WAL-BRN" }, price: "149.50" });
    expect(inputs[1]).toEqual({ id: "s2", inventoryPolicy: "DENY", inventoryItem: { tracked: true } });
    expect(sentRows([{ variant: off, node: node("s2", "y") }])[0]).toMatchObject({ sku: null, price_cents: null, quantity: 0 });
  });
  it("closes a variant switched off here and removed there", () => {
    const off = variant({ live: false, quantity: 0, shopify_variant_id: "s1", inventory_item_id: "i1" });
    expect(goneRows(product({ variants: [off, black] }), [])).toEqual([{ variant_id: "v1", shopify_variant_id: "s1", inventory_item_id: "i1", sku: null, price_cents: null, quantity: 0 }]);
    expect(goneRows(product({ variants: [off] }), [{ variant_id: "v1" }])).toEqual([]);
  });
  it("searches by SKU", () => expect(skuQuery([variant(), black])).toBe('sku:"WAL-BRN" OR sku:"WAL-BLK"'));
});
