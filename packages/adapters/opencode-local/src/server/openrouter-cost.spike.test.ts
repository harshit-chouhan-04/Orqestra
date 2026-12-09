import { describe, expect, it } from "vitest";
import { parseOpenCodeJsonl } from "./parse.js";

/**
 * OpenRouter pricing, phase 0, spike P1
 * (doc/plans/2026-12-08-openrouter-pricing.md).
 *
 * The `step_finish` events below were printed by OpenCode 1.18.34 run against a
 * local stand-in for OpenRouter's chat completions API. Both requests asked for
 * usage (`usage: { include: true }`), and the stand-in reported the same tokens
 * (1,000 prompt of which 200 cached, 500 completion) and a billed cost of
 * $0.0421. OpenCode ignored the billed cost both times:
 * - a model it does not know, registered with an empty entry as the adapter
 *   does, reported cost 0;
 * - a model in its catalog reported the catalog price, not OpenRouter's.
 * The adapter passes either number on as the run's cost.
 */
const stepFinish = (cost: number) => JSON.stringify({
  type: "step_finish",
  sessionID: "ses_spike",
  part: {
    reason: "stop",
    messageID: "msg_spike",
    type: "step-finish",
    tokens: { total: 1500, input: 800, output: 500, reasoning: 0, cache: { write: 0, read: 200 } },
    cost,
  },
});

describe("P1: OpenCode cost for OpenRouter models", () => {
  it("records a zero cost for a model OpenCode's catalog does not know", () => {
    const parsed = parseOpenCodeJsonl(stepFinish(0));
    expect(parsed.usageComplete).toBe(true);
    expect(parsed.usage).toEqual({ inputTokens: 800, outputTokens: 500, cachedInputTokens: 200 });
    // OpenRouter billed $0.0421 for this request.
    expect(parsed.costUsd).toBe(0);
  });

  it("records OpenCode's catalog price, not OpenRouter's billed cost, for a known model", () => {
    const parsed = parseOpenCodeJsonl(stepFinish(0.00996));
    expect(parsed.costUsd).toBe(0.00996);
    expect(parsed.costUsd).not.toBe(0.0421);
  });
});
