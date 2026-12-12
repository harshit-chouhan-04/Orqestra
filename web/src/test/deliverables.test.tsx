// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { DeliverableOutputs } from "../components/ResultsView";
import { render, type Rendered } from "./harness";

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
});

describe("deliverable outputs on the results page (M5)", () => {
  it("links a file to its download and a link to its page, and names a document", () => {
    view = render(<DeliverableOutputs outputs={[
      { type: "document", issueId: "i1", key: "site", title: "Site copy" },
      { type: "link", issueId: "i1", workProductId: "w1", title: "Preview", url: "https://preview.example.test" },
      { type: "file", issueId: "i1", workProductId: "w2", title: "Hero image", attachmentId: "a1", filename: "hero.png", contentType: "image/png" },
    ]} />);
    const links = [...view.container.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["Preview", "https://preview.example.test"],
      ["Hero image", "/api/attachments/a1/content?download=true"],
    ]);
    expect(view.container.textContent).toContain("Site copy (document)");
  });

  it("shows nothing when no step linked an output", () => {
    view = render(<DeliverableOutputs outputs={[]} />);
    expect(view.container.querySelector("ul")).toBeNull();
  });
});
