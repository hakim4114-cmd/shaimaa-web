import "server-only";
import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { reportSystemEvent } from "@/lib/data/system-events";
import type { Json } from "@/lib/supabase/database.types";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { accepted, graphql, type ShopifyApp } from "./shopify-api";
import { createInputs, goneRows, holdsSku, matchVariants, newProductInput, sentRows, skuQuery, updateInputs, CatalogMismatch, type CatalogProduct, type ShopifyProduct } from "./shopify-catalog";
import { numberedHandle, readableHandle } from "./shopify-handle";
import { cancelInShopify, cancelledInShopify, loadShopifyApp } from "./shopify-push";

// Products, prices and stock: Merchant OS → Shopify. The database says what
// differs from what Shopify was last told; each product is sent on its own.

type Admin = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;
type UserErrors = { userErrors: { field: string[] | null; message: string }[] };
type VariantNode = ShopifyProduct["variants"]["nodes"][number];

const productFields = "id options { id name } variants(first: 100) { nodes { id sku inventoryItem { id } selectedOptions { name value } } }";
const timeout = 15_000;

/** Where online orders are fulfilled from. */
async function onlineLocation(app: ShopifyApp): Promise<string> {
  const data = await graphql<{ locations: { nodes: { id: string; isActive: boolean; fulfillsOnlineOrders: boolean }[] } }>(app, "query { locations(first: 20) { nodes { id isActive fulfillsOnlineOrders } } }", {}, timeout);
  const active = data.locations.nodes.filter((l) => l.isActive);
  const location = active.find((l) => l.fulfillsOnlineOrders) ?? active[0];
  if (!location) throw new CatalogMismatch("Shopify has no active location");
  return location.id;
}

/** The product Shopify already has: the linked one, else the one holding the same SKUs. */
async function findProduct(app: ShopifyApp, product: CatalogProduct): Promise<ShopifyProduct | null> {
  const byId = async (id: string) => (await graphql<{ product: ShopifyProduct | null }>(app, `query($id: ID!) { product(id: $id) { ${productFields} } }`, { id }, timeout)).product;
  if (product.shopify_product_id) {
    const linked = await byId(product.shopify_product_id);
    if (linked) return linked;
  }
  const { productVariants } = await graphql<{ productVariants: { nodes: { sku: string | null; product: { id: string } }[] } }>(
    app,
    "query($q: String!) { productVariants(first: 100, query: $q) { nodes { sku product { id } } } }",
    { q: skuQuery(product.variants) },
    timeout
  );
  const skus = new Set(product.variants.map((v) => v.sku.toLowerCase()));
  const ids = [...new Set(productVariants.nodes.filter((n) => skus.has((n.sku ?? "").toLowerCase())).map((n) => n.product.id))];
  if (ids.length > 1) throw new CatalogMismatch("its SKUs are on several Shopify products");
  return ids[0] ? byId(ids[0]) : null;
}

/**
 * A free address for a new product, or the product itself when an earlier attempt made it and its answer was lost.
 * Read by address, which is exact at once; the SKU search can lag behind a product just made.
 */
async function freeHandle(app: ShopifyApp, product: CatalogProduct): Promise<{ handle: string } | { made: ShopifyProduct }> {
  const base = readableHandle(product);
  for (let attempt = 1; attempt <= 20; attempt++) {
    const handle = numberedHandle(base, attempt);
    const { productByIdentifier } = await graphql<{ productByIdentifier: ShopifyProduct | null }>(app, `query($handle: String!) { productByIdentifier(identifier: { handle: $handle }) { ${productFields} } }`, { handle }, timeout);
    if (!productByIdentifier) return { handle };
    if (holdsSku(product, productByIdentifier)) return { made: productByIdentifier };
  }
  throw new CatalogMismatch(`no free address for "${base}"`);
}

async function createProduct(app: ShopifyApp, product: CatalogProduct, handle: string, locationId: string): Promise<ShopifyProduct> {
  // No identifier: with one, productSet would overwrite the product that holds this address.
  const { productSet } = await graphql<{ productSet: UserErrors & { product: ShopifyProduct | null } }>(
    app,
    `mutation($input: ProductSetInput!) { productSet(input: $input, synchronous: true) { product { ${productFields} } userErrors { field message } } }`,
    { input: { ...newProductInput(product, locationId), handle } },
    30_000
  );
  accepted(productSet);
  if (!productSet.product) throw new CatalogMismatch("Shopify did not return the product");
  return productSet.product;
}

/** Puts a new draft in the Online Store channel, so making it active is the only step left. Optional: the merchant can tick it. */
async function addToOnlineStore(app: ShopifyApp, productId: string) {
  const { publications } = await graphql<{ publications: { nodes: { id: string; catalog: { title: string } | null }[] } }>(app, "query { publications(first: 20, catalogType: APP) { nodes { id catalog { title } } } }", {}, timeout);
  const online = publications.nodes.find((p) => /online store/i.test(p.catalog?.title ?? ""));
  if (!online) throw new CatalogMismatch("Online Store channel not found");
  const { publishablePublish } = await graphql<{ publishablePublish: UserErrors }>(
    app,
    "mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }",
    { id: productId, input: [{ publicationId: online.id }] },
    timeout
  );
  accepted(publishablePublish);
}

async function updateProduct(app: ShopifyApp, product: CatalogProduct, shopify: ShopifyProduct, locationId: string) {
  const { found, toCreate } = matchVariants(product, shopify);
  const created = createInputs(product, toCreate, shopify, locationId);
  if (found.length) {
    const { productVariantsBulkUpdate } = await graphql<{ productVariantsBulkUpdate: UserErrors }>(
      app,
      "mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { field message } } }",
      { id: shopify.id, variants: updateInputs(found) },
      timeout
    );
    accepted(productVariantsBulkUpdate);
    const { inventorySetQuantities } = await graphql<{ inventorySetQuantities: UserErrors }>(
      app,
      "mutation($input: InventorySetQuantitiesInput!, $key: String!) { inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } } }",
      // changeFromQuantity null: Merchant OS holds the stock, whatever Shopify shows.
      { key: randomUUID(), input: { name: "available", reason: "correction", quantities: found.map(({ variant, node }) => ({ inventoryItemId: node.inventoryItem.id, locationId, quantity: variant.quantity, changeFromQuantity: null })) } },
      timeout
    );
    accepted(inventorySetQuantities);
  }
  let added: { variant: CatalogProduct["variants"][number]; node: VariantNode }[] = [];
  if (created.length) {
    const { productVariantsBulkCreate } = await graphql<{ productVariantsBulkCreate: UserErrors & { productVariants: VariantNode[] | null } }>(
      app,
      "mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkCreate(productId: $id, variants: $variants) { productVariants { id sku inventoryItem { id } selectedOptions { name value } } userErrors { field message } } }",
      { id: shopify.id, variants: created },
      timeout
    );
    accepted(productVariantsBulkCreate);
    added = matchVariants({ ...product, variants: toCreate }, { ...shopify, variants: { nodes: productVariantsBulkCreate.productVariants ?? [] } }).found;
  }
  return [...found, ...added];
}

/** Sends every product that differs. Never throws. Repeats while something changed meanwhile; a product that fails waits for the next run. */
export async function syncProducts(admin: Admin, app: ShopifyApp, organizationId: string, storeId: string, { force = false, limit = 30 } = {}): Promise<{ sent: number; failed: number }> {
  const failed: string[] = [];
  let sent = 0;
  let locationId: string | null = null;
  for (let i = 0; i < limit; i++) {
    const { data } = await admin.rpc("claim_shopify_product", { p_store_id: storeId, p_force: force, p_skip: failed });
    const product = data as unknown as CatalogProduct | null;
    if (!product) break;
    let shopifyId = "";
    const finish = (rows: ReturnType<typeof sentRows>, error: string) =>
      admin.rpc("finish_shopify_product", { p_store_id: storeId, p_product_id: product.product_id, p_shopify_product_id: shopifyId, p_variants: rows as unknown as Json, p_error: error });
    try {
      locationId ??= await onlineLocation(app);
      let existing = await findProduct(app, product);
      let handle = "";
      if (!existing && product.variants.some((v) => v.live)) {
        const place = await freeHandle(app, product);
        if ("made" in place) existing = place.made;
        else handle = place.handle;
      }
      let pairs: Awaited<ReturnType<typeof updateProduct>> = [];
      if (existing) {
        shopifyId = existing.id;
        pairs = await updateProduct(app, product, existing, locationId);
      } else if (handle) {
        const created = await createProduct(app, product, handle, locationId);
        shopifyId = created.id;
        pairs = matchVariants({ ...product, variants: product.variants.map((v) => ({ ...v, shopify_variant_id: null })) }, created).found;
        await addToOnlineStore(app, created.id).catch((error: unknown) =>
          reportSystemEvent(admin, organizationId, "other", `${product.name} is in Shopify as a draft: tick "Online Store" there before you make it active`, { reason: error instanceof Error ? error.message : "" })
        );
      }
      const rows = sentRows(pairs);
      const { error } = await finish([...rows, ...goneRows(product, rows)], "");
      if (error) throw new Error(error.message);
      sent++;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      failed.push(product.product_id);
      await finish([], message);
      await reportSystemEvent(admin, organizationId, "other", `Not updated in Shopify: ${product.name}: ${message}`);
    }
  }
  return { sent, failed: failed.length };
}

/** After the answer is sent: brings the business's Shopify stores up to date: orders cancelled on either side, then products, prices and stock. Call it wherever products, prices, stock or open orders change. */
export function syncProductsSoon(organizationId: string) {
  after(async () => {
    try {
      const admin = createSupabaseAdminClient();
      if (!admin) return;
      const { data: stores } = await admin.from("stores").select("id").eq("organization_id", organizationId).eq("is_active", true);
      for (const store of stores ?? []) {
        const app = await loadShopifyApp(admin, store.id);
        if (!app) continue;
        // First: the pieces of an order cancelled there are in the stock sent next.
        await cancelledInShopify(admin, app, organizationId, store.id);
        // Together: a slow cancellation must not hold back the stock.
        await Promise.all([cancelInShopify(admin, app, organizationId, store.id), app.sendsStock ? syncProducts(admin, app, organizationId, store.id) : null]);
      }
    } catch {
      // Nothing is lost: what differs is found again at the next change.
    }
  });
}
