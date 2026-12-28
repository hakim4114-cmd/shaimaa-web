import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mcp/[token]/route";
import { assistantTools } from "@/lib/assistant/tools";
import { assistantWriteTools, parseWriteArgs, writeErrorMessage } from "@/lib/assistant/write-tools";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ rpc }) }));
vi.mock("@/lib/integrations/shopify-products", () => ({ syncProductsSoon: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: () => null }));
vi.mock("@/lib/supabase/config", () => ({ getSupabasePublicConfig: () => ({ url: "http://localhost", anonKey: "anon" }) }));

const token = "t".repeat(43);
const wallet = {
  name: "محفظة (نموذج للاختبار)",
  option_name: "اللون",
  variants: [
    { sku: "TST-WAL-BRN", label: "بني", price_cents: 10000 },
    { sku: "TST-WAL-BLK", label: "أسود", price_cents: 10000 }
  ]
};

async function send(method: string, params?: unknown, withToken = token) {
  const request = new Request("http://localhost/api/mcp/x", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const response = await POST(request as NextRequest, { params: Promise.resolve({ token: withToken }) });
  return { status: response.status, body: await response.json() };
}
const call = async (name: string, args: unknown) => (await send("tools/call", { name, arguments: args })).body.result;

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: { ok: true }, error: null });
});

describe("MCP server", () => {
  it("no longer calls itself read-only and names the write tools", async () => {
    const { instructions } = (await send("initialize")).body.result;
    expect(instructions).not.toMatch(/read-only/i);
    for (const tool of assistantWriteTools) expect(instructions).toContain(tool.name);
  });

  it("lists the read tools as they were, then the write tools", async () => {
    const { tools } = (await send("tools/list")).body.result;
    expect(tools.slice(0, assistantTools.length)).toEqual(assistantTools);
    expect(tools.slice(assistantTools.length).map((t: { name: string }) => t.name)).toEqual(["add_product", "update_variant", "adjust_stock"]);
  });

  it("sends reads and writes to their own function, with the same credential", async () => {
    await call("stock", {});
    await call("add_product", wallet);
    const p_token_hash = createHash("sha256").update(token).digest("hex");
    expect(rpc.mock.calls).toEqual([
      ["assistant_call", { p_token_hash, p_tool: "stock", p_args: {} }],
      ["assistant_write", { p_token_hash, p_tool: "add_product", p_args: wallet }]
    ]);
  });

  it("refuses a malformed link before reaching the database", async () => {
    expect((await send("tools/call", { name: "add_product", arguments: wallet }, "short")).status).toBe(404);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("explains invalid input without calling the database", async () => {
    const result = await call("adjust_stock", { sku: "TST-WAL-BRN", quantity: -1, reason: "receipt" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only a correction can remove pieces");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("explains refusals from the database, and a revoked link", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: "P0001", message: "SKU_EXISTS", details: "TST-WAL-BRN" } });
    expect((await call("add_product", wallet)).content[0].text).toContain("already exists (TST-WAL-BRN)");
    rpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "INVALID_TOKEN" } });
    expect((await call("add_product", wallet)).content[0].text).toContain("Access refused");
  });
});

describe("parseWriteArgs", () => {
  const variant = { sku: "A-1", price_cents: 10000 };
  const error = (tool: "add_product" | "update_variant" | "adjust_stock", args: unknown) => parseWriteArgs(tool, args).error ?? "accepted";

  it("add_product", () => {
    expect(parseWriteArgs("add_product", wallet)).toEqual({ args: wallet });
    expect(error("add_product", undefined)).toContain("name is required");
    expect(error("add_product", { name: "X", variants: [] })).toContain("at least one variant");
    expect(error("add_product", { name: "X", variants: [{ ...variant, sku: "محفظة" }] })).toContain("variants.0.sku: sku must be");
    expect(error("add_product", { name: "X", variants: [{ sku: "A-1" }] })).toContain("variants.0.price_cents: price_cents must be a whole number");
    expect(error("add_product", { name: "X", variants: [{ sku: "A-1", price_cents: 99.5 }] })).toContain("whole number");
    expect(error("add_product", { name: "X", variants: [{ sku: "A-1", price_cents: "100" }] })).toContain("whole number");
    expect(error("add_product", { name: "X", variants: [{ sku: "A-1", price: 100 }] })).toContain("price");
    expect(error("add_product", { name: "X", variants: [{ ...variant, opening_quantity: -1 }] })).toContain("at least 0");
    expect(error("add_product", { name: "X", variants: [{ ...variant, label: "a" }, { sku: "a-1", price_cents: 1, label: "b" }] })).toContain("SKU A-1 is given twice");
    expect(error("add_product", { name: "X", variants: [variant, { sku: "A-2", price_cents: 1 }] })).toContain("needs a label");
    expect(error("add_product", { name: "X", variants: [{ ...variant, label: "a" }, { sku: "A-2", price_cents: 1, label: "A" }] })).toContain("same label");
    expect(error("add_product", { name: "X", variants: [{ ...variant, label: "a، b" }] })).toContain("comma");
  });

  it("update_variant", () => {
    expect(parseWriteArgs("update_variant", { sku: "A-1", cost_cents: null })).toEqual({ args: { sku: "A-1", cost_cents: null } });
    expect(error("update_variant", { sku: "A-1" })).toContain("at least one of");
    expect(error("update_variant", { price_cents: 1 })).toContain("sku is required");
    expect(error("update_variant", { sku: "A-1", price_cents: 0 })).toContain("at least 1");
    expect(error("update_variant", { sku: "A-1", label: " " })).toContain("must not be empty");
  });

  it("adjust_stock", () => {
    expect(error("adjust_stock", { sku: "A-1", quantity: -2, reason: "correction" })).toBe("accepted");
    expect(error("adjust_stock", { sku: "A-1", quantity: 0, reason: "correction" })).toContain("must not be 0");
    expect(error("adjust_stock", { sku: "A-1", quantity: 1, reason: "gift" })).toContain("receipt, correction or return");
    expect(error("adjust_stock", { sku: "A-1", quantity: -1, reason: "return" })).toContain("only a correction");
  });
});

describe("writeErrorMessage", () => {
  it("never shows an unknown database error, and does not claim nothing changed", () => {
    const text = writeErrorMessage({ message: "secret internals" });
    expect(text).not.toContain("secret");
    expect(text).toContain("could not be confirmed");
  });
});
