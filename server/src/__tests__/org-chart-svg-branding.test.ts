import { describe, expect, it } from "vitest";
import { renderOrgChartSvg, type OrgNode } from "../routes/org-chart-svg.js";

const tree: OrgNode[] = [
  { id: "ceo", name: "Ada", role: "ceo", status: "idle", reports: [] },
];

describe("org chart branding", () => {
  it("signs the chart with the product ring mark and name, not the upstream paperclip", () => {
    const svg = renderOrgChartSvg(tree);
    expect(svg).toContain(">Orqestra</text>");
    expect(svg).toContain('fill-rule="evenodd"');
    expect(svg).not.toContain(">Paperclip</text>");
    expect(svg).not.toContain("m18 4-8.414");
  });
});
