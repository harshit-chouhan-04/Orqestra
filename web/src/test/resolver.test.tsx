// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskUserQuestionsQuestion, MissionView } from "@paperclipai/shared";
import { buildAnswers, InteractionResolver } from "../components/InteractionResolver";
import { byLabel, byText, click, fakeServer, render, settle, type, type Rendered } from "./harness";

const MISSION = { id: "m1", companyId: "c1", rootIssueId: "i1" } as MissionView;

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

const QUESTIONS: AskUserQuestionsQuestion[] = [
  {
    id: "audience",
    prompt: "Who is it for?",
    selectionMode: "single",
    required: true,
    options: [{ id: "team", label: "My team" }, { id: "customers", label: "Customers" }],
  },
  { id: "notes", prompt: "Anything else?", selectionMode: "single", options: [] },
];

describe("buildAnswers", () => {
  it("sends picked options and typed text, and skips empty optional questions", () => {
    expect(buildAnswers(QUESTIONS, { audience: { optionIds: ["team"], text: "" } })).toEqual({
      answers: [{ questionId: "audience", optionIds: ["team"] }],
      missing: null,
    });
    expect(buildAnswers(QUESTIONS, { audience: { optionIds: [], text: "Partners " }, notes: { optionIds: [], text: " Soon" } }).answers)
      .toEqual([
        { questionId: "audience", optionIds: [], otherText: "Partners" },
        { questionId: "notes", optionIds: [], otherText: "Soon" },
      ]);
  });

  it("names the first required question left unanswered", () => {
    expect(buildAnswers(QUESTIONS, {}).missing?.id).toBe("audience");
  });

  it("drops text a free-text option would hold once that option is unpicked", () => {
    const question: AskUserQuestionsQuestion = {
      id: "q",
      prompt: "Format?",
      selectionMode: "single",
      options: [{ id: "pdf", label: "PDF" }, { id: "other", label: "Other format", freeText: true }],
    };
    expect(buildAnswers([question], { q: { optionIds: ["pdf"], text: "stale" } }).answers)
      .toEqual([{ questionId: "q", optionIds: ["pdf"] }]);
  });
});

describe("InteractionResolver", () => {
  it("answers a request's questions", async () => {
    const server = fakeServer({
      "GET /api/issues/i1/interactions": {
        body: [{ id: "x1", issueId: "i1", kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: QUESTIONS } }],
      },
      "POST /api/issues/i1/interactions/x1/respond": { body: { id: "x1", status: "answered" } },
    });
    view = render(<InteractionResolver mission={MISSION} interactionId="x1" />);
    await settle();

    await click(byText(view.container, "Send answers", "button"));
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe("Answer “Who is it for?” first.");

    await click(view.container.querySelector('[role="radio"]'));
    await type(byLabel(view.container, "Your answer"), "By Friday");
    await click(byText(view.container, "Send answers", "button"));
    await settle();

    expect(server.calls.find((call) => call.path.endsWith("/respond"))?.body).toEqual({
      answers: [
        { questionId: "audience", optionIds: ["team"] },
        { questionId: "notes", optionIds: [], otherText: "By Friday" },
      ],
    });
  });

  it("approves a plan", async () => {
    const server = fakeServer({
      "GET /api/issues/i1/interactions": {
        body: [{ id: "x2", issueId: "i1", kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve this plan?", acceptLabel: "Approve plan" } }],
      },
      "POST /api/issues/i1/interactions/x2/accept": { body: { id: "x2", status: "accepted" } },
    });
    view = render(<InteractionResolver mission={MISSION} interactionId="x2" />);
    await settle();
    expect(view.container.textContent).toContain("Approve this plan?");
    await click(byText(view.container, "Approve plan", "button"));
    await settle();
    expect(server.calls.some((call) => call.method === "POST" && call.path.endsWith("/x2/accept"))).toBe(true);
  });

  it("asks for a different plan with a reason", async () => {
    const server = fakeServer({
      "GET /api/issues/i1/interactions": {
        body: [{ id: "x3", issueId: "i1", kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve?", rejectRequiresReason: true } }],
      },
      "POST /api/issues/i1/interactions/x3/reject": { body: { id: "x3", status: "rejected" } },
    });
    view = render(<InteractionResolver mission={MISSION} interactionId="x3" />);
    await settle();
    await click(byText(view.container, "Ask for a different plan", "button"));
    const send = byText(view.container, "Ask for a different plan", "button") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await type(byLabel(view.container, "What should change?"), "Cheaper, please");
    await click(byText(view.container, "Ask for a different plan", "button"));
    await settle();
    expect(server.calls.find((call) => call.path.endsWith("/x3/reject"))?.body).toEqual({ reason: "Cheaper, please" });
  });

  it("says when the decision is already answered", async () => {
    fakeServer({ "GET /api/issues/i1/interactions": { body: [{ id: "x4", issueId: "i1", kind: "request_confirmation", status: "accepted", payload: {} }] } });
    view = render(<InteractionResolver mission={MISSION} interactionId="x4" />);
    await settle();
    expect(view.container.textContent).toContain("Answered. Your team is picking it up.");
  });
});
