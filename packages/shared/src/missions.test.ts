import { describe, expect, it } from "vitest";
import {
  createMissionSchema,
  missionDeliverableOutputHref,
  missionDeliverablesDownloadPath,
  missionModelSourceLabel,
  suggestedRevisionBudgetCents,
  type MissionView,
} from "./missions.js";

const view = (budgetCents: number, extraCents: MissionView["revision"] extends infer R ? R extends { extraCents: infer E } ? E : never : never) => ({
  execution: { budgetCents } as MissionView["execution"],
  revision: { extraCents } as MissionView["revision"],
});

describe("suggestedRevisionBudgetCents", () => {
  it("adds the revision's extra high estimate to the current budget", () => {
    expect(suggestedRevisionBudgetCents(view(1_000, { lowCents: 100, expectedCents: 200, highCents: 400 }))).toBe(1_400);
  });

  it("keeps the current budget when the extra cost is unknown or negative", () => {
    expect(suggestedRevisionBudgetCents(view(1_000, null))).toBe(1_000);
    expect(suggestedRevisionBudgetCents(view(1_000, { lowCents: -300, expectedCents: -200, highCents: -100 }))).toBe(1_000);
  });
});

describe("createMissionSchema", () => {
  it("takes a parent instead of a project for a follow-up round", () => {
    const base = { prompt: "Add a pricing section to the page", idempotencyKey: "follow-up-key-1" };
    expect(createMissionSchema.safeParse({ ...base, parentMissionId: "00000000-0000-4000-8000-000000000000" }).success).toBe(true);
    expect(createMissionSchema.safeParse(base).success).toBe(false);
  });
});

describe("missionModelSourceLabel (M5)", () => {
  it("names the connection a role runs on, or the server key", () => {
    expect(missionModelSourceLabel({ connection: { connectionId: "c1", name: "Team Claude", provider: "anthropic" } })).toBe("your Team Claude connection");
    expect(missionModelSourceLabel({})).toBe("server key");
    expect(missionModelSourceLabel({ connection: null })).toBe("server key");
  });
});

describe("deliverable paths (M5)", () => {
  it("points at the zip, a file's download and a link's URL", () => {
    expect(missionDeliverablesDownloadPath({ companyId: "c1", id: "m1" })).toBe("/api/companies/c1/missions/m1/deliverables.zip");
    expect(missionDeliverableOutputHref({ type: "file", issueId: "i", workProductId: "w", title: "t", attachmentId: "a1", filename: null, contentType: null }))
      .toBe("/api/attachments/a1/content?download=true");
    expect(missionDeliverableOutputHref({ type: "link", issueId: "i", workProductId: "w", title: "t", url: "https://x.test" })).toBe("https://x.test");
    expect(missionDeliverableOutputHref({ type: "document", issueId: "i", key: "k", title: null })).toBeNull();
  });
});

