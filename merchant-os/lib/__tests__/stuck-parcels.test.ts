import { describe, expect, it, vi } from "vitest";
import { getAlerts } from "@/lib/data/alerts";

vi.mock("server-only", () => ({}));

const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const inDays = (days: number) => ago(-days).slice(0, 10);
type Parcel = { status: string; carrier_updated_at: string | null; created_at: string; deliver_by: string | null };
const parcel = (status: string, days: number, more: Partial<Parcel> = {}): Parcel => ({ status, carrier_updated_at: ago(days), created_at: ago(20), deliver_by: null, ...more });

/** Answers every query with nothing, except the shipments table, filtered by status as asked. */
async function alertsFor(parcels: Parcel[]) {
  const from = (table: string) => {
    let rows: Parcel[] = table === "shipments" ? parcels : [];
    const chain: Record<string, unknown> = {};
    for (const name of ["select", "is", "lt", "lte", "gte", "or", "not", "limit", "order"]) chain[name] = () => chain;
    chain.eq = (column: string, value: string) => ((rows = column === "status" ? rows.filter((r) => r.status === value) : rows), chain);
    chain.in = (column: string, values: string[]) => ((rows = column === "status" ? rows.filter((r) => values.includes(r.status)) : rows), chain);
    chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, count: rows.length });
    return chain;
  };
  const can = { prepareOrders: true, manageOrders: true };
  const ctx = { supabase: { from, rpc: async () => ({ data: null }) }, organizationId: "org", can } as unknown as Parameters<typeof getAlerts>[0];
  return (await getAlerts(ctx)).find((a) => (a.key as string) === "parcelsStuck");
}

describe("a parcel without news", () => {
  it("is in the bell after 4 days, and links to the parcels with the courier", async () => {
    expect(await alertsFor([parcel("in_transit", 5), parcel("picked_up", 4.1), parcel("in_transit", 3)])).toMatchObject({ count: 2, href: "/tracking" });
  });
  it("counts a parcel nobody came to pick up, and links to those", async () => {
    expect(await alertsFor([parcel("pending", 6)])).toMatchObject({ count: 1, href: "/shipping?view=to_pickup" });
    expect(await alertsFor([parcel("pending", 0, { carrier_updated_at: null, created_at: ago(6) })])).toMatchObject({ count: 1 });
  });
  it("leaves out what is closed, what the bell already shows as a missed delivery, and a delivery put off to a later day", async () => {
    expect(await alertsFor([parcel("delivered", 9), parcel("cancelled", 9), parcel("failed_attempt", 9), parcel("in_transit", 9, { deliver_by: inDays(3) })])).toBeUndefined();
    expect(await alertsFor([parcel("in_transit", 9, { deliver_by: inDays(-5) })])).toMatchObject({ count: 1 });
  });
});
