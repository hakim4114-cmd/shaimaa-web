import { describe, expect, it } from "vitest";
import { buildOzonParcel, describeOzonError, ozonBaseUrl, pickOzonCity, readOzonCities, readOzonParcel, readOzonSettings, searchOzonCities } from "@/lib/shipping/ozon-core";

const body = {
  CITIES: {
    "1089": { ID: 1089, REF: "KNVI", NAME: "KENITRA VILLE", "DELIVERED-PRICE": 35, "RETURNED-PRICE": 0, "REFUSED-PRICE": 10 },
    "1984": { ID: 1984, REF: "RABT", NAME: "Rabat", "DELIVERED-PRICE": 35, "RETURNED-PRICE": 0, "REFUSED-PRICE": 10 },
    "2179": { ID: 2179, REF: "maarif", NAME: "Casablanca – Maarif", "DELIVERED-PRICE": 20, "RETURNED-PRICE": 0, "REFUSED-PRICE": 0 },
    "2190": { ID: 2190, REF: "anfa", NAME: "Casablanca – Anfa", "DELIVERED-PRICE": 20, "RETURNED-PRICE": 0, "REFUSED-PRICE": 0 },
    "9": { ID: "x", NAME: "broken" }
  },
  DEBUG: {}
};

describe("Ozon cities", () => {
  const cities = readOzonCities(body);
  it("reads the public list with fees in cents and skips broken rows", () => {
    expect(cities).toHaveLength(4);
    expect(cities.find((c) => c.id === "1089")).toEqual({ id: "1089", name: "KENITRA VILLE", feeCents: 3500, refusedFeeCents: 1000, returnedFeeCents: 0 });
    expect(readOzonCities(null)).toEqual([]);
  });
  it("picks a city only when certain", () => {
    expect(pickOzonCity("Rabat", cities)?.id).toBe("1984");
    expect(pickOzonCity("Kénitra", cities)?.id).toBe("1089");
    expect(pickOzonCity("Casablanca", cities)).toBeNull();
    expect(pickOzonCity("", cities)).toBeNull();
  });
  it("searches by every typed word, accents ignored", () => {
    expect(searchOzonCities(cities, "casa").map((c) => c.id).sort()).toEqual(["2179", "2190"]);
    expect(searchOzonCities(cities, "casa maarif").map((c) => c.id)).toEqual(["2179"]);
    expect(searchOzonCities(cities, "kénitra").map((c) => c.id)).toEqual(["1089"]);
    expect(searchOzonCities(cities, " ")).toEqual([]);
  });
});

describe("Ozon parcel", () => {
  it("builds add-parcel fields: local phone, MAD price, merchant hands the parcel over", () => {
    expect(buildOzonParcel({ fullName: " Mohammed Alami ", phone: "+212612345678", address: "123 Rue Hassan II, Rabat", codAmountCents: 25000 }, "1984")).toEqual({
      "parcel-receiver": "Mohammed Alami",
      "parcel-phone": "0612345678",
      "parcel-city": "1984",
      "parcel-address": "123 Rue Hassan II, Rabat",
      "parcel-price": "250",
      "parcel-stock": "0"
    });
    expect(buildOzonParcel({ fullName: "A", phone: "+212612345678", address: "x", codAmountCents: 24950 }, "1")["parcel-price"]).toBe("249.50");
  });
  it("reads the tracking number and fee, flat or nested", () => {
    const flat = { "TRACKING-NUMBER": "OZE123456789", CITY_NAME: "Casablanca", "DELIVERED-PRICE": "25" };
    expect(readOzonParcel(flat)).toEqual({ trackingNumber: "OZE123456789", cityName: "Casablanca", feeCents: 2500 });
    expect(readOzonParcel({ "ADD-PARCEL": { "NEW-PARCEL": flat } })).toBeNull();
    expect(readOzonParcel({ "ADD-PARCEL": flat })?.trackingNumber).toBe("OZE123456789");
    expect(readOzonParcel({ RESULT: "ERROR" })).toBeNull();
  });
  it("describes error answers", () => {
    expect(describeOzonError({ "ADD-PARCEL": { RESULT: "ERROR", MESSAGE: "Ville introuvable" } })).toBe("Ville introuvable");
    expect(describeOzonError("nope")).toBe("");
  });
});

describe("Ozon settings and base URL", () => {
  it("auto-send is off unless set", () => {
    expect(readOzonSettings({})).toEqual({ autoShip: false, webhookToken: null });
    const token = "a".repeat(43);
    expect(readOzonSettings({ auto_ship: true, webhook_token: token })).toEqual({ autoShip: true, webhookToken: token });
    expect(readOzonSettings({ webhook_token: "short" }).webhookToken).toBeNull();
  });
  it("only a local override is honoured", () => {
    expect(ozonBaseUrl(undefined)).toBe("https://api.ozonexpress.ma");
    expect(ozonBaseUrl("http://127.0.0.1:4011/")).toBe("http://127.0.0.1:4011");
    expect(ozonBaseUrl("https://evil.example")).toBe("https://api.ozonexpress.ma");
  });
});

describe("Ozon delivery note", () => {
  it("reads the reference and builds the PDF links", async () => {
    const { readDeliveryNoteRef, ozonDeliveryNoteLinks } = await import("@/lib/shipping/ozon-core");
    expect(readDeliveryNoteRef({ ref: "BL240115001" })).toBe("BL240115001");
    expect(readDeliveryNoteRef({ "ADD-DELIVERY-NOTE": { REF: "B" } })).toBeNull();
    expect(readDeliveryNoteRef({ "ADD-DELIVERY-NOTE": { REF: "BL240115001" } })).toBe("BL240115001");
    expect(readDeliveryNoteRef({ ref: "bad ref!" })).toBeNull();
    expect(ozonDeliveryNoteLinks("BL240115001").labels10x10).toBe("https://client.ozoneexpress.ma/pdf-delivery-note-tickets-4-4?dn-ref=BL240115001");
  });
});

describe("Ozon statuses and webhook", () => {
  it("maps the catalogue without guessing", async () => {
    const { mapOzonStatus, isOzonStatus } = await import("@/lib/shipping/ozon-core");
    expect(mapOzonStatus("WAITING_PICKUP")).toBeNull();
    expect(mapOzonStatus("PICKED_UP")).toBe("picked_up");
    expect(mapOzonStatus("RECEIVED_IN_AGENCY")).toBe("in_transit");
    expect(mapOzonStatus("DISTRIBUTION")).toBe("out_for_delivery");
    expect(mapOzonStatus("NOANSWER_DAY_2")).toBe("failed_attempt");
    expect(mapOzonStatus("DELIVERED")).toBe("delivered");
    expect(mapOzonStatus("REFUSE")).toBe("returned_to_sender");
    expect(mapOzonStatus("CANCELED")).toBeNull();
    expect(mapOzonStatus("POSTPONED")).toBeNull();
    expect(mapOzonStatus("SOMETHING_NEW")).toBeNull();
    expect(isOzonStatus("toString")).toBe(false);
  });
  it("reads the webhook body", async () => {
    const { readOzonWebhook } = await import("@/lib/shipping/ozon-core");
    expect(readOzonWebhook({ orderId: "OZ123456", orderStatus: "DELIVERED", situation: "Livré au client", note: "" })).toEqual({
      trackingNumber: "OZ123456",
      status: "DELIVERED",
      message: "Livré au client"
    });
    expect(readOzonWebhook({ orderId: "O", orderStatus: "DELIVERED" })).toBeNull();
    expect(readOzonWebhook({ orderId: "OZ123456", orderStatus: "bad status!" })).toBeNull();
    expect(readOzonWebhook([1])).toBeNull();
  });
});
