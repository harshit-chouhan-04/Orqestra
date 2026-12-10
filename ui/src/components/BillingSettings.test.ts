import { describe, expect, it } from "vitest";
import { packsFromDraft } from "./BillingSettings";

describe("credit pack drafts", () => {
  it("turn rupees into paise and refuse bad rows", () => {
    expect(packsFromDraft([{ id: "starter", name: "Starter", priceRupees: "499", credits: "500" }]))
      .toEqual({ packs: [{ id: "starter", name: "Starter", priceMinor: 49_900, credits: 500 }] });
    expect(packsFromDraft([{ id: "Starter Pack", name: "Starter", priceRupees: "499", credits: "500" }])).toEqual({ error: "Pack 1: check its id." });
    expect(packsFromDraft([{ id: "a", name: "A", priceRupees: "0", credits: "5" }])).toEqual({ error: "Pack 1: check its price." });
    expect(packsFromDraft([
      { id: "a", name: "A", priceRupees: "1", credits: "5" },
      { id: "a", name: "B", priceRupees: "2", credits: "9" },
    ])).toEqual({ error: "Each pack needs its own id." });
  });
});
