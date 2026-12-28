// What to send to Shopify for one product of the catalogue. Pure functions:
// no I/O, unit-tested in lib/__tests__/shopify-catalog.test.ts.

export type CatalogVariant = {
  variant_id: string;
  sku: string;
  title: string;
  option_values: Record<string, string>;
  price_cents: number;
  /** Active here, product included. Anything else is sent with a stock of zero. */
  live: boolean;
  quantity: number;
  shopify_variant_id: string | null;
  inventory_item_id: string | null;
};
export type CatalogProduct = {
  product_id: string;
  name: string;
  description: string;
  options: { name: string; values: string[] }[];
  shopify_product_id: string | null;
  variants: CatalogVariant[];
};
export type ShopifyProduct = {
  id: string;
  options: { id: string; name: string }[];
  variants: { nodes: { id: string; sku: string | null; inventoryItem: { id: string }; selectedOptions: { name: string; value: string }[] }[] };
};

/** A mismatch only the merchant can settle. The message is shown in Settings. */
export class CatalogMismatch extends Error {}

const money = (cents: number) => (cents / 100).toFixed(2);
const same = (a: string | null, b: string | null) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** One value per option, in the order of the product's options. */
function valuesOf(product: CatalogProduct, variant: CatalogVariant): { name: string; value: string }[] {
  if (product.options.length === 0) {
    const several = product.variants.filter((v) => v.live).length > 1;
    if (several && !variant.title) throw new CatalogMismatch(`${variant.sku}: this variant has no label`);
    return several ? [{ name: "Variant", value: variant.title }] : [{ name: "Title", value: "Default Title" }];
  }
  return product.options.map((option) => {
    const value = variant.option_values[option.name]?.trim();
    if (!value) throw new CatalogMismatch(`${variant.sku}: no value for "${option.name}"`);
    return { name: option.name, value };
  });
}

/** A new product: complete but hidden (draft), so nothing without a photo reaches shoppers. */
export function newProductInput(product: CatalogProduct, locationId: string) {
  const live = product.variants.filter((v) => v.live);
  const rows = live.map((variant) => ({ variant, values: valuesOf(product, variant) }));
  const names = rows[0]?.values.map((v) => v.name) ?? [];
  return {
    title: product.name,
    descriptionHtml: product.description.trim() ? `<p>${escapeHtml(product.description.trim()).replace(/\r?\n/g, "<br>")}</p>` : "",
    status: "DRAFT",
    productOptions: names.map((name, i) => ({ name, position: i + 1, values: [...new Set(rows.map((r) => r.values[i]?.value ?? ""))].map((value) => ({ name: value })) })),
    variants: rows.map(({ variant, values }) => ({
      optionValues: values.map(({ name, value }) => ({ optionName: name, name: value })),
      sku: variant.sku,
      price: money(variant.price_cents),
      inventoryPolicy: "DENY",
      inventoryItem: { tracked: true },
      inventoryQuantities: [{ locationId, name: "available", quantity: variant.quantity }]
    }))
  };
}

/** Pairs our variants with Shopify's: by the saved link, else by SKU. */
export function matchVariants(product: CatalogProduct, shopify: ShopifyProduct) {
  const nodes = shopify.variants.nodes;
  const taken = new Set<string>();
  const pairs = product.variants.map((variant) => {
    const linked = nodes.find((n) => n.id === variant.shopify_variant_id);
    if (linked) return { variant, node: linked };
    const bySku = nodes.filter((n) => same(n.sku, variant.sku));
    if (bySku.length > 1) throw new CatalogMismatch(`${variant.sku}: this SKU is on several Shopify variants`);
    return { variant, node: bySku[0] ?? null };
  });
  for (const { variant, node } of pairs) {
    if (!node) continue;
    if (taken.has(node.id)) throw new CatalogMismatch(`${variant.sku}: two variants here match the same Shopify variant`);
    taken.add(node.id);
  }
  return {
    found: pairs.flatMap(({ variant, node }) => (node ? [{ variant, node }] : [])),
    // A variant switched off here that Shopify does not know has nothing to stop selling.
    toCreate: pairs.filter(({ variant, node }) => !node && variant.live).map(({ variant }) => variant)
  };
}

/** Price, SKU and "stop at zero" for variants Shopify already has. Names, texts and photos stay the merchant's. */
export function updateInputs(found: ReturnType<typeof matchVariants>["found"]) {
  return found.map(({ variant, node }) => ({
    id: node.id,
    inventoryPolicy: "DENY",
    inventoryItem: { tracked: true, ...(variant.live ? { sku: variant.sku } : {}) },
    ...(variant.live ? { price: money(variant.price_cents) } : {})
  }));
}

/** Variants to add to a product Shopify already has. Options are paired by position: their names may differ there. */
export function createInputs(product: CatalogProduct, toCreate: CatalogVariant[], shopify: ShopifyProduct, locationId: string) {
  return toCreate.map((variant) => {
    const values = valuesOf(product, variant);
    const single = shopify.options.length === 1 && shopify.options[0]?.name === "Title";
    if (values.length !== shopify.options.length || single) throw new CatalogMismatch(`${variant.sku}: add this variant in Shopify with the same SKU, its options differ there`);
    return {
      optionValues: values.map(({ value }, i) => ({ optionId: shopify.options[i]?.id, name: value })),
      price: money(variant.price_cents),
      inventoryPolicy: "DENY",
      inventoryItem: { sku: variant.sku, tracked: true },
      inventoryQuantities: [{ locationId, availableQuantity: variant.quantity }]
    };
  });
}

/** What the database records once everything was accepted. */
export function sentRows(pairs: { variant: CatalogVariant; node: { id: string; inventoryItem: { id: string } } }[]) {
  return pairs.map(({ variant, node }) => ({
    variant_id: variant.variant_id,
    shopify_variant_id: node.id,
    inventory_item_id: node.inventoryItem.id,
    sku: variant.live ? variant.sku : null,
    price_cents: variant.live ? variant.price_cents : null,
    quantity: variant.quantity
  }));
}

/** Variants switched off here and removed in Shopify since: nothing left to stop, so they are recorded as done. */
export const goneRows = (product: CatalogProduct, done: { variant_id: string }[]) =>
  product.variants
    .filter((v) => !v.live && v.shopify_variant_id && !done.some((d) => d.variant_id === v.variant_id))
    .map((v) => ({ variant_id: v.variant_id, shopify_variant_id: v.shopify_variant_id ?? "", inventory_item_id: v.inventory_item_id ?? "", sku: null, price_cents: null, quantity: v.quantity }));

/** Search for the SKUs of a product (Shopify's search syntax). */
export const skuQuery = (variants: CatalogVariant[]) => variants.map((v) => `sku:"${v.sku.replace(/["\\]/g, "")}"`).join(" OR ");

/** Whether a Shopify product carries one of our SKUs. */
export const holdsSku = (product: CatalogProduct, shopify: ShopifyProduct) => shopify.variants.nodes.some((node) => product.variants.some((v) => same(node.sku, v.sku)));
