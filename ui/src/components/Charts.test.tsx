// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BarChart, LineChart, Sparkline, sparklineSummary } from "./Charts";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("chart primitives", () => {
  it("names a line chart and carries its numbers in a hidden table", () => {
    act(() => root.render(
      <LineChart
        title="Runs per day"
        description="Runs started each day"
        series={[
          { name: "Started", points: [{ label: "Mon", value: 3 }, { label: "Tue", value: 5 }] },
          { name: "Failed", points: [{ label: "Mon", value: 1 }, { label: "Tue", value: 0 }] },
        ]}
      />,
    ));
    const svg = container.querySelector("svg[role=img]")!;
    expect(document.getElementById(svg.getAttribute("aria-labelledby")!)?.textContent).toBe("Runs per day");
    expect(document.getElementById(svg.getAttribute("aria-describedby")!)?.textContent).toBe("Runs started each day");
    expect(svg.querySelectorAll("path")).toHaveLength(2);
    expect(svg.querySelector("path")?.getAttribute("class")).toContain("stroke-chart-1");
    const cells = [...container.querySelectorAll(".sr-only table tbody tr")].map((row) => row.textContent);
    expect(cells).toEqual(["Mon31", "Tue50"]);
  });

  it("breaks the line where nothing was recorded, and never reads the gap as zero", () => {
    const points = [4, 2, null, null, 3, null, 0].map((value, index) => ({ label: `T${index}`, value }));
    act(() => root.render(<LineChart title="Latency" series={[{ name: "Latency", points }]} />));
    const path = container.querySelector("path")!.getAttribute("d")!;
    // Three separate strokes: a line, a lone point drawn as a dot, and a real zero on the baseline.
    expect(path.split("M").filter(Boolean).map((part) => part.trim())).toEqual([
      "0.00 0.00 L16.67 20.00",
      "66.67 10.00 L66.67 10.00",
      "100.00 40.00 L100.00 40.00",
    ]);
    const cells = [...container.querySelectorAll(".sr-only table tbody td")].map((cell) => cell.textContent);
    expect(cells).toEqual(["4", "2", "No data", "No data", "3", "No data", "0"]);
  });

  it("draws one labelled bar per value on a chart token", () => {
    act(() => root.render(<BarChart title="Orders" data={[{ label: "Dec", value: 4 }, { label: "Jan", value: 0 }]} tone={2} />));
    const rows = container.querySelectorAll("li");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toBe("Dec4");
    const bars = container.querySelectorAll<HTMLElement>("[data-bar]");
    expect(bars[0]!.className).toContain("bg-chart-2");
    expect(bars[0]!.style.width).toBe("100%");
    expect(bars[1]!.style.width).toBe("0%");
  });

  it("reads a sparkline as a one-line summary", () => {
    act(() => root.render(<Sparkline label="Credits used" values={[4, 9, 2, 6]} />));
    expect(container.querySelector("svg")?.getAttribute("aria-label")).toBe("Credits used: latest 6, low 2, high 9");
    expect(sparklineSummary("Credits used", [])).toBe("Credits used: no data");
  });
});
