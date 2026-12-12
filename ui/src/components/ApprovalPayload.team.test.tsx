// @vitest-environment node

import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalPayloadRenderer, approvalLabel } from "./ApprovalPayload";

// The company-aware Link needs the company context; a plain anchor shows the target.
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children?: ReactNode; className?: string }) => <a href={to} className={className}>{children}</a>,
}));

/** M4: one approval for a mission's new team. */
describe("hire_agents approvals", () => {
  const payload = {
    missionId: "m1",
    agents: [
      { agentId: "a1", name: "Writer", title: "Copywriter", adapterType: "claude_local", budgetMonthlyCents: 5_000 },
      { agentId: "a2", name: "Designer", title: "Visual designer", adapterType: "claude_local", budgetMonthlyCents: 5_000 },
    ],
  };

  it("names the team size in the label", () => {
    expect(approvalLabel("hire_agents", payload)).toBe("Hire Team: 2 agents");
    expect(approvalLabel("hire_agents", { agents: [payload.agents[0]] })).toBe("Hire Team: 1 agent");
  });

  it("lists every agent with its monthly limit and links to the mission", () => {
    const html = renderToStaticMarkup(<ApprovalPayloadRenderer type="hire_agents" payload={payload} />);
    expect(html).toContain("Approving hires all 2 agents");
    expect(html).toContain("Writer");
    expect(html).toContain("Visual designer");
    expect(html).toContain("$50.00 / month");
    expect(html).toContain('href="/missions/m1"');
  });
});
