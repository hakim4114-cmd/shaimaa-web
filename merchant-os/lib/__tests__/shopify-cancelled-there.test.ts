import { beforeEach, describe, expect, it, vi } from "vitest";
import * as push from "@/lib/integrations/shopify-push";

vi.mock("server-only", () => ({}));
const cancelledThere = (admin: unknown) => (push as unknown as { cancelledInShopify: (...a: unknown[]) => Promise<void> }).cancelledInShopify(admin, { shopDomain: "x.myshopify.com", clientId: "c", clientSecret: "s", sendsStock: true }, "org", "store");

function database(open: string[]) {
  const calls: [string, Record<string, unknown>][] = [];
  const rpc = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    return { data: name === "shopify_open_orders" ? open.map((id) => ({ external_order_id: `e-${id}`, shopify_order_id: id })) : "cancelled", error: null };
  };
  return { admin: { rpc }, of: (name: string) => calls.filter((c) => c[0] === name).map((c) => c[1]) };
}
function shop(nodes: unknown[] | number) {
  const asked: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("oauth")) return new Response(JSON.stringify({ access_token: "t", scope: "write_orders", expires_in: 86400 }));
    asked.push(JSON.parse(String(init.body)).variables);
    return typeof nodes === "number" ? new Response("", { status: nodes }) : new Response(JSON.stringify({ data: { nodes } }));
  });
  return asked;
}
beforeEach(() => vi.unstubAllGlobals());

describe("orders cancelled in Shopify", () => {
  it("asks once for all open orders and cancels here only the cancelled ones", async () => {
    const db = database(["1", "2", "3"]);
    const asked = shop([{ id: "1", cancelledAt: null }, { id: "2", cancelledAt: "2026-12-28T00:00:00Z" }, null]);
    await cancelledThere(db.admin);
    expect(asked).toEqual([{ ids: ["1", "2", "3"] }]);
    // 3 was deleted in Shopify: not a cancellation.
    expect(db.of("cancelled_in_shopify")).toEqual([{ p_store_id: "store", p_external_order_id: "e-2" }]);
  });
  it("does not ask when nothing is open", async () => {
    const asked = shop([]);
    await cancelledThere(database([]).admin);
    expect(asked).toEqual([]);
  });
  it("changes nothing when Shopify does not answer, and says so when it refuses", async () => {
    const db = database(["1"]);
    shop(503);
    await cancelledThere(db.admin);
    expect(db.of("report_system_event")).toEqual([]);
    shop(403);
    await cancelledThere(db.admin);
    expect(db.of("report_system_event")).toHaveLength(1);
    expect(db.of("cancelled_in_shopify")).toEqual([]);
  });
});
