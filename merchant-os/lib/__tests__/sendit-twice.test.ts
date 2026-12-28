import { beforeEach, describe, expect, it, vi } from "vitest";
import { shipOrder } from "@/lib/shipping/ship-order";

vi.mock("server-only", () => ({}));
type Problem = { organization_id: string; order_id: string; source: string; details: { explain?: string }; resolved_at: string | null };
const world = vi.hoisted(() => ({ problems: [] as unknown[] }));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    rpc: async (_: string, a: Record<string, unknown>) => (world.problems.push({ organization_id: a.p_organization_id, order_id: a.p_order_id, source: a.p_source, details: a.p_details, resolved_at: null }), { data: null, error: null }),
    from: () => {
      let rows = world.problems as Record<string, unknown>[];
      const chain: Record<string, unknown> = {};
      chain.select = chain.limit = () => chain;
      chain.eq = (c: string, v: unknown) => ((rows = rows.filter((r) => (c === "details->>explain" ? (r.details as { explain?: string }).explain : r[c]) === v)), chain);
      chain.is = chain.eq;
      chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null });
      return chain;
    }
  })
}));

let account = 0;
/** Sendit; `answer` decides what comes back for a new parcel, which exists there unless `lost` is before it. */
function sendit(answer: { create?: "ok" | "timeout" | "500" | "refused"; login?: "ok" | "down"; remove?: "ok" | "down" }) {
  const created: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith("/login")) return answer.login === "down" ? Promise.reject(new Error("down")) : json({ success: true, data: { token: "t" } });
    if (init.method === "DELETE") {
      if (answer.remove === "down") return Promise.reject(new Error("down"));
      created.pop();
      return json({ success: true });
    }
    if (answer.create === "refused") return json({ success: false, message: "Téléphone invalide" }, 422);
    created.push(url);
    if (answer.create === "timeout") return Promise.reject(new Error("timeout"));
    if (answer.create === "500") return json({}, 500);
    return json({ success: true, data: { code: "DH1", fee: 19, status: "PENDING" } });
  });
  return { created, set: (next: typeof answer) => Object.assign(answer, next) };
}
const order = { id: "o1", orderNumber: "ORD-000001", status: "confirmed", cityId: null, city: "Kénitra", codAmountCents: 20000, notes: "", items: [], contact: { fullName: "A", phone: "+212611000001", address: "x" } };
function ship(registered: "ok" | "refused" = "ok") {
  const chain: Record<string, unknown> = {};
  chain.select = chain.eq = chain.neq = () => chain;
  chain.maybeSingle = async () => ({ data: null });
  const supabase = { from: () => chain, rpc: async () => ({ error: registered === "ok" ? null : { message: "ORDER_NOT_SHIPPABLE" } }) };
  const keys = { publicKey: `pk${account}`, secretKey: "sk" };
  return shipOrder({ supabase, organizationId: "org" } as never, { id: "p", settings: {} } as never, keys, order as never, { id: "42", name: "Kénitra", feeCents: 1900 });
}
beforeEach(() => {
  account++;
  world.problems.length = 0;
  vi.unstubAllGlobals();
});

describe("Sendit answers late or not at all", () => {
  it.each(["timeout", "500"] as const)("after a %s the order is not sent a second time until the owner has looked", async (create) => {
    const carrier = sendit({ create });
    expect((await ship()).error).toBe("SENDIT_PARCEL_UNSURE");
    carrier.set({ create: "ok" });
    expect((await ship()).error).toBe("SENDIT_PARCEL_UNSURE");
    expect(carrier.created).toHaveLength(1);
    expect(world.problems).toHaveLength(1);
    // Marked as handled in Problems: free to send.
    (world.problems[0] as Problem).resolved_at = "2026-12-29";
    expect((await ship()).code).toBe("DH1");
  });
  it("is also in doubt when a parcel refused here could not be deleted there", async () => {
    const carrier = sendit({ remove: "down" });
    expect((await ship("refused")).error).toBe("SENDIT_PARCEL_UNSURE");
    await ship();
    expect(carrier.created).toHaveLength(1);
  });
  it("stays free to retry when nothing can have been created", async () => {
    const carrier = sendit({ login: "down" });
    expect((await ship()).error).toBe("SENDIT_UNAVAILABLE");
    carrier.set({ login: "ok", create: "refused" });
    expect((await ship()).error).toBe("SENDIT_REJECTED");
    carrier.set({ create: "ok" });
    expect((await ship("refused")).error).toBe("ORDER_NOT_SHIPPABLE");
    expect((await ship()).code).toBe("DH1");
    expect(world.problems).toEqual([]);
  });
});
