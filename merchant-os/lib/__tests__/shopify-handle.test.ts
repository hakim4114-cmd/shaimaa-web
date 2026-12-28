import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogProduct, CatalogVariant } from "@/lib/integrations/shopify-catalog";
import { numberedHandle, readableHandle } from "@/lib/integrations/shopify-handle";

const calls: { query: string; variables: Record<string, unknown> }[] = [];
const taken = new Map<string, string>(); // address → SKU of the product there
let bySku: string | null = null;
vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: () => undefined }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: () => null }));
vi.mock("@/lib/data/system-events", () => ({ reportSystemEvent: vi.fn() }));
vi.mock("@/lib/integrations/shopify-push", () => ({ cancelInShopify: vi.fn(), loadShopifyApp: vi.fn() }));
vi.mock("@/lib/integrations/shopify-api", () => {
  const item = (id: string, sku: string) => ({ id, options: [{ id: "o", name: "اللون" }], variants: { nodes: [{ id: `v-${id}`, sku, inventoryItem: { id: `i-${id}` }, selectedOptions: [] }] } });
  return {
    accepted: (answer: { userErrors: unknown[] }) => { if (answer.userErrors.length) throw new Error("refused"); },
    graphql: async (_app: unknown, query: string, variables: Record<string, unknown>) => {
      calls.push({ query, variables });
      if (query.includes("locations(")) return { locations: { nodes: [{ id: "loc", isActive: true, fulfillsOnlineOrders: true }] } };
      if (query.includes("productVariants(")) return { productVariants: { nodes: bySku ? [{ sku: "P-01", product: { id: bySku } }] : [] } };
      if (query.includes("productByIdentifier")) {
        const sku = taken.get(variables.handle as string);
        return { productByIdentifier: sku ? item(`at-${variables.handle}`, sku) : null };
      }
      if (query.includes("productSet(")) return { productSet: { product: item("new", "P-01"), userErrors: [] } };
      if (query.includes("publications(")) return { publications: { nodes: [{ id: "pub", catalog: { title: "Online Store" } }] } };
      if (query.includes("product(id")) return { product: item(variables.id as string, "P-01") };
      const mutation = /\{ (\w+)\(/.exec(query)?.[1] ?? "";
      return { [mutation]: { userErrors: [] } };
    }
  };
});

const variant = (over: Partial<CatalogVariant> = {}): CatalogVariant => ({
  variant_id: "v1", sku: "P-01", title: "L / أسود", option_values: { المقاس: "L", اللون: "أسود" }, price_cents: 20000, live: true, quantity: 3, shopify_variant_id: null, inventory_item_id: null, ...over
});
const product = (name = "حزام جلدي", variants = [variant()], over: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: "55a8db17-3dd2-4ca3-9862-2840672b890f", name, description: "", options: [{ name: "اللون", values: [] }], shopify_product_id: null, variants, ...over
});

describe("readable address", () => {
  const brown = variant({ variant_id: "v2", sku: "P-02", title: "بني", option_values: { اللون: "بني" } });
  it.each([
    ["حزام جلدي", [variant()], "leather-belt-black"],
    ["حزام جلدي", [variant({ option_values: {} })], "leather-belt-black"],
    ["حزام جلدي", [variant(), brown], "leather-belt"],
    ["حزام جلدي", [variant(), { ...brown, live: false }], "leather-belt-black"],
    ["الحزام الجلديّ الأسود", [variant()], "leather-belt-black"],
    ["محفظة رجالية من الجلد", [variant(), brown], "leather-mens-wallet"],
    ["حقيبة ظهر جلدية", [brown], "leather-backpack-brown"],
    ["Ceinture en Cuir Été", [variant(), brown], "ceinture-en-cuir-ete"],
    ["Black Belt", [variant()], "belt-black"],
    ["حزام الأطلس", [variant()], "belt-p-01"],
    ["قلم", [variant({ sku: "PEN BLK/1" })], "pen-blk-1"],
    ["قلم", [variant({ sku: "قلم" })], "product"]
  ])("%s", (name, variants, expected) => expect(readableHandle(product(name, variants))).toBe(expected));
  it("is always a valid address", () => {
    for (const name of ["", "—", "ⵎⴰⵜⵉⵏ", "a".repeat(300), "حزام 🙂 جلدي"]) expect(readableHandle(product(name))).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });
  it("numbers the next ones", () => expect([1, 2, 3].map((n) => numberedHandle("belt", n))).toEqual(["belt", "belt-2", "belt-3"]));
});

describe("sending a new product", () => {
  beforeEach(() => { calls.length = 0; taken.clear(); bySku = null; });
  afterEach(() => vi.clearAllMocks());
  const send = async (item: CatalogProduct) => {
    const { syncProducts } = await import("@/lib/integrations/shopify-products");
    let given = false;
    const rpc = vi.fn(async (name: string) => (name === "claim_shopify_product" && !given ? ((given = true), { data: item, error: null }) : { data: null, error: null }));
    const result = await syncProducts({ rpc } as never, { sendsStock: true } as never, "org", "store");
    return { result, sets: calls.filter((c) => c.query.includes("productSet(")), finish: rpc.mock.calls.find(([n]) => n === "finish_shopify_product") as unknown as [string, { p_shopify_product_id: string }] };
  };
  it("uses the readable address and never names a product to overwrite", async () => {
    const { result, sets } = await send(product());
    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(sets).toHaveLength(1);
    expect(sets[0]?.variables).toMatchObject({ input: { handle: "leather-belt-black", status: "DRAFT" } });
    expect(sets[0]?.query).not.toContain("identifier");
  });
  it("takes the next number when other products hold the address", async () => {
    taken.set("leather-belt-black", "OTHER").set("leather-belt-black-2", "OTHER-2");
    const { sets } = await send(product());
    expect(sets[0]?.variables).toMatchObject({ input: { handle: "leather-belt-black-3" } });
  });
  it("after a lost answer finds the product already made, even before the SKU search knows it", async () => {
    taken.set("leather-belt-black", "p-01");
    const { sets, finish } = await send(product());
    expect(sets).toHaveLength(0);
    expect(finish[1].p_shopify_product_id).toBe("at-leather-belt-black");
  });
  it("never touches the address of a product already in Shopify", async () => {
    bySku = "old";
    await send(product("اسم جديد"));
    await send(product("اسم جديد", [variant()], { shopify_product_id: "old" }));
    expect(calls.some((c) => c.query.includes("productSet(") || JSON.stringify(c.variables).includes("handle"))).toBe(false);
  });
});
