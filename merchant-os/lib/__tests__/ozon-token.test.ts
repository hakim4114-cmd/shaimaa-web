import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

describe("Ozon webhook token", () => {
  it("accepts only the exact stored token", async () => {
    const { sameToken } = await import("@/lib/shipping/ozon-token");
    const token = "b".repeat(43);
    expect(sameToken(token, token)).toBe(true);
    expect(sameToken("c".repeat(43), token)).toBe(false);
    expect(sameToken(token, null)).toBe(false);
    expect(sameToken("short", "short")).toBe(false);
  });
});
