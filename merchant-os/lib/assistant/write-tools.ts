import { z } from "zod";
import { skuPattern } from "@/lib/catalog/variants";

// Tools that change data, exposed to Claude through MCP. Each maps to one
// branch of public.assistant_write, which checks the link and the rules again.

const cents = "integer cents of MAD: 100 MAD = 10000";
const changes = { readOnlyHint: false, openWorldHint: false };

export const assistantWriteTools = [
  {
    name: "add_product",
    description:
      "Create a product with its variants, on sale immediately. Refused if a SKU already exists. Everything is saved, or nothing. Returns the product id and variant ids. Prices are in integer cents of MAD (100 MAD = 10000). Opening stock moves pieces only: it does not record a purchase or its cost in Finance.",
    annotations: { title: "Add a product", ...changes, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 160 },
        option_name: { type: "string", maxLength: 40, description: "What the labels describe, in the merchant's language, e.g. اللون, Couleur, Size. Default: Variant" },
        variants: {
          type: "array",
          minItems: 1,
          maxItems: 30,
          items: {
            type: "object",
            properties: {
              sku: { type: "string", description: "1 to 64 characters: A-Z, 0-9, dot, dash, underscore" },
              label: { type: "string", maxLength: 40, description: "e.g. a color. No comma or semicolon. May be left out only when the product has a single variant" },
              price_cents: { type: "integer", minimum: 1, description: `Sale price, ${cents}` },
              cost_cents: { type: ["integer", "null"], minimum: 0, description: `Cost price, ${cents}. Leave out when unknown; never guess it` },
              min_stock: { type: "integer", minimum: 0, description: "Low stock alert level. Default 0" },
              opening_quantity: { type: "integer", minimum: 0, description: "Pieces in stock now. Default 0" }
            },
            required: ["sku", "price_cents"],
            additionalProperties: false
          }
        }
      },
      required: ["name", "variants"],
      additionalProperties: false
    }
  },
  {
    name: "update_variant",
    description:
      "Change the sale price, cost, minimum stock or label of one variant, found by its exact SKU. Only the fields given change. Existing orders keep the price and cost they were created with. Prices are in integer cents of MAD (100 MAD = 10000). Returns the values before and after.",
    annotations: { title: "Update a variant", ...changes, destructiveHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        price_cents: { type: "integer", minimum: 1, description: `New sale price, ${cents}` },
        cost_cents: { type: ["integer", "null"], minimum: 0, description: `New cost price, ${cents}. null = unknown` },
        min_stock: { type: "integer", minimum: 0 },
        label: { type: "string", minLength: 1, maxLength: 40, description: "New label, e.g. a color. No comma or semicolon" }
      },
      required: ["sku"],
      additionalProperties: false
    }
  },
  {
    name: "adjust_stock",
    description:
      "Add or remove pieces for one SKU in the main stock location. quantity is the change, not the new total. Stock never goes below zero, or below what is reserved for orders. Calling it twice changes stock twice: after an unclear result, check with the stock tool first. Do not use it for a parcel that Merchant OS tracks as a return, because receiving that return already restocks it.",
    annotations: { title: "Adjust stock", ...changes, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        quantity: { type: "integer", description: "Pieces to add (positive) or remove (negative, only with reason correction). Not 0" },
        reason: { type: "string", enum: ["receipt", "correction", "return"], description: "receipt = goods received; correction = count fixed, up or down; return = a piece came back" },
        note: { type: "string", maxLength: 300 }
      },
      required: ["sku", "quantity", "reason"],
      additionalProperties: false
    }
  }
] as const;

export type AssistantWriteTool = (typeof assistantWriteTools)[number]["name"];

export function isAssistantWriteTool(name: string): name is AssistantWriteTool {
  return assistantWriteTools.some((tool) => tool.name === name);
}

const whole = (what: string, min: number, max: number) =>
  z.number({ error: `${what} must be a whole number` }).int(`${what} must be a whole number`).min(min, `${what} must be at least ${min}`).max(max, `${what} must be at most ${max}`);
const sku = z.string({ error: "sku is required" }).trim().regex(skuPattern, "sku must be 1 to 64 characters: letters A-Z, digits, dot, dash or underscore, starting with a letter or digit");
const label = z.string({ error: "label must be text" }).trim().max(40, "label must be at most 40 characters").regex(/^[^,،;\n]*$/, "label must not contain a comma or semicolon");
const price = whole("price_cents", 1, 100_000_000);
const cost = whole("cost_cents", 0, 100_000_000).nullable();
const minStock = whole("min_stock", 0, 100_000);

const schemas = {
  add_product: z
    .strictObject({
      name: z.string({ error: "name is required" }).trim().min(1, "name is required").max(160, "name must be at most 160 characters"),
      option_name: z.string({ error: "option_name must be text" }).trim().max(40, "option_name must be at most 40 characters").optional(),
      variants: z
        .array(
          z.strictObject({
            sku,
            label: label.optional(),
            price_cents: price,
            cost_cents: cost.optional(),
            min_stock: minStock.optional(),
            opening_quantity: whole("opening_quantity", 0, 100_000).optional()
          }),
          { error: "variants must be a list" }
        )
        .min(1, "at least one variant is required")
        .max(30, "at most 30 variants")
    })
    .superRefine(({ variants }, ctx) => {
      const repeated = (values: string[]) => values.find((value, index) => values.indexOf(value) !== index);
      const twice = repeated(variants.map((v) => v.sku.toLowerCase()));
      if (twice) ctx.addIssue({ code: "custom", path: ["variants"], message: `SKU ${twice.toUpperCase()} is given twice` });
      if (variants.length > 1) {
        if (variants.some((v) => !v.label)) ctx.addIssue({ code: "custom", path: ["variants"], message: "every variant needs a label when there are several" });
        else if (repeated(variants.map((v) => (v.label ?? "").toLowerCase()))) ctx.addIssue({ code: "custom", path: ["variants"], message: "two variants have the same label" });
      }
    }),
  update_variant: z
    .strictObject({ sku, price_cents: price.optional(), cost_cents: cost.optional(), min_stock: minStock.optional(), label: label.min(1, "label must not be empty").optional() })
    .refine((v) => Object.keys(v).length > 1, "give at least one of price_cents, cost_cents, min_stock or label"),
  adjust_stock: z
    .strictObject({
      sku,
      quantity: whole("quantity", -100_000, 100_000).refine((n) => n !== 0, "quantity must not be 0"),
      reason: z.enum(["receipt", "correction", "return"], { error: "reason must be receipt, correction or return" }),
      note: z.string({ error: "note must be text" }).trim().max(300, "note must be at most 300 characters").optional()
    })
    .refine((v) => v.quantity > 0 || v.reason === "correction", { path: ["quantity"], message: "only a correction can remove pieces; receipt and return need a positive quantity" })
} satisfies Record<AssistantWriteTool, z.ZodType>;

export type ParsedWrite = { args: Record<string, unknown>; error?: undefined } | { args?: undefined; error: string };

/** Checks the arguments; the error lists every problem, with its place. */
export function parseWriteArgs(tool: AssistantWriteTool, args: unknown): ParsedWrite {
  const parsed = schemas[tool].safeParse(args ?? {});
  if (parsed.success) return { args: parsed.data };
  const problems = parsed.error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
  return { error: `Nothing was changed. ${problems.join("; ")}.` };
}

/** Turns a database error into a sentence. Unknown errors never show their text. */
export function writeErrorMessage(error: { code?: string; message: string; details?: string | null }): string {
  const detail = error.details ? ` (${error.details})` : "";
  const known: Record<string, string> = {
    SKU_EXISTS: `this SKU already exists${detail}. Use update_variant or adjust_stock, or choose another SKU.`,
    SKU_NOT_FOUND: `no variant has this SKU${detail}. The stock tool lists SKUs in stock.`,
    INSUFFICIENT_STOCK: `not enough stock${detail}. Stock cannot go below zero or below what orders have reserved.`,
    LABEL_HAS_SEVERAL_OPTIONS: `this product has several options, such as size and color${detail}. Change its label in Merchant OS, on the product page.`,
    DUPLICATE_LABEL: "another variant of this product already has this label.",
    DUPLICATE_SKU: "the same SKU is given twice.",
    INVALID_SKU: `this SKU is not valid${detail}.`,
    INVALID_LABEL: `the label is missing, too long, or has a comma or semicolon${detail}.`,
    PRICE_REQUIRED: `the price must be above 0${detail}.`,
    INVALID_QUANTITY: `the quantity is not valid for this reason${detail}.`,
    INVALID_REASON: "reason must be receipt, correction or return.",
    NAME_REQUIRED: "the product needs a name of 1 to 160 characters.",
    VARIANTS_REQUIRED: "the product needs 1 to 30 variants.",
    NOTHING_TO_CHANGE: "give at least one of price_cents, cost_cents, min_stock or label."
  };
  if (Object.hasOwn(known, error.message)) return `Nothing was changed: ${known[error.message]}`;
  // Two calls created the same SKU at the same moment.
  if (error.code === "23505") return "Nothing was changed: this SKU already exists.";
  return "The change could not be confirmed. Check in Merchant OS before trying again.";
}
