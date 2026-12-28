import "server-only";
import { toCents } from "./stores";
import { orderCreateVariables, refTag, shopDomainPattern, type ShopifyVariant } from "./shopify-form";

// Calls to Shopify's Admin API with the merchant's own app (client credentials
// grant: the token lasts 24 hours and is asked for again with the same keys).

export type ShopifyApp = {
  shopDomain: string;
  clientId: string;
  clientSecret: string;
  /** Merchant OS sends the stock, so an order must not change it in Shopify a second time. */
  sendsStock?: boolean;
};
export class ShopifyError extends Error {
  constructor(message: string, readonly kind: "auth" | "rejected" | "unavailable") {
    super(message);
  }
}

const apiVersion = "2026-10";
const tokens = new Map<string, { token: string; scopes: string[]; expiresAt: number }>();
const cacheKey = (app: ShopifyApp) => `${app.shopDomain}:${app.clientId}:${app.clientSecret}`;

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ShopifyError("Shopify did not answer", "unavailable");
  }
}

async function getToken(app: ShopifyApp, timeoutMs: number) {
  if (!shopDomainPattern.test(app.shopDomain)) throw new ShopifyError("invalid shop address", "auth");
  const cached = tokens.get(cacheKey(app));
  if (cached && cached.expiresAt > Date.now()) return cached;
  const response = await request(
    `https://${app.shopDomain}/admin/oauth/access_token`,
    { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: app.clientId, client_secret: app.clientSecret }) },
    timeoutMs
  );
  if (response.status >= 500 || response.status === 429) throw new ShopifyError(`Shopify answered ${response.status}`, "unavailable");
  const data = (await response.json().catch(() => null)) as { access_token?: string; scope?: string; expires_in?: number } | null;
  if (!response.ok || !data?.access_token) throw new ShopifyError(`Shopify refused the keys (${response.status})`, "auth");
  const entry = { token: data.access_token, scopes: (data.scope ?? "").split(","), expiresAt: Date.now() + Math.max((data.expires_in ?? 0) - 600, 60) * 1000 };
  tokens.set(cacheKey(app), entry);
  return entry;
}

export async function graphql<T>(app: ShopifyApp, query: string, variables: unknown, timeoutMs: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { token } = await getToken(app, timeoutMs);
    const response = await request(
      `https://${app.shopDomain}/admin/api/${apiVersion}/graphql.json`,
      { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query, variables }) },
      timeoutMs
    );
    if (response.status === 401 && attempt === 0) {
      tokens.delete(cacheKey(app));
      continue;
    }
    if (response.status === 401 || response.status === 403) throw new ShopifyError(`Shopify refused access (${response.status})`, "auth");
    if (!response.ok) throw new ShopifyError(`Shopify answered ${response.status}`, "unavailable");
    const body = (await response.json().catch(() => null)) as { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] } | null;
    if (body?.errors?.length) {
      const denied = body.errors.some((e) => e.extensions?.code === "ACCESS_DENIED");
      // A token taken before the merchant approved new permissions does not carry them.
      if (denied && attempt === 0) {
        tokens.delete(cacheKey(app));
        continue;
      }
      const throttled = body.errors.some((e) => e.extensions?.code === "THROTTLED");
      throw new ShopifyError(body.errors.map((e) => e.message).join("; ").slice(0, 400), denied ? "auth" : throttled ? "unavailable" : "rejected");
    }
    if (!body?.data) throw new ShopifyError("unreadable answer from Shopify", "unavailable");
    return body.data;
  }
}

export const requiredScopes = ["read_products", "write_orders"];
/** Extra permissions for sending products, prices and stock. */
export const productScopes = ["write_products", "write_inventory", "read_locations", "read_publications", "write_publications"];

/** Throws when Shopify refused a change. */
export function accepted(answer: { userErrors: { field: string[] | null; message: string }[] }) {
  if (answer.userErrors.length) throw new ShopifyError(answer.userErrors.map((e) => `${e.field?.join(".") ?? ""} ${e.message}`.trim()).join("; ").slice(0, 400), "rejected");
}

/** Tests the keys before they are saved. Returns the permissions that are missing (a write permission includes its read). */
export async function checkShopifyApp(app: ShopifyApp, needed: string[] = requiredScopes): Promise<{ missing: string[] }> {
  tokens.delete(cacheKey(app));
  const { scopes } = await getToken(app, 8000);
  return { missing: needed.filter((scope) => !scopes.includes(scope) && !scopes.includes(scope.replace("read_", "write_"))) };
}

/** null when the variant does not exist any more. */
export async function fetchVariant(app: ShopifyApp, variantId: string): Promise<ShopifyVariant | null> {
  type Answer = { productVariant: { sku: string | null; title: string; price: string; availableForSale: boolean; product: { title: string; status: string; hasOnlyDefaultVariant: boolean } } | null };
  const { productVariant: v } = await graphql<Answer>(
    app,
    "query($id: ID!) { productVariant(id: $id) { sku title price availableForSale product { title status hasOnlyDefaultVariant } } }",
    { id: `gid://shopify/ProductVariant/${variantId}` },
    3500
  );
  if (!v) return null;
  return {
    sku: v.sku ?? "",
    title: v.product.hasOnlyDefaultVariant ? v.product.title : `${v.product.title} ${v.title}`,
    priceCents: toCents(v.price),
    available: v.availableForSale && v.product.status === "ACTIVE"
  };
}

export type ShopifyOrderRef = { id: string; name: string };

/** Looks for an order already created by an earlier attempt whose answer was lost. */
export async function findOrder(app: ShopifyApp, ref: string): Promise<ShopifyOrderRef | null> {
  const data = await graphql<{ orders: { nodes: ShopifyOrderRef[] } }>(app, "query($q: String!) { orders(first: 1, query: $q) { nodes { id name } } }", { q: `tag:'${refTag(ref)}'` }, 8000);
  return data.orders.nodes[0] ?? null;
}

export async function createOrder(app: ShopifyApp, variables: ReturnType<typeof orderCreateVariables>): Promise<ShopifyOrderRef> {
  type Answer = { orderCreate: { order: ShopifyOrderRef | null; userErrors: { field: string[] | null; message: string }[] } };
  const { orderCreate } = await graphql<Answer>(
    app,
    "mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) { orderCreate(order: $order, options: $options) { order { id name } userErrors { field message } } }",
    variables,
    15000
  );
  if (!orderCreate.order) throw new ShopifyError(orderCreate.userErrors.map((e) => `${e.field?.join(".") ?? ""} ${e.message}`.trim()).join("; ").slice(0, 400) || "order refused", "rejected");
  return orderCreate.order;
}

export type CancelState = "gone" | "cancelled" | "open";

/** gone: deleted in Shopify, or never there. */
export async function orderState(app: ShopifyApp, id: string): Promise<CancelState> {
  const { order } = await graphql<{ order: { cancelledAt: string | null } | null }>(app, "query($id: ID!) { order(id: $id) { cancelledAt } }", { id }, 8000);
  return !order ? "gone" : order.cancelledAt ? "cancelled" : "open";
}

/** Which of these orders are cancelled in Shopify. One deleted there is not one of them. */
export async function cancelledAmong(app: ShopifyApp, ids: string[]): Promise<string[]> {
  type Answer = { nodes: ({ id?: string; cancelledAt?: string | null } | null)[] };
  const { nodes } = await graphql<Answer>(app, "query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id cancelledAt } } }", { ids }, 8000);
  return nodes.flatMap((n) => (n?.id && n.cancelledAt ? [n.id] : []));
}

/**
 * Cancels an unpaid order, without a message to the customer. Shopify gives the pieces back only when it
 * holds the stock itself; when Merchant OS sends the stock, the figure sent next already includes them.
 */
export async function cancelOrder(app: ShopifyApp, id: string, note: string): Promise<void> {
  type Answer = { orderCancel: { orderCancelUserErrors: { field: string[] | null; message: string }[] } };
  const { orderCancel } = await graphql<Answer>(
    app,
    "mutation($id: ID!, $restock: Boolean!, $note: String) { orderCancel(orderId: $id, reason: OTHER, restock: $restock, notifyCustomer: false, staffNote: $note) { orderCancelUserErrors { field message } } }",
    { id, restock: !app.sendsStock, note },
    15000
  );
  accepted({ userErrors: orderCancel.orderCancelUserErrors });
}
