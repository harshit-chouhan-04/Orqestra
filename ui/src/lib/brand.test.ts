import { afterEach, describe, expect, it, vi } from "vitest";

async function loadBrand() {
  vi.resetModules();
  return import("./brand");
}

describe("brand", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the product Orqestra", async () => {
    const { BRAND_NAME } = await loadBrand();
    expect(BRAND_NAME).toBe("Orqestra");
  });

  it("hides product links and announcements when no setting is configured", async () => {
    vi.stubEnv("VITE_BRAND_DOCS_URL", "");
    vi.stubEnv("VITE_BRAND_FEEDBACK_URL", "  ");
    vi.stubEnv("VITE_FEEDBACK_TERMS_URL", "");
    vi.stubEnv("VITE_BRAND_PRIVACY_POLICY_URL", "");
    vi.stubEnv("VITE_BRAND_ANNOUNCEMENTS_ENABLED", "");
    const brand = await loadBrand();
    expect(brand.BRAND_LINKS).toEqual({ docs: null, feedback: null, feedbackTerms: null, privacyPolicy: null });
    expect(brand.brandDocsUrl("reference/deploy/https/")).toBeNull();
    expect(brand.BRAND_ANNOUNCEMENTS_ENABLED).toBe(false);
  });

  it("uses configured links and resolves docs pages under the docs root", async () => {
    vi.stubEnv("VITE_BRAND_DOCS_URL", "https://docs.example.com/guide");
    vi.stubEnv("VITE_BRAND_FEEDBACK_URL", "https://example.com/feedback");
    vi.stubEnv("VITE_BRAND_ANNOUNCEMENTS_ENABLED", "true");
    const brand = await loadBrand();
    expect(brand.BRAND_LINKS.feedback).toBe("https://example.com/feedback");
    expect(brand.brandDocsUrl("/reference/deploy/https/")).toBe("https://docs.example.com/guide/reference/deploy/https/");
    expect(brand.BRAND_ANNOUNCEMENTS_ENABLED).toBe(true);
  });
});
