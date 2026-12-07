import { describe, expect, it } from "vitest";
import { inferOpenAiCompatibleBiller } from "@paperclipai/adapter-utils";
import { resolveClaudeBillingType } from "@paperclipai/adapter-claude-local/server";
import { resolveCodexBillingType } from "@paperclipai/adapter-codex-local/server";
import { resolveGeminiBillingType } from "@paperclipai/adapter-gemini-local/server";
import { MISSION_SETTINGS_DEFAULTS, type MissionBrief, type MissionSettings } from "@paperclipai/shared";
import { resolveMissionSettings, resolvePlanningBudget, touchesBudgetSettings } from "./domain/settings.js";
import { validateMissionBrief } from "./domain/brief-rules.js";
import { validateMissionPlan } from "./domain/plan-validator.js";
import { predictSpendingClass, observedBillingContradicts } from "./domain/spending-class.js";
import { applyStrategistGuards, missingGuardKeys, strategistRequirements, type StrategistGuardInput } from "./domain/strategist-guards.js";
import { resolveModelForRole, type ModelCandidate } from "./domain/model-resolver.js";
import { describeEstimate, estimateMission } from "./domain/estimator.js";
import { decideMission, MISSION_MAX_STEP_ATTEMPTS, type MissionFacts } from "./domain/state-machine.js";
import { isModelPriced, priceResolvedModel } from "./adapters/pricing.js";
import { canonicalJson, extractMissionData, renderBriefDocument, renderPlanDocument } from "./domain/render.js";

const settings = (): MissionSettings => structuredClone(MISSION_SETTINGS_DEFAULTS) as MissionSettings;
const REUSED = "11111111-1111-4111-8111-111111111111";
const STRATEGIST = "22222222-2222-4222-8222-222222222222";

function brief(overrides: Partial<MissionBrief> = {}): MissionBrief {
  return {
    version: 1,
    objective: "Build a landing page for the spring launch",
    outcomeSummary: "A deployed landing page with a signup form",
    workType: "software",
    secondaryWorkTypes: [],
    complexityTier: "M",
    complexityRationale: "Two deliverables, one integration",
    deliverables: [{ key: "site", title: "Site", kind: "deployed_app", description: "The page", required: true }],
    requirements: [],
    constraints: [],
    acceptanceCriteria: [{ key: "works", text: "Signup stores an email", deliverableKeys: ["site"], verification: "independent_review", method: "Submit the form" }],
    assumptions: [],
    ambiguities: [],
    outOfScope: [],
    ...overrides,
  };
}

const role = (roleKey: string, kind: string, reportsToRoleKey: string | null, staffing: object = { mode: "hire", rationale: "Needed" }) => ({
  roleKey, title: roleKey, kind, responsibilities: ["Do it"], capabilities: ["web"], modelTier: "strong",
  requiresTools: [], reportsToRoleKey, staffing,
});
interface NodeFixture {
  key: string; title: string; description: string; kind: string; ownerRoleKey: string; workstream: string; effort: string;
  dependsOn?: string[]; producesDeliverableKeys?: string[]; verifiesNodeKeys?: string[]; acceptanceCriteriaKeys?: string[];
}
const node = (key: string, ownerRoleKey: string, extra: Partial<NodeFixture> = {}): NodeFixture => ({
  key, title: key, description: key, kind: "production", ownerRoleKey, workstream: "main", effort: "M", ...extra,
});

function validPlan() {
  return {
    workforce: { version: 1, roles: [role("lead", "lead", null), role("dev", "producer", "lead"), role("qa", "verifier", "lead")] },
    graph: { version: 1, nodes: [
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
    ] },
  };
}
const planContext = () => ({ brief: brief(), reusableAgentIds: new Set([REUSED]), strategistAgentId: STRATEGIST });

describe("mission settings", () => {
  it("layers instance then company, replacing model preferences per tier", () => {
    const pref = (model: string) => ({ adapterType: "claude_local", model });
    const { effective, sources } = resolveMissionSettings(
      { planningBudgetMaxCents: 5000, modelPreferences: { fast: [pref("a")], strong: [pref("b")] } },
      { planningBudgetMaxCents: 4000, modelPreferences: { fast: [pref("c")] } },
    );
    expect(effective.planningBudgetMaxCents).toBe(4000);
    expect(sources.planningBudgetMaxCents).toBe("company");
    expect(effective.modelPreferences.fast).toEqual([pref("c")]);
    expect(effective.modelPreferences.strong).toEqual([pref("b")]);
  });

  it("clamps the default to the max and refuses a request above it", () => {
    const { effective } = resolveMissionSettings({ planningBudgetMaxCents: 100 }, null);
    expect(effective.planningBudgetDefaultCents).toBe(100);
    expect(resolvePlanningBudget(effective, undefined)).toEqual({ ok: true, cents: 100 });
    expect(resolvePlanningBudget(effective, 101)).toMatchObject({ ok: false, code: "planning_budget_exceeds_max" });
    expect(touchesBudgetSettings({}, { strategistMaxDailyCostCents: 1 })).toBe(true);
    expect(touchesBudgetSettings({}, { strategistRunTimeoutSec: 60 })).toBe(false);
  });
});

describe("brief rules", () => {
  it("accepts a valid brief", () => {
    expect(validateMissionBrief(brief())).toMatchObject({ ok: true });
  });

  it("reports schema and cross-field failures by code", () => {
    const codes = (raw: unknown) => {
      const result = validateMissionBrief(raw);
      return result.ok ? [] : result.issues.map((issue) => issue.code);
    };
    expect(codes({ ...brief(), extra: true })).toContain("B0");
    expect(codes(brief({ deliverables: [...brief().deliverables, ...brief().deliverables] }))).toContain("B1");
    expect(codes(brief({ acceptanceCriteria: [{ ...brief().acceptanceCriteria[0]!, deliverableKeys: ["nope"] }] }))).toEqual(expect.arrayContaining(["B2", "B3"]));
    expect(codes(brief({ ambiguities: [{ key: "a", question: "Which?", blocking: false }] }))).toContain("B4");
    const blocking = Array.from({ length: 6 }, (_, index) => ({ key: `q${index}`, question: "Which?", blocking: true }));
    expect(codes(brief({ ambiguities: blocking }))).toContain("B5");
  });
});

describe("plan validator", () => {
  it("accepts a valid plan and reports graph stats", () => {
    const { workforce, graph } = validPlan();
    const result = validateMissionPlan(workforce, graph, planContext());
    expect(result).toMatchObject({ ok: true, stats: { nodeCount: 3, depth: 3 } });
  });

  const codesFor = (mutate: (plan: ReturnType<typeof validPlan>) => void) => {
    const plan = validPlan();
    mutate(plan);
    const result = validateMissionPlan(plan.workforce, plan.graph, planContext());
    return result.ok ? [] : result.issues.map((issue) => issue.code);
  };

  it.each([
    ["W1", (p: ReturnType<typeof validPlan>) => { p.workforce.roles[1]!.kind = "lead"; }],
    ["W2", (p: ReturnType<typeof validPlan>) => { p.workforce.roles[2]!.kind = "producer"; }],
    ["W3", (p: ReturnType<typeof validPlan>) => { p.workforce.roles[1]!.reportsToRoleKey = "ghost"; }],
    ["W5", (p: ReturnType<typeof validPlan>) => { p.workforce.roles[1]!.staffing = { mode: "reuse", agentId: STRATEGIST, rationale: "x" }; }],
    ["W6", (p: ReturnType<typeof validPlan>) => {
      p.workforce.roles[1]!.staffing = { mode: "reuse", agentId: REUSED, rationale: "x" };
      p.workforce.roles[2]!.staffing = { mode: "reuse", agentId: REUSED, rationale: "x" };
    }],
    ["G3", (p: ReturnType<typeof validPlan>) => { p.graph.nodes[1]!.dependsOn = ["ghost"]; }],
    ["G4", (p: ReturnType<typeof validPlan>) => { p.graph.nodes.reverse(); }],
    ["G7", (p: ReturnType<typeof validPlan>) => { p.workforce.roles.push(role("idle", "producer", "lead")); }],
    ["G8", (p: ReturnType<typeof validPlan>) => { p.graph.nodes[1]!.producesDeliverableKeys = []; }],
    ["G9", (p: ReturnType<typeof validPlan>) => { p.graph.nodes[2]!.acceptanceCriteriaKeys = []; }],
    ["G12", (p: ReturnType<typeof validPlan>) => { p.graph.nodes[2]!.ownerRoleKey = "dev"; }],
  ])("rejects %s", (code, mutate) => {
    expect(codesFor(mutate)).toContain(code);
  });

  it("finds a dependency cycle (G5) without crashing later rules", () => {
    const codes = codesFor((p) => {
      p.graph.nodes[0]!.dependsOn = ["check"];
    });
    expect(codes).toContain("G5");
  });

  it("enforces the tier node cap (G13)", () => {
    const codes = codesFor((p) => {
      for (let index = 0; index < 20; index += 1) p.graph.nodes.splice(1, 0, node(`extra${index}`, "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"] }));
    });
    expect(codes).toContain("G13");
  });
});

describe("spending class prediction (S3 parity with adapter billing)", () => {
  const ENVS: Array<Record<string, string>> = [
    {},
    { ANTHROPIC_API_KEY: "k" },
    { ANTHROPIC_API_KEY: " " },
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { CLAUDE_CODE_USE_BEDROCK: "true", ANTHROPIC_API_KEY: "k" },
    { ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example" },
    { OPENAI_API_KEY: "k" },
    { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://api.openai.com/v1" },
    { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://proxy.example/v1" },
    { OPENAI_API_KEY: "k", OPENAI_API_BASE: "http://localhost:8080" },
    { OPENAI_API_KEY: "k", OPENROUTER_API_KEY: "r" },
    { OPENAI_BASE_URL: "https://openrouter.ai/api/v1" },
    { GEMINI_API_KEY: "k" },
    { GOOGLE_API_KEY: "k" },
  ];
  const priced = () => true;
  const predict = (adapterType: string, env: Record<string, string>, model = "m") =>
    predictSpendingClass({ adapterType, adapterConfig: { env, model }, connectionMethod: null }, priced);

  it.each(ENVS)("claude_local agrees with resolveClaudeBillingType for %j", (env) => {
    const expected = { metered_api: "end_priced", api: "live_priced", subscription: "subscription" }[resolveClaudeBillingType(env)];
    expect(predict("claude_local", env)).toBe(expected);
  });

  it.each(ENVS)("codex_local agrees with resolveCodexBillingType and the biller for %j", (env) => {
    const billing = resolveCodexBillingType(env);
    const biller = inferOpenAiCompatibleBiller(env, "openai");
    // priceCodexReceipt prices only direct OpenAI API usage.
    const expected = biller === "openrouter" ? "unpriced"
      : billing === "api" ? (biller === "openai" ? "end_priced" : "unpriced")
      : "subscription";
    expect(predict("codex_local", env)).toBe(expected);
  });

  it.each(ENVS)("gemini_local agrees with resolveGeminiBillingType for %j", (env) => {
    expect(predict("gemini_local", env)).toBe(resolveGeminiBillingType(env) === "api" ? "unpriced" : "subscription");
  });

  it("treats secret references as set and unknown adapters as unpriced", () => {
    const secretKey = { ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "s" } };
    expect(predictSpendingClass({ adapterType: "claude_local", adapterConfig: { env: secretKey, model: "m" }, connectionMethod: null }, priced)).toBe("live_priced");
    const secretBase = { OPENAI_API_KEY: "k", OPENAI_BASE_URL: { type: "secret_ref", secretId: "s" } };
    expect(predictSpendingClass({ adapterType: "codex_local", adapterConfig: { env: secretBase, model: "m" }, connectionMethod: null }, priced)).toBe("unpriced");
    expect(predict("opencode_local", { OPENAI_API_KEY: "k" })).toBe("unpriced");
    expect(predict("process", {})).toBe("unpriced");
  });

  it("is unpriced when the rate card does not cover the model", () => {
    const real = (adapterType: string, model: string, env: Record<string, string>) =>
      predictSpendingClass({ adapterType, adapterConfig: { env, model }, connectionMethod: null }, isModelPriced);
    expect(real("claude_local", "claude-fable-5-2", { ANTHROPIC_API_KEY: "k" })).toBe("live_priced");
    expect(real("claude_local", "not-a-claude-model", { ANTHROPIC_API_KEY: "k" })).toBe("unpriced");
    expect(real("codex_local", "gpt-6-sol", { OPENAI_API_KEY: "k" })).toBe("end_priced");
    expect(real("codex_local", "gpt-unknown", { OPENAI_API_KEY: "k" })).toBe("unpriced");
  });

  it("flags a run whose cost events contradict the prediction", () => {
    expect(observedBillingContradicts("live_priced", { unpricedMeteredEvents: 1, pricedMeteredEvents: 0, subscriptionEvents: 0 })).toBe(true);
    expect(observedBillingContradicts("subscription", { unpricedMeteredEvents: 0, pricedMeteredEvents: 1, subscriptionEvents: 0 })).toBe(true);
    expect(observedBillingContradicts("end_priced", { unpricedMeteredEvents: 0, pricedMeteredEvents: 3, subscriptionEvents: 0 })).toBe(false);
  });
});

describe("strategist guards", () => {
  const agent = (overrides: Record<string, unknown> = {}) => ({
    id: STRATEGIST, status: "idle", lifecycleState: "active", adapterType: "claude_local",
    adapterConfig: { timeoutSec: 900, maxTurnsPerRun: 40, keep: "me" },
    runtimeConfig: { heartbeat: { maxDailyCostCents: 1000, maxConcurrentRuns: 2, enabled: false } },
    ...overrides,
  });
  const input = (overrides: Partial<StrategistGuardInput> = {}): StrategistGuardInput => ({
    provisioning: "ready", hireRejected: false, agent: agent(), spendingClass: "live_priced", settings: settings(),
    monthlyPolicy: { amount: 2000, hardStopEnabled: true, isActive: true, unpricedUsagePolicy: "block" },
    ...overrides,
  });

  it("is ready when every guard holds", () => {
    expect(strategistRequirements(input())).toEqual([]);
  });

  it("reports each missing guard", () => {
    expect(strategistRequirements(input({ provisioning: "not_provisioned", hireRejected: true }))).toEqual(["strategist_rejected"]);
    expect(strategistRequirements(input({ agent: agent({ adapterType: "paperclip_runner" }) }))).toEqual(["strategist_runtime_unsupported"]);
    expect(strategistRequirements(input({ spendingClass: "unpriced" }))).toEqual(["strategist_model_unpriced"]);
    expect(strategistRequirements(input({ monthlyPolicy: { amount: 2000, hardStopEnabled: true, isActive: true, unpricedUsagePolicy: "allow" } }))).toEqual(["strategist_budget_missing"]);
    expect(strategistRequirements(input({ agent: agent({ adapterConfig: { timeoutSec: 0 } }) }))).toEqual(["strategist_limits_missing"]);
  });

  it("reports a Strategist still being prepared as a wait, not a pause", () => {
    for (const lifecycleState of ["preparing", "verifying", "resuming"]) {
      expect(strategistRequirements(input({ provisioning: "paused", agent: agent({ status: "paused", lifecycleState }) })))
        .toEqual(["strategist_preparing"]);
    }
    expect(strategistRequirements(input({ agent: agent({ status: "paused", lifecycleState: "paused" }) }))).toEqual(["strategist_paused"]);
  });

  it("tightens only missing or loose keys and preserves the rest", () => {
    const loose = agent({ adapterConfig: { timeoutSec: 5000, keep: "me" }, runtimeConfig: { heartbeat: { enabled: false }, other: 1 } });
    expect(missingGuardKeys(loose, settings())).toEqual(["timeoutSec", "maxTurnsPerRun", "maxDailyCostCents", "maxConcurrentRuns"]);
    const { patch } = applyStrategistGuards(loose, settings());
    expect(patch.adapterConfig).toEqual({ timeoutSec: 900, maxTurnsPerRun: 40, keep: "me" });
    expect(patch.runtimeConfig).toEqual({ other: 1, heartbeat: { enabled: false, maxDailyCostCents: 1000, maxConcurrentRuns: 2 } });
    expect(missingGuardKeys({ ...loose, ...patch }, settings())).toEqual([]);
  });
});

describe("model resolver and estimator", () => {
  const candidate = (overrides: Partial<ModelCandidate>): ModelCandidate => ({
    adapterType: "claude_local", model: "claude-fable-5-2", available: true, providerReady: true, toolUse: true, coding: true,
    catalogTier: "strong", spendingClass: "live_priced", pricePerMillionCents: 100, ...overrides,
  });

  it("filters ineligible candidates and ranks by preference, tier, pricing, price, then name", () => {
    const cheap = candidate({ model: "b", pricePerMillionCents: 10 });
    const sub = candidate({ model: "a", spendingClass: "subscription", pricePerMillionCents: null });
    const down = candidate({ model: "z", available: false, pricePerMillionCents: 1 });
    const s = settings();
    expect(resolveModelForRole({ tier: "strong", requiresTools: [] }, [sub, cheap, down], s).resolved?.model).toBe("b");
    s.modelPreferences.strong = [{ adapterType: "claude_local", model: "a" }];
    expect(resolveModelForRole({ tier: "strong", requiresTools: [] }, [sub, cheap], s).resolved?.model).toBe("a");
    s.requirePricedModelsForRoles = true;
    expect(resolveModelForRole({ tier: "strong", requiresTools: ["git"] }, [candidate({ spendingClass: "unpriced" }), candidate({ coding: false })], s))
      .toEqual({ resolved: null, reason: "no_eligible_model" });
  });

  it("prices only priced roles and never presents a partial estimate as a total", () => {
    const { workforce, graph } = validPlan();
    const parsed = validateMissionPlan(workforce, graph, planContext());
    if (!parsed.ok) throw new Error("fixture invalid");
    const roles = [
      { roleKey: "lead", resolved: { adapterType: "claude_local", model: "claude-fable-5-2", spendingClass: "live_priced" as const } },
      { roleKey: "dev", resolved: { adapterType: "codex_local", model: "gpt-6-sol", spendingClass: "end_priced" as const } },
      { roleKey: "qa", resolved: { adapterType: "gemini_local", model: "g", spendingClass: "subscription" as const } },
    ];
    const estimate = estimateMission({ workforce: parsed.workforce, graph: parsed.graph, roles, price: priceResolvedModel, executionBudgetCapCents: 1 });
    expect(estimate).toMatchObject({ completeness: "partial", pricedNodeCount: 2, totalNodeCount: 3 });
    expect(estimate.exclusions).toEqual([{ roleKey: "qa", reason: "subscription", nodeKeys: ["check"], model: "g" }]);
    expect(estimate.pricedPortion!.expectedCents).toBeGreaterThan(0);
    expect(estimate.capCheck).toMatchObject({ capCents: 1, withinCap: false, pricedPortionOnly: true });
    expect(describeEstimate(estimate)).toMatch(/^Partial estimate \(priced portion only\)/);

    const none = estimateMission({ workforce: parsed.workforce, graph: parsed.graph, roles: [], price: priceResolvedModel, executionBudgetCapCents: null });
    expect(none).toMatchObject({ completeness: "unavailable", pricedPortion: null, capCheck: null });
  });
});

describe("mission state machine", () => {
  const T0 = new Date("2026-12-07T00:00:00Z");
  const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
  const facts = (overrides: Partial<MissionFacts> = {}): MissionFacts => ({
    phase: "initializing", phaseEnteredAt: T0, hasBrief: false, blockingAmbiguities: 0, clarificationRounds: 0,
    stepAttempts: 0, proposalRejections: 0, planRejections: 0, overCapReplans: 0, rootIssueStatus: "todo",
    projectArchived: false, requirements: [], setupTimeoutMs: 60 * 60_000, stepTimeoutMs: 30 * 60_000,
    step: null, planIsOverCap: false, interaction: null,
    budget: { spentCents: 0, reservationCents: 0, planningBudgetCents: 300, hardStop: false },
    ...overrides,
  });
  const step = (overrides: Partial<NonNullable<MissionFacts["step"]>> = {}): NonNullable<MissionFacts["step"]> => ({
    name: "brief", issueStatus: "in_progress", startedAt: T0, recorded: false, runActive: true, settledAt: null, ...overrides,
  });

  it("waits for the Strategist, then stalls after the setup timeout", () => {
    const first = decideMission(facts({ requirements: ["strategist_pending_approval"] }), T0);
    expect(first).toMatchObject({ to: "awaiting_strategist", nextCheckAt: at(60) });
    const waiting = facts({ phase: "awaiting_strategist", requirements: ["strategist_pending_approval"] });
    expect(decideMission(waiting, at(30))).toMatchObject({ to: "awaiting_strategist", nextCheckAt: at(60) });
    expect(decideMission(waiting, at(60))).toMatchObject({ to: "blocked", code: "strategist_setup_stalled", resumePhase: "awaiting_strategist" });
  });

  it("starts the brief step once the Strategist is ready, with its deadline", () => {
    expect(decideMission(facts({ phase: "awaiting_strategist" }), T0)).toMatchObject({
      to: "understanding", effects: [{ kind: "start_step", step: "brief", retry: false }], counters: { stepAttempts: 1 },
      nextCheckAt: at(30),
    });
    // The next pass over the started step lands on the same deadline, so it writes nothing.
    expect(decideMission(facts({ phase: "understanding", stepAttempts: 1, step: step() }), at(1))).toMatchObject({
      to: "understanding", effects: [], nextCheckAt: at(30),
    });
  });

  it("pauses when the planning budget cannot cover another run", () => {
    const decision = decideMission(facts({ budget: { spentCents: 200, reservationCents: 150, planningBudgetCents: 300, hardStop: false } }), T0);
    expect(decision).toMatchObject({ to: "paused", code: "planning_budget_exhausted", resumePhase: "understanding" });
  });

  it("pauses on a hard stop mid-step", () => {
    const decision = decideMission(facts({ phase: "understanding", step: step(), budget: { spentCents: 0, reservationCents: 0, planningBudgetCents: 300, hardStop: true } }), T0);
    expect(decision).toMatchObject({ to: "paused", code: "budget_hard_stop", effects: [{ kind: "close_step" }] });
  });

  it("asks for clarification on blocking ambiguities, at most twice", () => {
    const recorded = facts({ phase: "understanding", hasBrief: true, blockingAmbiguities: 2, step: step({ recorded: true }) });
    expect(decideMission(recorded, T0)).toMatchObject({ to: "clarifying", counters: { clarificationRounds: 1 } });
    expect(decideMission({ ...recorded, clarificationRounds: 2 }, T0)).toMatchObject({ to: "blocked", code: "clarification_rounds_exceeded" });
    const answered = facts({ phase: "clarifying", hasBrief: true, interaction: { kind: "clarification", status: "answered", targetsCurrentPlan: false } });
    expect(decideMission(answered, T0)).toMatchObject({ to: "understanding", effects: [{ kind: "start_step", step: "brief" }] });
    const expired = { ...answered, interaction: { kind: "clarification" as const, status: "expired", targetsCurrentPlan: false } };
    expect(decideMission(expired, T0)).toMatchObject({ to: "blocked", code: "clarification_unanswered" });
  });

  it("moves a clear brief to planning and a plan to approval", () => {
    const brief = facts({ phase: "understanding", hasBrief: true, step: step({ recorded: true }) });
    expect(decideMission(brief, T0)).toMatchObject({ to: "planning", effects: [{ kind: "close_step" }, { kind: "start_step", step: "plan" }] });
    const plan = facts({ phase: "planning", hasBrief: true, step: step({ name: "plan", recorded: true }) });
    expect(decideMission(plan, T0)).toMatchObject({ to: "awaiting_approval", effects: [{ kind: "close_step" }, { kind: "open_approval" }] });
  });

  it("re-plans once when the estimate is over the cap, then blocks", () => {
    const over = facts({ phase: "planning", hasBrief: true, planIsOverCap: true, step: step({ name: "plan", recorded: true }) });
    expect(decideMission(over, T0)).toMatchObject({ to: "planning", code: "estimate_over_cap", counters: { overCapReplans: 1 } });
    expect(decideMission({ ...over, overCapReplans: 1 }, T0)).toMatchObject({ to: "blocked", code: "estimate_over_cap" });
  });

  it("retries a failed step with backoff and blocks after the last attempt", () => {
    const failed = facts({ phase: "understanding", stepAttempts: 1, step: step({ runActive: false, settledAt: T0 }) });
    expect(decideMission(failed, at(0.5))).toMatchObject({ to: "understanding", effects: [], nextCheckAt: at(1) });
    expect(decideMission(failed, at(1))).toMatchObject({ code: "step_retry", effects: [{ kind: "close_step" }, { kind: "start_step", retry: true }], counters: { stepAttempts: 2 } });
    expect(decideMission({ ...failed, stepAttempts: 2 }, at(1))).toMatchObject({ effects: [], nextCheckAt: at(5) });
    expect(decideMission({ ...failed, stepAttempts: MISSION_MAX_STEP_ATTEMPTS }, at(60))).toMatchObject({ to: "blocked", code: "step_attempts_exhausted" });
  });

  it("treats a step with no live run past its deadline as settled", () => {
    const waiting = facts({ phase: "understanding", stepAttempts: 1, step: step({ runActive: false }) });
    expect(decideMission(waiting, at(10))).toMatchObject({ effects: [], nextCheckAt: at(30) });
    expect(decideMission(waiting, at(31))).toMatchObject({ effects: [{ kind: "close_step" }, { kind: "start_step", retry: true }] });
  });

  it("never retries beside a run that is still active past the deadline", () => {
    const running = facts({ phase: "understanding", stepAttempts: 1, step: step({ runActive: true }) });
    expect(decideMission(running, at(31))).toMatchObject({ effects: [], nextCheckAt: at(61) });
  });

  it("blocks after three rejected proposals", () => {
    expect(decideMission(facts({ phase: "planning", hasBrief: true, proposalRejections: 3, step: step({ name: "plan" }) }), T0))
      .toMatchObject({ to: "blocked", code: "plan_invalid" });
  });

  it("approves only an acceptance of the current plan", () => {
    const approval = (status: string, targetsCurrentPlan = true, planRejections = 0) =>
      decideMission(facts({ phase: "awaiting_approval", hasBrief: true, planRejections, interaction: { kind: "approval", status, targetsCurrentPlan } }), T0);
    expect(approval("accepted")).toMatchObject({ to: "approved" });
    expect(approval("accepted", false)).toMatchObject({ to: "awaiting_approval", code: "approval_reissued", effects: [{ kind: "open_approval" }] });
    expect(approval("pending")).toMatchObject({ to: "awaiting_approval", effects: [] });
    expect(approval("rejected")).toMatchObject({ to: "planning", code: "plan_rejected", counters: { planRejections: 1 } });
    expect(approval("rejected", true, 2)).toMatchObject({ to: "blocked", code: "plan_rejection_limit", counters: { planRejections: 3 } });
  });

  it("cancels with the root issue and fails when the project is archived", () => {
    expect(decideMission(facts({ phase: "planning", rootIssueStatus: "cancelled", step: step() }), T0))
      .toMatchObject({ to: "cancelled", effects: [{ kind: "close_step" }, { kind: "withdraw_interactions" }] });
    expect(decideMission(facts({ phase: "awaiting_approval", projectArchived: true }), T0)).toMatchObject({ to: "failed", code: "project_archived" });
    expect(decideMission(facts({ phase: "approved", rootIssueStatus: "cancelled" }), T0)).toMatchObject({ to: "approved", effects: [] });
  });
});

describe("document rendering", () => {
  it("produces canonical JSON independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":0,"z":1}]},"b":1}');
  });

  it("round-trips the brief and escapes agent text", () => {
    const hostile = brief({ objective: "Ship it ``` now\n# Injected heading <script>" });
    const body = renderBriefDocument(hostile);
    expect(body).not.toMatch(/^# Injected/m);
    expect(extractMissionData(body)).toEqual({ kind: "brief", payload: JSON.parse(canonicalJson(hostile)) });
  });

  it("renders the plan with a labelled partial estimate and a data block", () => {
    const { workforce, graph } = validPlan();
    const parsed = validateMissionPlan(workforce, graph, planContext());
    if (!parsed.ok) throw new Error("fixture invalid");
    const roles = [{ roleKey: "lead", resolved: { adapterType: "claude_local", model: "claude-fable-5-2", spendingClass: "live_priced" as const } }];
    const estimate = estimateMission({ workforce: parsed.workforce, graph: parsed.graph, roles, price: priceResolvedModel, executionBudgetCapCents: null });
    const body = renderPlanDocument({ ...parsed, estimate, roles });
    expect(body).toContain("Nothing is hired or executed");
    expect(body).toContain("Partial estimate (priced portion only)");
    expect(extractMissionData(body)?.kind).toBe("plan");
  });
});
