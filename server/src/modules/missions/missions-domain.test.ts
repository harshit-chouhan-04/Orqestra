import { afterEach, describe, expect, it } from "vitest";
import { inferOpenAiCompatibleBiller } from "@paperclipai/adapter-utils";
import { resolveClaudeBillingType } from "@paperclipai/adapter-claude-local/server";
import { resolveCodexBillingType } from "@paperclipai/adapter-codex-local/server";
import { resolveGeminiBillingType } from "@paperclipai/adapter-gemini-local/server";
import { MISSION_SETTINGS_DEFAULTS, missionGraphSchema, type MissionBrief, type MissionSettings } from "@paperclipai/shared";
import { resolveMissionSettings, resolvePlanningBudget, touchesBudgetSettings } from "./domain/settings.js";
import { validateMissionBrief } from "./domain/brief-rules.js";
import { validateMissionPlan } from "./domain/plan-validator.js";
import { predictSpendingClass, observedBillingContradicts } from "./domain/spending-class.js";
import { applyStrategistGuards, missingGuardKeys, strategistRequirements, type StrategistGuardInput } from "./domain/strategist-guards.js";
import { resolveModelForRole, type ModelCandidate } from "./domain/model-resolver.js";
import { describeEstimate, estimateMission } from "./domain/estimator.js";
import { diffPlans, isFrozen, sameTask, type PlanShape } from "./domain/revision.js";
import { canRequestChanges, decideMission, MISSION_MAX_STEP_ATTEMPTS, MISSION_STAFFING_RECHECK_MS, type MissionExecutionFacts, type MissionFacts } from "./domain/state-machine.js";
import { copyCredentialEnv, nodeIssueDescription, orderNodes, renderMissionReport, roleInstructions } from "./domain/execution.js";
import { stepIssueDescription } from "./domain/step-instructions.js";
import { deliverableKeyRefusal, groupDeliverables } from "./domain/deliverables.js";
import { importedEnding, planMissionImport, toPortableMission } from "./domain/portable.js";
import { isModelPriced, priceResolvedModel } from "./adapters/pricing.js";
import { resetOpenRouterPricesForTests, setOpenRouterPricesForTests } from "../../services/openrouter-prices.js";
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
  publish?: { connectionId: string; toolName: string; deliverableKey: string };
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

  it("prices a run on Orqestra's key per call, whatever the adapter's env says", () => {
    // The platform proxy records and prices every call (readPlatformRunUsage).
    for (const adapterType of ["claude_local", "codex_local", "opencode_local"]) {
      expect(predictSpendingClass({ adapterType, adapterConfig: { model: "m" }, connectionMethod: null, platformKey: true }, priced)).toBe("live_priced");
    }
    expect(predictSpendingClass({ adapterType: "claude_local", adapterConfig: { model: "m" }, connectionMethod: null, platformKey: false }, priced)).toBe("subscription");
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

  describe("OpenRouter through OpenCode (doc/plans/2026-12-08-openrouter-pricing.md)", () => {
    const LIST = { "anthropic/claude-sonnet-5": ["0.000002", "0.00001", "0.0000002", "0.0000025"] as const };
    const key = { OPENROUTER_API_KEY: { type: "secret_ref", secretId: "s" } };
    const classOf = (model: string, env: Record<string, unknown> = key) =>
      predictSpendingClass({ adapterType: "opencode_local", adapterConfig: { env, model }, connectionMethod: null }, isModelPriced);
    afterEach(() => resetOpenRouterPricesForTests());

    it("is priced at run end when the OpenRouter list has the model", () => {
      setOpenRouterPricesForTests({ prices: LIST, retrievedAt: new Date() });
      expect(classOf("openrouter/anthropic/claude-sonnet-5")).toBe("end_priced");
    });

    it("is unpriced without the key, without the model in the list, or with a stale list", () => {
      setOpenRouterPricesForTests({ prices: LIST, retrievedAt: new Date() });
      expect(classOf("openrouter/anthropic/claude-sonnet-5", {})).toBe("unpriced");
      expect(classOf("openrouter/unknown/model")).toBe("unpriced");
      expect(classOf("anthropic/claude-sonnet-5")).toBe("unpriced");
      setOpenRouterPricesForTests({ prices: LIST, retrievedAt: new Date(Date.now() - 200 * 60 * 60 * 1000) });
      expect(classOf("openrouter/anthropic/claude-sonnet-5")).toBe("unpriced");
    });

    it("keeps Codex through OpenRouter unpriced", () => {
      setOpenRouterPricesForTests({ prices: LIST, retrievedAt: new Date() });
      expect(predictSpendingClass({ adapterType: "codex_local", adapterConfig: { env: { OPENROUTER_API_KEY: "k" }, model: "anthropic/claude-sonnet-5" }, connectionMethod: null }, isModelPriced)).toBe("unpriced");
    });

    it("estimates with the same list price the run is charged", () => {
      setOpenRouterPricesForTests({ prices: LIST, retrievedAt: new Date() });
      const resolved = { adapterType: "opencode_local", model: "openrouter/anthropic/claude-sonnet-5" } as Parameters<typeof priceResolvedModel>[0];
      // 1M input at $2 + 1M output at $10 = $12.
      expect(priceResolvedModel(resolved, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(1_200);
      expect(priceResolvedModel({ ...resolved, model: "openrouter/unknown/model" }, { inputTokens: 1, outputTokens: 1 })).toBeNull();
    });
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
    step: null, planIsOverCap: false, interaction: null, stopCode: null, execution: null,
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
    expect(decideMission(facts({ phase: "completed", rootIssueStatus: "cancelled" }), T0)).toMatchObject({ to: "completed", effects: [] });
  });

  // M2: an approved plan waits for Launch; staffing and execution follow.
  describe("execution (M2)", () => {
    const executing = (overrides: Partial<MissionExecutionFacts> = {}): MissionExecutionFacts => ({
      roles: [{ roleKey: "dev", status: "ready", failureCode: null }, { roleKey: "qa", status: "ready", failureCode: null }],
      nodes: [
        { nodeKey: "build", kind: "production", issueStatus: "in_progress", started: true, blockersOpen: false },
        { nodeKey: "check", kind: "verification", issueStatus: "blocked", started: false, blockersOpen: true },
      ],
      nodesCreated: true,
      budgetPaused: false,
      lastChangeAt: T0,
      stallTimeoutMs: 24 * 60 * 60_000,
      ...overrides,
    });

    it("keeps an approved plan waiting for Launch, and ends launched work with the mission", () => {
      expect(decideMission(facts({ phase: "approved" }), at(10_000))).toMatchObject({ to: "approved", effects: [] });
      expect(decideMission(facts({ phase: "approved", rootIssueStatus: "cancelled" }), T0)).toMatchObject({ to: "cancelled", code: "root_cancelled" });
      expect(decideMission(facts({ phase: "executing", rootIssueStatus: "cancelled", execution: executing() }), T0)).toMatchObject({
        to: "cancelled",
        effects: [{ kind: "withdraw_interactions" }, { kind: "cancel_nodes" }, { kind: "withdraw_hires" }],
      });
    });

    it("waits for every role, stops on a failed one, and creates the tasks once all are ready", () => {
      const waiting = executing({ roles: [{ roleKey: "dev", status: "awaiting_approval", failureCode: null }, { roleKey: "qa", status: "ready", failureCode: null }], nodesCreated: false });
      const decision = decideMission(facts({ phase: "staffing", execution: waiting }), at(20));
      expect(decision).toMatchObject({ to: "staffing", effects: [] });
      // The recheck sits on a fixed grid, so repeated passes keep one deadline.
      expect(decision.nextCheckAt).toEqual(new Date(T0.getTime() + 2 * MISSION_STAFFING_RECHECK_MS));
      expect(decideMission(facts({ phase: "staffing", execution: waiting }), at(21)).nextCheckAt).toEqual(decision.nextCheckAt);

      const rejected = executing({ roles: [{ roleKey: "dev", status: "failed", failureCode: "role_hire_rejected" }], nodesCreated: false });
      expect(decideMission(facts({ phase: "staffing", execution: rejected }), T0)).toMatchObject({ to: "blocked", code: "role_hire_rejected", resumePhase: "staffing" });
      const unknown = executing({ roles: [{ roleKey: "dev", status: "failed", failureCode: "bogus" }], nodesCreated: false });
      expect(decideMission(facts({ phase: "staffing", execution: unknown }), T0)).toMatchObject({ code: "role_hire_failed" });

      expect(decideMission(facts({ phase: "staffing", execution: executing({ nodesCreated: false }) }), T0))
        .toMatchObject({ to: "executing", effects: [{ kind: "create_nodes" }] });
    });

    it("tracks progress: budget pause, cancelled task, failed verification, completion and stall", () => {
      const run = (execution: MissionExecutionFacts, now = at(1)) => decideMission(facts({ phase: "executing", execution }), now);
      expect(run(executing({ nodesCreated: false }))).toMatchObject({ to: "executing", effects: [{ kind: "create_nodes" }] });
      expect(run(executing({ budgetPaused: true }))).toMatchObject({ to: "paused", code: "execution_budget_reached", resumePhase: "executing" });
      // M4: an attached mission stops at its own budget; the project's stop wins when both hold.
      expect(run(executing({ ownBudgetReached: true }))).toMatchObject({ to: "paused", code: "mission_budget_reached", resumePhase: "executing" });
      expect(run(executing({ budgetPaused: true, ownBudgetReached: true }))).toMatchObject({ code: "execution_budget_reached" });
      expect(run(executing({ nodes: [{ nodeKey: "build", kind: "production", issueStatus: "cancelled", started: true, blockersOpen: false }] })))
        .toMatchObject({ to: "blocked", code: "node_cancelled" });
      expect(run(executing({ nodes: [{ nodeKey: "build", kind: "production", issueStatus: null, started: false, blockersOpen: false }] })))
        .toMatchObject({ to: "blocked", code: "node_cancelled" });

      // A verification task blocked by its unfinished inputs is waiting; blocked after it started, with its inputs done, is a rejection.
      expect(run(executing())).toMatchObject({ to: "executing", effects: [] });
      expect(run(executing({ nodes: [{ nodeKey: "check", kind: "verification", issueStatus: "blocked", started: false, blockersOpen: false }] })))
        .toMatchObject({ to: "executing" });
      expect(run(executing({ nodes: [{ nodeKey: "check", kind: "verification", issueStatus: "blocked", started: true, blockersOpen: false }] })))
        .toMatchObject({ to: "blocked", code: "verification_failed", resumePhase: "executing" });

      const done = executing({ nodes: [
        { nodeKey: "build", kind: "production", issueStatus: "done", started: true, blockersOpen: false },
        { nodeKey: "check", kind: "verification", issueStatus: "done", started: true, blockersOpen: false },
      ] });
      expect(run(done)).toMatchObject({ to: "completed", effects: [{ kind: "write_report" }] });

      expect(run(executing(), at(60)).nextCheckAt).toEqual(at(24 * 60));
      expect(run(executing(), at(24 * 60))).toMatchObject({ to: "blocked", code: "stalled", resumePhase: "executing" });
    });

    // M3: a failed check sends the work it checked back, a limited number of times.
    describe("rework (M3)", () => {
      type Node = MissionExecutionFacts["nodes"][number];
      const node = (overrides: Partial<Node> & Pick<Node, "nodeKey" | "kind">): Node => ({
        issueStatus: "done", started: true, blockersOpen: false, dependsOn: [], verifiesNodeKeys: [], reworkRound: 0, ...overrides,
      });
      /** copy → review (checks copy); publish depends on copy and review. */
      const failedReview = (overrides: { reworkRound?: number; publishStarted?: boolean; maxReworkRounds?: number } = {}) => executing({
        maxReworkRounds: overrides.maxReworkRounds ?? 2,
        nodes: [
          node({ nodeKey: "copy", kind: "production" }),
          node({ nodeKey: "faq", kind: "production" }),
          node({ nodeKey: "review", kind: "verification", issueStatus: "blocked", verifiesNodeKeys: ["copy"], reworkRound: overrides.reworkRound ?? 0 }),
          node({ nodeKey: "publish", kind: "production", issueStatus: overrides.publishStarted ? "in_progress" : "blocked",
            started: overrides.publishStarted ?? false, blockersOpen: true, dependsOn: ["copy", "review"] }),
        ],
      });
      const run = (execution: MissionExecutionFacts) => decideMission(facts({ phase: "executing", execution }), at(1));

      it("reopens the checked work for the next round and keeps executing", () => {
        const decision = run(failedReview());
        expect(decision).toMatchObject({ to: "executing", code: null,
          effects: [{ kind: "start_rework", checkNodeKey: "review", nodeKeys: ["copy"], round: 1 }] });
        expect(decision.nextCheckAt).toEqual(at(1 + 24 * 60));
        expect(run(failedReview({ reworkRound: 1 }))).toMatchObject({ effects: [{ kind: "start_rework", round: 2 }] });
      });

      it("stops when the rounds are used up, and behaves as M2 when rework is off", () => {
        expect(run(failedReview({ reworkRound: 2 }))).toMatchObject({ to: "blocked", code: "rework_limit_reached", resumePhase: "executing", effects: [] });
        expect(run(failedReview({ maxReworkRounds: 0 }))).toMatchObject({ to: "blocked", code: "verification_failed" });
        const { maxReworkRounds: _omit, ...noSetting } = failedReview();
        expect(run(noSetting as MissionExecutionFacts)).toMatchObject({ to: "blocked", code: "verification_failed" });
      });

      it("sends back started work that used the reworked work, directly or through other work (M6)", () => {
        const execution = failedReview({ publishStarted: true });
        execution.nodes.push(node({ nodeKey: "announce", kind: "production", dependsOn: ["publish"] }));
        execution.nodes.push(node({ nodeKey: "later", kind: "production", started: false, issueStatus: "blocked", dependsOn: ["announce"] }));
        expect(run(execution)).toMatchObject({ to: "executing",
          effects: [{ kind: "start_rework", checkNodeKey: "review", nodeKeys: ["copy"], round: 1, dependentKeys: ["publish", "announce"] }] });
      });

      it("still stops when a deliverable that used the work was published (M6)", () => {
        const execution = failedReview({ publishStarted: true });
        execution.nodes[3] = { ...execution.nodes[3]!, issueStatus: "done", publish: true };
        expect(run(execution)).toMatchObject({ to: "blocked", code: "rework_used_downstream", resumePhase: "executing" });
      });

      it("sends back a waiting dependent once its task is done, before the mission can complete (M6)", () => {
        const execution = executing({ nodes: [
          node({ nodeKey: "copy", kind: "production" }),
          node({ nodeKey: "publish", kind: "production", dependsOn: ["copy"], reworkPending: true }),
        ] });
        expect(run(execution)).toMatchObject({ to: "executing", effects: [{ kind: "reopen_pending", nodeKeys: ["publish"] }] });
      });

      it("stops when a failed check names no work to redo", () => {
        const execution = failedReview();
        execution.nodes[2] = { ...execution.nodes[2]!, verifiesNodeKeys: [] };
        expect(run(execution)).toMatchObject({ to: "blocked", code: "verification_failed" });
      });

      it("waits while the reworked work is open: the check is not failed", () => {
        const execution = failedReview({ reworkRound: 1 });
        execution.nodes[0] = { ...execution.nodes[0]!, issueStatus: "todo" };
        execution.nodes[2] = { ...execution.nodes[2]!, blockersOpen: true };
        expect(run(execution)).toMatchObject({ to: "executing", code: null, effects: [] });
      });
    });

    it("leaves an execution budget pause when the board resolves the budget incident", () => {
      const paused = (budgetPaused: boolean) => decideMission(facts({ phase: "paused", stopCode: "execution_budget_reached", execution: executing({ budgetPaused }) }), T0);
      expect(paused(true)).toMatchObject({ to: "paused", effects: [] });
      expect(paused(false)).toMatchObject({ to: "executing" });
      expect(decideMission(facts({ phase: "paused", stopCode: "planning_budget_exhausted" }), T0)).toMatchObject({ to: "paused" });
    });

    it("pauses for credits when a run was refused, and continues on its own once the balance covers new work", () => {
      const outOfCredits = { refused: true, available: false };
      // A refused step run pauses the mission instead of spending a step attempt.
      expect(decideMission(facts({ phase: "planning", hasBrief: true, step: step({ name: "plan", runActive: false, settledAt: T0 }),
        stepAttempts: 1, credits: outOfCredits }), T0)).toMatchObject({
        to: "paused", code: "credits_exhausted", resumePhase: "planning", effects: [{ kind: "close_step" }], nextCheckAt: at(5),
      });
      expect(decideMission(facts({ phase: "executing", execution: executing(), credits: outOfCredits }), T0))
        .toMatchObject({ to: "paused", code: "credits_exhausted", resumePhase: "executing" });
      // A refusal with credits back in the meantime is not a pause.
      expect(decideMission(facts({ phase: "executing", execution: executing(), credits: { refused: true, available: true } }), T0))
        .toMatchObject({ to: "executing" });

      const paused = (resumePhase: "planning" | "executing", available: boolean) => decideMission(facts({
        phase: "paused", stopCode: "credits_exhausted", resumePhase, hasBrief: true, stepAttempts: 2,
        execution: resumePhase === "executing" ? executing() : null, credits: { refused: false, available },
      }), T0);
      // Still out of credits: it waits and checks again.
      expect(paused("planning", false)).toMatchObject({ to: "paused", effects: [], nextCheckAt: at(5) });
      // Credits back: planning starts over with fresh attempts; execution wakes its tasks.
      expect(paused("planning", true)).toMatchObject({ to: "planning", code: null, counters: { stepAttempts: 0 }, nextCheckAt: T0 });
      expect(paused("executing", true)).toMatchObject({ to: "executing", effects: [{ kind: "wake_nodes" }] });
    });

    it("pauses when a run's billing contradicts its approved class, and waits for a person (M5)", () => {
      expect(decideMission(facts({ phase: "executing", execution: executing(), billingContradiction: true }), T0))
        .toMatchObject({ to: "paused", code: "run_billing_unexpected", resumePhase: "executing" });
      expect(decideMission(facts({ phase: "planning", hasBrief: true, step: step({ name: "plan", runActive: false, settledAt: T0 }),
        stepAttempts: 1, billingContradiction: true }), T0))
        .toMatchObject({ to: "paused", code: "run_billing_unexpected", resumePhase: "planning" });
      // A credits pause comes first: out of credits, nothing runs anyway.
      expect(decideMission(facts({ phase: "executing", execution: executing(), credits: { refused: true, available: false }, billingContradiction: true }), T0))
        .toMatchObject({ code: "credits_exhausted" });
      expect(decideMission(facts({ phase: "paused", stopCode: "run_billing_unexpected", resumePhase: "executing", execution: executing() }), T0))
        .toMatchObject({ to: "paused", effects: [] });
    });

    describe("revisions (M3)", () => {
      const launched = (overrides: Partial<MissionFacts> = {}) => facts({ hasBrief: true, execution: executing(), ...overrides });

      it("starts a replan step, and is not held to the planning budget once launched", () => {
        const spent = { spentCents: 5_000, reservationCents: 150, planningBudgetCents: 300, hardStop: false };
        expect(decideMission(launched({ phase: "replanning", budget: spent }), T0)).toMatchObject({
          to: "replanning", effects: [{ kind: "start_step", step: "replan", retry: false }], counters: { stepAttempts: 1 }, nextCheckAt: at(30),
        });
        // The project hard stop still pauses it, and Resume returns to replanning.
        expect(decideMission(launched({ phase: "replanning", step: step({ name: "replan" }), budget: { ...spent, hardStop: true } }), T0))
          .toMatchObject({ to: "paused", code: "budget_hard_stop", resumePhase: "replanning" });
      });

      it("sends a recorded revision to the existing approval, or plans again when it is over the cap", () => {
        const recorded = launched({ phase: "replanning", step: step({ name: "replan", recorded: true }) });
        expect(decideMission(recorded, T0)).toMatchObject({ to: "awaiting_approval", effects: [{ kind: "close_step" }, { kind: "open_approval" }] });
        expect(decideMission({ ...recorded, planIsOverCap: true }, T0)).toMatchObject({
          to: "replanning", code: "estimate_over_cap", effects: [{ kind: "close_step" }, { kind: "start_step", step: "replan" }],
        });
        expect(decideMission({ ...recorded, planIsOverCap: true, overCapReplans: 1 }, T0))
          .toMatchObject({ to: "blocked", code: "estimate_over_cap", resumePhase: "replanning" });
      });

      it("retries a failed replan step and blocks after rejected proposals, resuming in replanning", () => {
        const failed = launched({ phase: "replanning", stepAttempts: 1, step: step({ name: "replan", runActive: false, settledAt: T0 }) });
        expect(decideMission(failed, at(1))).toMatchObject({ to: "replanning", effects: [{ kind: "close_step" }, { kind: "start_step", step: "replan", retry: true }] });
        expect(decideMission(launched({ phase: "replanning", proposalRejections: 3, step: step({ name: "replan" }) }), T0))
          .toMatchObject({ to: "blocked", code: "plan_invalid", resumePhase: "replanning" });
      });

      it("revises a rejected revision again instead of planning from scratch", () => {
        const rejected = (planRejections: number) => decideMission(launched({ phase: "awaiting_approval", planRejections,
          interaction: { kind: "approval", status: "rejected", targetsCurrentPlan: true } }), T0);
        expect(rejected(0)).toMatchObject({ to: "replanning", code: "plan_rejected", effects: [{ kind: "start_step", step: "replan" }] });
        expect(rejected(2)).toMatchObject({ to: "blocked", code: "plan_rejection_limit", resumePhase: "replanning" });
      });

      it("keeps an approved revision waiting for Launch to apply it", () => {
        expect(decideMission(launched({ phase: "approved" }), at(10_000))).toMatchObject({ to: "approved", effects: [] });
      });

      it("allows a change request only while launched work runs or is stopped", () => {
        expect(canRequestChanges("executing", true)).toBe(true);
        expect(canRequestChanges("blocked", true)).toBe(true);
        expect(canRequestChanges("paused", true)).toBe(true);
        expect(canRequestChanges("blocked", false)).toBe(false);
        for (const phase of ["staffing", "replanning", "awaiting_approval", "approved", "completed"] as const) {
          expect(canRequestChanges(phase, true)).toBe(false);
        }
      });
    });
  });
});

describe("plan revisions (M3)", () => {
  const running = () => validPlan() as unknown as PlanShape;
  const nodesOf = (plan: PlanShape) => new Map(plan.graph.nodes.map((entry) => [entry.key, entry]));

  it("freezes a node whose task is done or was started", () => {
    expect(isFrozen({ status: "done", startedAt: null })).toBe(true);
    expect(isFrozen({ status: "todo", startedAt: new Date() })).toBe(true);
    expect(isFrozen({ status: "blocked", startedAt: null })).toBe(false);
  });

  it("accepts a revision that keeps frozen nodes and changes, removes and adds open ones", () => {
    const plan = running();
    const frozen = [nodesOf(plan).get("plan")!];
    const next = validPlan();
    next.graph.nodes[1] = { ...next.graph.nodes[1]!, description: "Build it with a waitlist" };
    next.graph.nodes.push(node("docs", "dev", { dependsOn: ["build"], producesDeliverableKeys: ["site"] }));
    const result = validateMissionPlan(next.workforce, next.graph, { ...planContext(), revision: { frozenNodes: frozen, staffedRoles: plan.workforce.roles } });
    expect(result).toMatchObject({ ok: true });
  });

  it("rejects a revision that changes or drops a frozen node (F1)", () => {
    const plan = running();
    const frozen = [nodesOf(plan).get("plan")!, nodesOf(plan).get("build")!];
    const next = validPlan();
    next.graph.nodes[0] = { ...next.graph.nodes[0]!, title: "Plan it differently" };
    const changed = validateMissionPlan(next.workforce, next.graph, { ...planContext(), revision: { frozenNodes: frozen, staffedRoles: [] } });
    expect(changed.ok ? [] : changed.issues).toEqual([expect.objectContaining({ code: "F1", path: "graph.nodes[0]" })]);
    const dropped = validateMissionPlan(next.workforce, next.graph, { ...planContext(), revision: { frozenNodes: [{ ...frozen[0]!, key: "gone" }], staffedRoles: [] } });
    expect(dropped.ok ? [] : dropped.issues).toEqual([expect.objectContaining({ code: "F1", path: "graph.nodes" })]);
  });

  it("rejects a revision that changes a staffed role's kind or staffing (F2)", () => {
    const plan = running();
    const next = validPlan();
    next.workforce.roles[1] = role("dev", "producer", "lead", { mode: "reuse", agentId: REUSED, rationale: "Here already" });
    const result = validateMissionPlan(next.workforce, next.graph, { ...planContext(), revision: { frozenNodes: [], staffedRoles: plan.workforce.roles } });
    expect(result.ok ? [] : result.issues).toEqual([expect.objectContaining({ code: "F2", path: "workforce.roles[1]" })]);
  });

  it("rejects a revision that keeps a role whose hire the board declined (F3, M6)", () => {
    const next = validPlan();
    const result = validateMissionPlan(next.workforce, next.graph, { ...planContext(), revision: { frozenNodes: [], staffedRoles: [], declinedRoleKeys: ["dev"] } });
    expect(result.ok ? [] : result.issues).toEqual([expect.objectContaining({ code: "F3", path: "workforce.roles[1]" })]);
  });

  it("lists kept, changed, removed and added nodes, and new and dropped roles", () => {
    const plan = running();
    const next = validPlan();
    next.workforce.roles.push(role("writer", "producer", "lead"));
    next.graph.nodes[1] = { ...next.graph.nodes[1]!, dependsOn: [] };
    next.graph.nodes.splice(0, 1);
    next.graph.nodes.push(node("docs", "writer", { dependsOn: ["build"] }));
    expect(diffPlans(plan, next as unknown as PlanShape)).toEqual({
      kept: ["check"], changed: ["build"], removed: ["plan"], added: ["docs"], newRoles: ["writer"], droppedRoles: [],
    });
  });
});

describe("mission execution helpers (M2)", () => {
  it("orders nodes so every blocker comes first, keeping plan order for ties", () => {
    const { graph } = validPlan();
    const reversed = missionGraphSchema.parse({ version: 1, nodes: [...graph.nodes].reverse() });
    expect(orderNodes(reversed).map((entry) => entry.key)).toEqual(["plan", "build", "check"]);
    const parallel = missionGraphSchema.parse({ version: 1, nodes: [node("b", "dev"), node("a", "dev"), node("c", "dev", { dependsOn: ["a", "b"] })] });
    expect(orderNodes(parallel).map((entry) => entry.key)).toEqual(["b", "a", "c"]);
  });

  it("copies company secret references and plain flags, never a person's secret or an inline key", () => {
    const secret = { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" };
    expect(copyCredentialEnv({ ANTHROPIC_API_KEY: secret, CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_BASE_URL: { type: "plain", value: "https://api.openai.com/v1" } }))
      .toEqual({ ok: true, env: { ANTHROPIC_API_KEY: secret, CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_BASE_URL: { type: "plain", value: "https://api.openai.com/v1" } } });
    expect(copyCredentialEnv(undefined)).toEqual({ ok: true, env: {} });
    expect(copyCredentialEnv({ OPENAI_API_KEY: { type: "user_secret_ref", key: "mine" } })).toEqual({ ok: false, reason: "user_secret", key: "OPENAI_API_KEY" });
    expect(copyCredentialEnv({ ANTHROPIC_API_KEY: "sk-ant-raw" })).toEqual({ ok: false, reason: "inline_secret", key: "ANTHROPIC_API_KEY" });
    expect(copyCredentialEnv({ GITHUB_TOKEN: { type: "plain", value: "ghp_raw" } })).toEqual({ ok: false, reason: "inline_secret", key: "GITHUB_TOKEN" });
  });

  it("keeps the spending class when the copied credentials are used (S9 amendment)", () => {
    const priced = () => true;
    const secret = { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111" };
    const source = { model: "claude-sonnet-5-5", env: { ANTHROPIC_API_KEY: secret } };
    const copied = copyCredentialEnv(source.env);
    if (!copied.ok) throw new Error("expected a copy");
    const classOf = (adapterConfig: Record<string, unknown>) => predictSpendingClass({ adapterType: "claude_local", adapterConfig, connectionMethod: null }, priced);
    expect(classOf({ model: source.model, env: copied.env })).toBe(classOf(source));
    expect(classOf({ model: source.model })).not.toBe(classOf(source));
  });

  it("writes task descriptions, role instructions and the report from the plan", () => {
    const { workforce, graph } = validPlan();
    const parsed = validateMissionPlan(workforce, graph, planContext());
    if (!parsed.ok) throw new Error("fixture invalid");
    const check = parsed.graph.nodes.find((entry) => entry.key === "check")!;
    const description = nodeIssueDescription({ missionTitle: "Launch page", node: check, brief: brief(), role: parsed.workforce.roles[2]! });
    expect(description).toContain("Signup stores an email");
    expect(description).toContain("mark this task `blocked`");
    const instructions = roleInstructions({ missionTitle: "Launch page", role: parsed.workforce.roles[1]!, brief: brief() });
    expect(instructions).toContain("# dev");
    expect(instructions).toContain("Build a landing page for the spring launch");
    const report = renderMissionReport({
      missionTitle: "Launch page", workforce: parsed.workforce, graph: parsed.graph, brief: brief(),
      nodes: parsed.graph.nodes.map((entry, index) => ({ nodeKey: entry.key, title: entry.title, kind: entry.kind, identifier: `M-${index + 1}`,
        issueId: `issue-${index}`, status: "done" })),
      deliverables: [{ key: "site", title: "Site", kind: "deployed_app", required: true, outputs: [
        { type: "document", issueId: "issue-1", key: "site", title: "Site copy" },
        { type: "link", issueId: "issue-1", workProductId: "w1", title: "Preview", url: "https://preview.example.test" },
      ] }],
      execution: { budgetCents: 1_000, spentCents: "250.5", includesUnpricedUsage: true, accountingPending: false },
    });
    expect(report).toContain("**Site** (deployed_app), from M-2:");
    expect(report).toContain("  - Site copy (document `site`)");
    expect(report).toContain("  - [Preview](https://preview.example.test)");
    expect(report).toContain("M-3 checked M-2: done");
    expect(report).toContain("$2.51 of the $10.00 execution budget");
    expect(report).toContain("Some usage could not be priced");
  });
});

describe("deliverables (M5)", () => {
  it("tells a producing task how to link its outputs to the deliverable", () => {
    const { workforce, graph } = validPlan();
    const parsed = validateMissionPlan(workforce, graph, planContext());
    if (!parsed.ok) throw new Error("fixture invalid");
    const build = parsed.graph.nodes.find((entry) => entry.key === "build")!;
    const description = nodeIssueDescription({ missionTitle: "Launch page", node: build, brief: brief(), role: null });
    expect(description).toContain("## How to hand in");
    expect(description).toContain("a document with the key `site`");
    expect(description).toContain('`"deliverableKey": "site"`');
    const plan = parsed.graph.nodes.find((entry) => entry.producesDeliverableKeys.length === 0)!;
    expect(nodeIssueDescription({ missionTitle: "Launch page", node: plan, brief: brief(), role: null })).not.toContain("How to hand in");
  });

  it("lists a required deliverable with no output as missing, and an optional one as not produced", () => {
    const { workforce, graph } = validPlan();
    const parsed = validateMissionPlan(workforce, graph, planContext());
    if (!parsed.ok) throw new Error("fixture invalid");
    const report = renderMissionReport({
      missionTitle: "Launch page", workforce: parsed.workforce, graph: parsed.graph,
      brief: brief({ deliverables: [
        { key: "site", title: "Site", kind: "deployed_app", description: "The page", required: true },
        { key: "notes", title: "Notes", kind: "document", description: "Notes", required: false },
      ] }),
      nodes: [],
      deliverables: [
        { key: "site", title: "Site", kind: "deployed_app", required: true, outputs: [] },
        { key: "notes", title: "Notes", kind: "document", required: false, outputs: [] },
      ],
      execution: { budgetCents: 1_000, spentCents: "0", includesUnpricedUsage: false, accountingPending: false },
    });
    expect(report).toContain("**Site** (deployed_app): missing. No task linked an output to it.");
    expect(report).toContain("**Notes** (document): not produced.");
  });
});

describe("publish steps (M5)", () => {
  const BLOG = "33333333-3333-4333-8333-333333333333";
  const tools = [{ connectionId: BLOG, connectionName: "Company blog", toolName: "create_post", title: "Create a post" }];
  const publishing = (publish: Partial<NonNullable<NodeFixture["publish"]>> = {}, extra: Partial<NodeFixture> = {}) => {
    const plan = validPlan();
    plan.graph.nodes.push(node("post", "dev", { kind: "publish", dependsOn: ["check"],
      publish: { connectionId: BLOG, toolName: "create_post", deliverableKey: "site", ...publish }, ...extra }));
    return plan;
  };
  const validate = (plan: ReturnType<typeof validPlan>, publishTools = tools) =>
    validateMissionPlan(plan.workforce, plan.graph, { ...planContext(), publishTools });
  const codes = (result: ReturnType<typeof validateMissionPlan>) => result.ok ? [] : result.issues.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`);

  it("accepts a publish node that sends a deliverable made before it through an available tool", () => {
    expect(codes(validate(publishing()))).toEqual([]);
  });

  it("refuses a tool the company does not have, or none at all", () => {
    expect(codes(validate(publishing({ toolName: "delete_site" })))).toEqual([
      `G16 graph.nodes[3].publish: The connection ${BLOG} has no write tool "delete_site" available to publish with`,
    ]);
    expect(codes(validate(publishing(), []))).toHaveLength(1);
  });

  it("refuses a deliverable no node before it produces", () => {
    const plan = publishing({}, { dependsOn: ["plan"] });
    expect(codes(validate(plan))).toEqual(['G16 graph.nodes[3].publish.deliverableKey: "post" must depend (directly or transitively) on a node that produces "site"']);
  });

  it("ties the publish kind to the publish field, and a publish node produces nothing", () => {
    const plan = validPlan();
    plan.graph.nodes.push(node("post", "dev", { kind: "publish", dependsOn: ["check"] }));
    expect(codes(validate(plan))).toEqual(["G16 graph.nodes[3].publish: A publish node must name its connection, tool and deliverable"]);
    const misplaced = validPlan();
    misplaced.graph.nodes[1] = { ...misplaced.graph.nodes[1]!, publish: { connectionId: BLOG, toolName: "create_post", deliverableKey: "site" } };
    expect(codes(validate(misplaced))).toEqual(["G16 graph.nodes[1].publish: Only publish nodes may publish"]);
    expect(codes(validate(publishing({}, { producesDeliverableKeys: ["site"] }))))
      .toContain("G16 graph.nodes[3].producesDeliverableKeys: A publish node sends a deliverable; it produces none");
  });

  it("tells the publish task what to call, that a person confirms it, and how to record where it went", () => {
    const plan = validate(publishing());
    if (!plan.ok) throw new Error("fixture invalid");
    const post = plan.graph.nodes.find((entry) => entry.key === "post")!;
    const description = nodeIssueDescription({ missionTitle: "Launch page", node: post, brief: brief(), role: null, publishTool: tools[0] });
    expect(description).toContain("## How to publish");
    expect(description).toContain("`create_post` of the Apps connection **Company blog**");
    expect(description).toContain("A person confirms the call before anything is sent");
    expect(description).toContain('`"deliverableKey": "site"`');
  });

  it("keeps a started publish node's target in a revision", () => {
    const plan = validate(publishing());
    if (!plan.ok) throw new Error("fixture invalid");
    const post = plan.graph.nodes.find((entry) => entry.key === "post")!;
    expect(sameTask(post, { ...post, publish: { ...post.publish!, toolName: "delete_site" } })).toBe(false);
    expect(sameTask(post, { ...post })).toBe(true);
  });

  it("lets a publish node link the place it published to, and only for its own deliverable", () => {
    const plan = validate(publishing());
    if (!plan.ok) throw new Error("fixture invalid");
    expect(deliverableKeyRefusal(brief(), plan.graph, "post", "site")).toBeNull();
    const grouped = groupDeliverables(brief(), plan.graph, new Map([["build", "i-build"], ["post", "i-post"]]), {
      documents: [],
      workProducts: [{ issueId: "i-post", id: "w1", title: "Blog post", url: "https://blog.example.test/launch", deliverableKey: "site", attachment: null }],
    });
    expect(grouped[0]!.outputs).toEqual([{ type: "link", issueId: "i-post", workProductId: "w1", title: "Blog post", url: "https://blog.example.test/launch" }]);
  });
});

describe("role skills (M5)", () => {
  const PLANNING = "paperclipai:bundled:paperclip-operations:task-planning";
  const withSkills = (skills: string[]) => {
    const plan = validPlan();
    (plan.workforce.roles[1] as Record<string, unknown>).skills = skills;
    return plan;
  };
  const issues = (plan: ReturnType<typeof validPlan>, catalog?: Set<string>) => {
    const result = validateMissionPlan(plan.workforce, plan.graph, { ...planContext(), ...(catalog ? { catalogSkillIds: catalog } : {}) });
    return result.ok ? [] : result.issues.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`);
  };

  it("lets a role name catalog skills, and a role without any hires as before", () => {
    expect(issues(withSkills([PLANNING]), new Set([PLANNING]))).toEqual([]);
    expect(issues(validPlan(), new Set())).toEqual([]);
  });

  it("refuses a skill the catalog does not have, a repeat, and more than five", () => {
    expect(issues(withSkills(["made-up"]), new Set([PLANNING]))).toEqual(['W8 workforce.roles[1].skills[0]: Unknown catalog skill "made-up"']);
    expect(issues(withSkills([PLANNING, PLANNING]), new Set([PLANNING]))).toEqual([`W8 workforce.roles[1].skills[1]: Skill "${PLANNING}" is listed twice`]);
    expect(issues(withSkills(["a", "b", "c", "d", "e", "f"]))).toHaveLength(1);
  });
});

describe("portable missions (M5)", () => {
  const plan = validPlan();
  const portable = (overrides: Record<string, unknown> = {}) => ({
    slug: "launch", title: "Launch page", prompt: "Build it", constraints: [], phase: "executing", stopCode: null, round: 1,
    parentSlug: null, goalTitle: "Ship the launch", projectSlug: "site", rootTaskSlug: "pap-1",
    planningBudgetCents: 500, executionBudgetCents: 2000, settings: {}, estimate: null, brief: brief(),
    plan: { workforce: plan.workforce, graph: plan.graph, narrativeMarkdown: "" },
    roles: [{ roleKey: "dev", mode: "hire", agentSlug: "dev-agent" }, { roleKey: "qa", mode: "hire", agentSlug: "gone" }],
    nodes: [{ nodeKey: "build", kind: "production", roleKey: "dev", position: 1, taskSlug: "pap-2", retired: false }],
    createdAt: "2026-12-01T00:00:00.000Z", launchedAt: "2026-12-02T00:00:00.000Z", ...overrides,
  });
  const refs = {
    taskIdBySlug: new Map([["pap-1", "root-1"], ["pap-2", "task-2"], ["pap-9", "root-9"]]),
    agentIdBySlug: new Map([["dev-agent", "agent-1"]]),
    projectIdBySlug: new Map([["site", "project-1"]]),
  };

  it("keeps a finished mission's ending and stops any other as imported", () => {
    expect(importedEnding("completed", null)).toEqual({ phase: "completed", stopCode: null });
    expect(importedEnding("cancelled", "user_cancelled")).toEqual({ phase: "cancelled", stopCode: "user_cancelled" });
    expect(importedEnding("executing", null)).toEqual({ phase: "cancelled", stopCode: "imported" });
    expect(importedEnding("blocked", "stalled")).toEqual({ phase: "cancelled", stopCode: "imported" });
  });

  it("maps slugs to the new company's ids and says what it could not bring", () => {
    const { missions, warnings } = planMissionImport([portable()], refs);
    expect(missions[0]).toMatchObject({
      phase: "cancelled", stopCode: "imported", rootIssueId: "root-1", projectId: "project-1", goalTitle: "Ship the launch",
      roles: [{ roleKey: "dev", agentId: "agent-1" }, { roleKey: "qa", agentId: null }],
      nodes: [{ nodeKey: "build", issueId: "task-2" }],
    });
    expect(warnings).toEqual(['Mission "Launch page": 1 role\'s agent was not imported; the role keeps no agent.']);
  });

  it("imports a round after the round it follows, and skips one whose root task did not come", () => {
    const { missions, warnings } = planMissionImport([
      portable({ slug: "round-2", round: 2, parentSlug: "launch", rootTaskSlug: "pap-9", roles: [] }),
      portable({ phase: "completed", roles: [] }),
      portable({ slug: "lost", title: "Lost", rootTaskSlug: "pap-404", roles: [] }),
      { slug: "broken" },
    ], refs);
    expect(missions.map((mission) => [mission.slug, mission.parentSlug, mission.round])).toEqual([["launch", null, 1], ["round-2", "launch", 2]]);
    expect(warnings).toEqual([
      "Mission 4 in the package is not readable and was skipped.",
      'Mission "Lost" was skipped because its root task was not imported.',
    ]);
  });

  it("exports agents by slug, the estimate's too", () => {
    const exported = toPortableMission({
      id: "m1", title: "Launch page", prompt: "Build it", constraints: [], phase: "completed", stopCode: null, round: 1, parentMissionId: null,
      goalTitle: "Ship the launch", projectId: "project-1", rootIssueId: "root-1", planningBudgetCents: 500, executionBudgetCents: 2000,
      settingsSnapshot: {}, estimate: { totalCents: 900, planRoles: [{ agentId: "agent-1" }] },
      briefPayload: { brief: brief() }, planPayload: { workforce: plan.workforce, graph: plan.graph },
      roles: [{ roleKey: "dev", mode: "hire", agentId: "agent-1" }],
      nodes: [{ nodeKey: "build", kind: "production", roleKey: "dev", position: 1, issueId: "task-2", retired: false }],
      createdAt: new Date("2026-12-01T00:00:00.000Z"), launchedAt: null,
    }, {
      missionSlugById: new Map([["m1", "launch"]]), taskSlugByIssueId: new Map([["root-1", "pap-1"], ["task-2", "pap-2"]]),
      agentSlugById: new Map([["agent-1", "dev-agent"]]), projectSlugById: new Map([["project-1", "site"]]),
    });
    expect(exported).toMatchObject({ slug: "launch", rootTaskSlug: "pap-1", projectSlug: "site",
      estimate: { totalCents: 900, planRoles: [{ agentSlug: "dev-agent" }] }, roles: [{ agentSlug: "dev-agent" }], nodes: [{ taskSlug: "pap-2" }] });
    expect(JSON.stringify(exported)).not.toContain("agent-1");
    expect(planMissionImport([exported], refs).missions[0]!.estimate).toEqual({ totalCents: 900, planRoles: [{ agentId: "agent-1" }] });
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

describe("Strategist step instructions (M3)", () => {
  it("tells a replan step to keep frozen work and staffed roles, and to submit a whole plan", () => {
    const text = stepIssueDescription({ missionId: "m1", step: "replan", stepSequence: 4 });
    expect(text).toContain("/api/missions/m1/plan-proposals");
    expect(text).toContain("\"stepSequence\": 4");
    expect(text).toMatch(/`frozen` node exactly as it is/);
    expect(text).toContain("staffedRoleKeys");
    expect(text).toContain("graph schema");
  });

  it("leaves the revision rules out of a first plan step, and points every step at a follow-up's parent", () => {
    const plan = stepIssueDescription({ missionId: "m1", step: "plan", stepSequence: 2 });
    expect(plan).not.toContain("staffedRoleKeys");
    expect(plan).toContain("`parent` block");
    expect(stepIssueDescription({ missionId: "m1", step: "brief", stepSequence: 1 })).toContain("/api/missions/m1/brief-proposals");
  });
});
