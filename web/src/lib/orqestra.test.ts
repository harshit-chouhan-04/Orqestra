import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MISSION_DATA_FENCE,
  MISSION_PHASES,
  MISSION_REQUIREMENT_CODES,
  MISSION_STOP_CODES,
  type MissionBrief,
  type MissionView,
} from "@paperclipai/shared";
import {
  attentionReason,
  journeyStage,
  latestUpdate,
  launchBlockerText,
  phaseHeadline,
  phaseStatus,
  PHASE_HEADLINE,
  REQUIREMENT_COPY,
  requestStatus,
  sortRequests,
  stepCounts,
  STOP_COPY,
} from "./status";
import { estimateText, ledgerCents, parseDollars, spendLevel, totalSpentCents } from "./spend";
import { extractMissionData, parseBriefDocument, parsePlanDocument, withoutMissionData } from "./documents";
import { requestResults } from "./results";
import { deleteDraft, readDrafts, saveDraft } from "./drafts";
import { DISCOVER_CATEGORIES } from "./discover";
import { requestPromptError } from "../components/RequestComposer";
import { extraText, limitError, needsCostAcknowledgement, uncountedSpecialists } from "../components/StartWorkDialog";
import { reworkText } from "../components/WorkProgress";
import { groupRequests } from "../pages/OrqestraWork";
import { spendingOverride } from "../pages/OrqestraSettings";
import { memberDisplay, memberMissionId } from "../pages/OrqestraTeam";

function mission(overrides: Partial<MissionView> = {}): MissionView {
  return {
    id: "m1",
    companyId: "c1",
    title: "Bakery social plan",
    phase: "planning",
    phaseVersion: 3,
    rootIssueId: "i1",
    projectId: "p1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    prompt: "Plan a month of posts for my bakery",
    creditsUsedMicro: null,
    goalId: "g1",
    projectMode: "created",
    resumePhase: null,
    stop: null,
    requirements: [],
    strategist: { agentId: "a1", status: "idle", spendingClass: "live_priced" },
    step: { name: null, sequence: 0, attempts: 0, issueId: null },
    brief: null,
    plan: null,
    estimate: null,
    planning: { currency: "USD", budgetCents: 500, spentCents: "120.4", includesUnpricedUsage: false, accountingPending: false, softCap: false },
    executionBudgetCapCents: null,
    openInteraction: null,
    currency: "USD",
    approvedAt: null,
    terminalAt: null,
    team: [],
    nodes: [],
    execution: null,
    report: null,
    launchBlockers: [],
    ...overrides,
  } as MissionView;
}

const brief: MissionBrief = {
  objective: "Grow the bakery's Instagram following",
  outcomeSummary: "A month of ready-to-post content",
  workType: "marketing",
  secondaryWorkTypes: [],
  complexityTier: "S",
  complexityRationale: "Small content job",
  deliverables: [
    { key: "calendar", title: "Posting calendar", kind: "spreadsheet", description: "30 days", required: true },
    { key: "captions", title: "Captions", kind: "document", description: "30 captions", required: true },
    { key: "photos", title: "Photo ideas", kind: "document", description: "Shot list", required: false },
  ],
  requirements: [],
  constraints: [],
  acceptanceCriteria: [{ key: "a1", text: "30 posts", verification: "independent_review", method: "Count them" }],
  assumptions: ["Posts are in English"],
  ambiguities: [],
  outOfScope: ["Paid ads"],
} as unknown as MissionBrief;

const plan = {
  workforce: {
    version: 1 as const,
    roles: [
      { roleKey: "writer", title: "Copywriter" },
      { roleKey: "editor", title: "Editor" },
    ],
  },
  graph: {
    version: 1 as const,
    nodes: [
      { key: "cal", title: "Draft calendar", kind: "production", ownerRoleKey: "writer", producesDeliverableKeys: ["calendar"], verifiesNodeKeys: [], dependsOn: [] },
      { key: "cap", title: "Write captions", kind: "production", ownerRoleKey: "writer", producesDeliverableKeys: ["captions"], verifiesNodeKeys: [], dependsOn: [] },
      { key: "chk", title: "Check captions", kind: "verification", ownerRoleKey: "editor", producesDeliverableKeys: [], verifiesNodeKeys: ["cap"], dependsOn: ["cap"] },
    ],
  },
} as never;

const node = (nodeKey: string, title: string, status: string | null) =>
  ({ nodeKey, title, kind: "production", roleKey: "writer", issueId: status ? `issue-${nodeKey}` : null, identifier: null, status, assigneeAgentId: null }) as MissionView["nodes"][number];

describe("status vocabulary", () => {
  it("maps every phase to one of five statuses and has a headline for it", () => {
    for (const phase of MISSION_PHASES) {
      expect(["needs_you", "planning", "working", "done", "stopped"]).toContain(phaseStatus(phase));
      expect(PHASE_HEADLINE[phase]).toBeTruthy();
    }
    expect(phaseStatus("completed")).toBe("done");
    expect(phaseStatus("failed")).toBe("stopped");
    expect(phaseStatus("awaiting_approval")).toBe("needs_you");
  });

  it("has plain copy for every stop code and planner requirement, without internal jargon", () => {
    for (const code of MISSION_STOP_CODES) {
      expect(STOP_COPY[code]).toBeTruthy();
      expect(STOP_COPY[code]).not.toMatch(/strategist|mission|node|agent|execution budget/i);
    }
    for (const code of MISSION_REQUIREMENT_CODES) expect(REQUIREMENT_COPY[code]).toBeTruthy();
  });

  it("raises a working request to Needs you when a hire waits for an OK or the budget paused it", () => {
    const waiting = mission({ phase: "staffing", team: [{ roleKey: "writer", title: "Copywriter", mode: "hire", status: "awaiting_approval", agentId: "a2", agentName: "Copywriter", hireApprovalId: "ap1", spendingClass: "live_priced", failureCode: null }] });
    expect(requestStatus(waiting)).toBe("needs_you");
    expect(attentionReason(waiting)).toMatch(/one new team member/);
    const paused = mission({ phase: "executing", execution: { budgetCents: 1000, spentCents: "1000", includesUnpricedUsage: false, accountingPending: false, budgetPaused: true, launchedAt: "x", completedAt: null } });
    expect(requestStatus(paused)).toBe("needs_you");
    expect(requestStatus(mission({ phase: "executing" }))).toBe("working");
  });

  it("asks to approve the plan when the open interaction is the plan confirmation", () => {
    expect(attentionReason(mission({ phase: "awaiting_approval", openInteraction: { id: "x", kind: "request_confirmation" } }))).toBe("Review and approve the plan.");
    expect(attentionReason(mission({ phase: "completed", terminalAt: "t", openInteraction: { id: "x", kind: "k" } }))).toBeNull();
  });

  it("reports progress as counts of real steps, never a percentage", () => {
    const working = mission({ phase: "executing", nodes: [node("a", "Draft calendar", "done"), node("b", "Write captions", "in_progress"), node("c", "Check", "blocked")] });
    expect(stepCounts(working)).toMatchObject({ total: 3, done: 1, active: 1, blocked: 1, remaining: 2 });
    const update = latestUpdate(working);
    expect(update).toBe('Working on "Write captions". 1 of 3 steps done.');
    expect(update).not.toMatch(/%/);
  });

  it("sorts requests that need you first, then by most recent", () => {
    const sorted = sortRequests([
      { id: "1", phase: "completed", updatedAt: "2026-12-05" },
      { id: "2", phase: "executing", updatedAt: "2026-12-01" },
      { id: "3", phase: "awaiting_approval", updatedAt: "2026-12-02" },
      { id: "4", phase: "executing", updatedAt: "2026-12-03" },
    ] as never[]) as Array<{ id: string }>;
    expect(sorted.map((entry) => entry.id)).toEqual(["3", "4", "2", "1"]);
  });

  it("words a revision of a launched request as changes, not as a first start", () => {
    const revision = { keptCount: 1, changed: [], added: [], removed: [], newRoles: [], droppedRoles: [], extraCents: null };
    const approved = mission({ phase: "approved", revisionPending: true, revision });
    expect(attentionReason(approved)).toBe("Apply the approved changes when you're ready.");
    expect(phaseHeadline(approved)).toBe("Changes approved. Your team keeps working on the current plan until you apply them.");
    const waiting = mission({ phase: "awaiting_approval", revision, openInteraction: { id: "x", kind: "request_confirmation" } });
    expect(attentionReason(waiting)).toBe("Review and approve the changes.");
    expect(phaseHeadline(waiting)).toBe("Your changes are ready to review. Your team keeps working meanwhile.");
    // A first plan keeps its wording.
    expect(attentionReason(mission({ phase: "approved" }))).toBe("Start work when you're ready.");
    expect(phaseHeadline(mission({ phase: "approved" }))).toBe(PHASE_HEADLINE.approved);
  });

  it("keeps a launched request at Work while its plan is revised, approved or applied", () => {
    const launched = { execution: { launchedAt: "2026-12-11T00:00:00.000Z" }, plan: null, approvedAt: "2026-12-11T00:00:00.000Z", brief: null } as never as Omit<Parameters<typeof journeyStage>[0], "phase">;
    for (const phase of ["replanning", "awaiting_approval", "approved", "staffing"] as const) {
      expect(journeyStage({ ...launched, phase }), phase).toBe(3);
    }
    expect(journeyStage({ ...launched, phase: "completed" })).toBe(4);
  });

  it("keeps a stopped request at the stage it reached", () => {
    expect(journeyStage(mission({ phase: "understanding" }))).toBe(0);
    expect(journeyStage(mission({ phase: "approved" }))).toBe(2);
    expect(journeyStage(mission({ phase: "blocked", approvedAt: "t" }))).toBe(2);
    expect(journeyStage(mission({ phase: "completed" }))).toBe(4);
  });

  it("names the specialist in a role-level launch blocker", () => {
    expect(launchBlockerText("role_model_unset:writer", () => "Copywriter")).toBe("No AI model is available for Copywriter.");
    expect(launchBlockerText("something_new")).toMatch(/needs attention/);
  });
});

describe("spending", () => {
  it("rounds ledger strings and adds planning and work", () => {
    expect(ledgerCents("120.4")).toBe(120);
    expect(ledgerCents("not a number")).toBe(0);
    const launched = mission({ execution: { budgetCents: 1000, spentCents: "250.6", includesUnpricedUsage: false, accountingPending: false, budgetPaused: false, launchedAt: "x", completedAt: null } });
    expect(totalSpentCents(launched)).toBe(371);
  });

  it("warns at 80% and marks a paused budget as reached", () => {
    expect(spendLevel(500, 1000)).toBe("ok");
    expect(spendLevel(800, 1000)).toBe("warn");
    expect(spendLevel(1000, 1000)).toBe("reached");
    expect(spendLevel(10, 1000, true)).toBe("reached");
  });

  it("parses dollar amounts people type", () => {
    expect(parseDollars("25")).toBe(2500);
    expect(parseDollars("$1,250.5")).toBe(125050);
    expect(parseDollars("12.345")).toBeNull();
    expect(parseDollars("abc")).toBeNull();
  });

  it("calls a partial estimate partial and an unavailable one unavailable", () => {
    const partial = estimateText({ currency: "USD", estimatorVersion: "1", completeness: "partial", pricedNodeCount: 2, totalNodeCount: 3, pricedPortion: { lowCents: 100, expectedCents: 150, highCents: 200 }, exclusions: [], capCheck: null } as never);
    expect(partial).toEqual({ range: "$1.00 – $2.00", partial: true, unavailable: false });
    expect(estimateText(null).unavailable).toBe(true);
  });
});

describe("start work", () => {
  it("refuses empty, zero and over-cap limits", () => {
    expect(limitError(null, null)).toMatch(/dollars/);
    expect(limitError(0, null)).toMatch(/more than/);
    expect(limitError(5000, 4000)).toMatch(/at most \$40\.00/);
    expect(limitError(4000, 4000)).toBeNull();
  });

  it("requires the acknowledgement unless every step has a price", () => {
    expect(needsCostAcknowledgement(mission({ estimate: { completeness: "complete" } as never }))).toBe(false);
    expect(needsCostAcknowledgement(mission({ estimate: { completeness: "partial" } as never }))).toBe(true);
    expect(needsCostAcknowledgement(mission({ estimate: null }))).toBe(true);
  });

  it("lists specialists whose cost the limit does not count", () => {
    const withPlan = mission({
      plan: {
        revisionId: "r", newHireCount: 1, nodeCount: 2, criticalPathEffort: 2, maxParallel: 1,
        roles: [
          { roleKey: "a", title: "Copywriter", resolvedModel: { adapterType: "x", model: "m", spendingClass: "subscription" } },
          { roleKey: "b", title: "Editor", resolvedModel: { adapterType: "x", model: "m", spendingClass: "live_priced" } },
        ],
      } as never,
    });
    expect(uncountedSpecialists(withPlan)).toEqual(["Copywriter"]);
  });

  it("asks for more detail below the server's minimum prompt length", () => {
    expect(requestPromptError("")).toBeNull();
    expect(requestPromptError("short")).toMatch(/more detail/);
    expect(requestPromptError("Write a blog post about bread")).toBeNull();
  });
});

describe("documents", () => {
  const body = (kind: string, payload: unknown) =>
    `# Title\n\nSome text\n\n\`\`\`${MISSION_DATA_FENCE}\n${JSON.stringify({ kind, payload })}\n\`\`\`\n`;

  it("reads the data block and drops it from readable text", () => {
    expect(extractMissionData(body("brief", { a: 1 }))).toEqual({ kind: "brief", payload: { a: 1 } });
    expect(extractMissionData("no block")).toBeNull();
    expect(withoutMissionData(body("brief", {}))).toBe("# Title\n\nSome text");
  });

  it("returns null for a block of the wrong kind or an invalid payload", () => {
    expect(parseBriefDocument(body("plan", {}))).toBeNull();
    expect(parseBriefDocument(body("brief", { objective: 1 }))).toBeNull();
    expect(parsePlanDocument(body("plan", { workforce: {}, graph: {} }))).toBeNull();
  });
});

describe("results", () => {
  it("marks a deliverable done only when its steps are done, and claims a check only when one finished", () => {
    const results = requestResults({
      brief,
      plan,
      nodes: [node("cal", "Draft calendar", "done"), node("cap", "Write captions", "done"), node("chk", "Check captions", "done")],
    });
    expect(results.deliverables.map((entry) => [entry.key, entry.state, entry.checkedBy])).toEqual([
      ["calendar", "done", []],
      ["captions", "done", ["Editor"]],
      ["photos", "not_planned", []],
    ]);
    expect(results.planHadChecks).toBe(true);
    expect(results.unfinishedSteps).toEqual([]);
  });

  it("does not claim a check that has not finished", () => {
    const results = requestResults({
      brief,
      plan,
      nodes: [node("cal", "Draft calendar", "done"), node("cap", "Write captions", "done"), node("chk", "Check captions", "cancelled")],
    });
    expect(results.deliverables.find((entry) => entry.key === "captions")?.checkedBy).toEqual([]);
    expect(results.unfinishedSteps).toEqual(["Check captions"]);
  });

  it("calls a deliverable incomplete when a producing step is not done", () => {
    const results = requestResults({ brief, plan, nodes: [node("cal", "Draft calendar", "in_progress")] });
    expect(results.deliverables[0]?.state).toBe("incomplete");
  });
});

describe("drafts", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    };
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it("saves newest first per company, removes empty ones and survives bad storage", () => {
    saveDraft("c1", { id: "a", prompt: "First", updatedAt: "1" });
    saveDraft("c1", { id: "b", prompt: "Second", updatedAt: "2" });
    saveDraft("c1", { id: "a", prompt: "First, edited", updatedAt: "3" });
    expect(readDrafts("c1").map((draft) => draft.id)).toEqual(["a", "b"]);
    expect(readDrafts("c2")).toEqual([]);
    saveDraft("c1", { id: "b", prompt: "  ", updatedAt: "4" });
    expect(readDrafts("c1").map((draft) => draft.id)).toEqual(["a"]);
    expect(deleteDraft("c1", "a")).toEqual([]);
    store.set("orqestra:drafts:c3", "{not json");
    expect(readDrafts("c3")).toEqual([]);
  });
});

describe("pages", () => {
  it("groups My Work by the full state when it is known", () => {
    const summaries = [
      { ...mission({ id: "1", phase: "executing" }) },
      { ...mission({ id: "2", phase: "completed" }) },
      { ...mission({ id: "3", phase: "cancelled" }) },
      { ...mission({ id: "4", phase: "executing" }) },
    ];
    const details = new Map([["4", mission({ id: "4", phase: "executing", openInteraction: { id: "q", kind: "ask_user_questions" } })]]);
    const groups = groupRequests(summaries, details);
    expect(groups.attention.map((entry) => entry.id)).toEqual(["4"]);
    expect(groups.progress.map((entry) => entry.id)).toEqual(["1"]);
    expect(groups.completed.map((entry) => entry.id)).toEqual(["2"]);
    expect(groups.stopped.map((entry) => entry.id)).toEqual(["3"]);
  });

  it("validates spending settings before saving them", () => {
    expect(spendingOverride({ planningBudgetDefaultCents: "5", roleMonthlyBudgetCents: "50", maxActiveMissionsPerCompany: "3" }, 1000))
      .toEqual({ ok: true, settings: { planningBudgetDefaultCents: 500, roleMonthlyBudgetCents: 5000, maxActiveMissionsPerCompany: 3 } });
    const bad = spendingOverride({ planningBudgetDefaultCents: "50", roleMonthlyBudgetCents: "0", maxActiveMissionsPerCompany: "1.5" }, 1000);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors).sort()).toEqual(["maxActiveMissionsPerCompany", "planningBudgetDefaultCents", "roleMonthlyBudgetCents"]);
  });

  it("finds the request a team member joined for", () => {
    expect(memberMissionId({ metadata: { missionId: "m1" } })).toBe("m1");
    expect(memberMissionId({ metadata: null })).toBeNull();
    expect(memberDisplay({ name: "Strategist", title: "Strategist", capabilities: "task graph", metadata: { paperclipBuiltInAgent: { key: "strategist" } } }).name).toBe("Planner");
    expect(memberDisplay({ name: "Ava", title: null, capabilities: null, metadata: null })).toEqual({ name: "Ava", title: "Team member", description: null });
  });

  it("offers ten Discover categories, each with starting points except custom work", () => {
    expect(DISCOVER_CATEGORIES).toHaveLength(10);
    for (const category of DISCOVER_CATEGORIES) {
      if (category.key !== "custom") expect(category.prompts.length).toBeGreaterThan(0);
    }
  });
});

describe("changes to a running request (M3)", () => {
  it("says what a revision adds to the cost, or that it is unknown", () => {
    expect(extraText({ revision: null })).toBe("The extra cost isn't known in advance.");
    const revision = (lowCents: number, expectedCents: number, highCents: number) => ({ revision: {
      keptCount: 1, changed: [], added: [], removed: [], newRoles: [], droppedRoles: [], extraCents: { lowCents, expectedCents, highCents } } });
    expect(extraText(revision(150, 300, 600))).toBe("The changes are estimated to add $1.50 to $6.00.");
    expect(extraText(revision(-200, 50, 300))).toBe("The changes are estimated to add $0.00 to $3.00.");
    expect(extraText(revision(-500, -300, -100))).toBe("The changes are not expected to cost more.");
  });

  it("names the rework round on the work being fixed and on the check", () => {
    expect(reworkText("production", 1, 2)).toBe("Being fixed after a check (round 1 of 2)");
    expect(reworkText("verification", 2, 2)).toBe("Checking again after a fix (round 2 of 2)");
  });
});
