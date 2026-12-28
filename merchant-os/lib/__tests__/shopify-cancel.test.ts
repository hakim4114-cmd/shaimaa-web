import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelInShopify } from "@/lib/integrations/shopify-push";

vi.mock("server-only", () => ({}));

const claimed = { external_order_id: "e1", external_id: "form:0123456789abcdef", shopify_order_id: "gid://shopify/Order/1", shopify_number: "#1001", order_id: "o1", number: "ORD-000001" };
type Claim = typeof claimed | (Omit<typeof claimed, "shopify_order_id"> & { shopify_order_id: null });

/** A database that hands out each order once, as claim_shopify_cancel does. */
function database(orders: Claim[]) {
  const left = [...orders];
  const calls: [string, Record<string, unknown>][] = [];
  const rpc = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    return { data: name === "claim_shopify_cancel" ? (left.shift() ?? null) : null, error: null };
  };
  return { admin: { rpc } as unknown as Parameters<typeof cancelInShopify>[0], of: (name: string) => calls.filter((c) => c[0] === name).map((c) => c[1]) };
}

/** A shop with one order. `cancelAfter`: state checks before a cancellation shows; `refuse`: Shopify says no. */
function shop({ order = "open" as "open" | "cancelled" | "gone", cancelAfter = 0, refuse = "", down = false } = {}) {
  const sent: { id: string; restock: boolean }[] = [];
  let state = order;
  let checks = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("oauth")) return answer({ access_token: "t", scope: "write_orders", expires_in: 86400 });
    if (down) return new Response("", { status: 503 });
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes("orderCancel(")) {
      if (refuse) return answer({ data: { orderCancel: { orderCancelUserErrors: [{ field: null, message: refuse }] } } });
      sent.push(variables);
      state = "cancelled";
      return answer({ data: { orderCancel: { orderCancelUserErrors: [] } } });
    }
    if (query.includes("orders(first")) return answer({ data: { orders: { nodes: state === "gone" ? [] : [{ id: "gid://shopify/Order/9", name: "#1009" }] } } });
    const shown = state === "cancelled" && sent.length && checks++ < cancelAfter ? "open" : state;
    return answer({ data: { order: shown === "gone" ? null : { cancelledAt: shown === "cancelled" ? "2026-12-28T00:00:00Z" : null } } });
  });
  return sent;
}
const app = (sendsStock: boolean) => ({ shopDomain: "x.myshopify.com", clientId: "client_0123456789", clientSecret: "secret_0123456789", sendsStock });
const run = (db: ReturnType<typeof database>, sendsStock = true) => cancelInShopify(db.admin, app(sendsStock), "org", "store", { waitMs: 1 });

beforeEach(() => vi.unstubAllGlobals());

describe("an order cancelled here", () => {
  it("is cancelled in Shopify once, and Merchant OS alone gives the stock back when it sends the stock", async () => {
    const db = database([claimed]);
    const sent = shop();
    expect(await run(db)).toEqual({ done: 1, failed: 0 });
    expect(sent).toEqual([{ id: claimed.shopify_order_id, restock: false, note: "Merchant OS ORD-000001" }]);
    expect(db.of("finish_shopify_cancel")).toEqual([{ p_external_order_id: "e1", p_error: "" }]);
    expect(db.of("report_system_event")).toEqual([]);
  });
  it("lets Shopify give the stock back when Shopify holds it", async () => {
    const sent = shop();
    await run(database([claimed]), false);
    expect(sent[0]?.restock).toBe(true);
  });
  it("sends nothing when it is already cancelled or deleted there", async () => {
    for (const order of ["cancelled", "gone"] as const) {
      const sent = shop({ order });
      expect(await run(database([claimed]), false)).toEqual({ done: 1, failed: 0 });
      expect(sent).toEqual([]);
    }
  });
  it("finds the order by its tag when the answer to its creation was lost", async () => {
    const sent = shop();
    await run(database([{ ...claimed, shopify_order_id: null }]));
    expect(sent[0]?.id).toBe("gid://shopify/Order/9");
  });
  it("waits until Shopify shows it cancelled", async () => {
    shop({ cancelAfter: 3 });
    expect(await run(database([claimed]))).toEqual({ done: 1, failed: 0 });
  });
  it("records a refusal, an outage and an unfinished cancellation in Problems, on the order, and keeps it to do", async () => {
    for (const [setup, reason] of [[{ refuse: "Cannot cancel a fulfilled order" }, /fulfilled/], [{ down: true }, /503/], [{ cancelAfter: 99 }, /still open/]] as const) {
      const db = database([claimed]);
      shop(setup);
      expect(await run(db)).toEqual({ done: 0, failed: 1 });
      expect(db.of("finish_shopify_cancel")[0]?.p_error).toMatch(reason);
      expect(db.of("report_system_event")).toEqual([expect.objectContaining({ p_source: "shopify_cancel", p_order_id: "o1", p_message: expect.stringMatching(reason) })]);
    }
  });
});
