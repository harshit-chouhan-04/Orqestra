import { describe, expect, it } from "vitest";
import { legacyAccountIssuerForCreate } from "../auth/better-auth.js";
import { resolveGoogleAuthConfig, signInOptions } from "../auth/social-providers.js";

describe("resolveGoogleAuthConfig", () => {
  it("is off without a client id", () => {
    expect(resolveGoogleAuthConfig({})).toBeNull();
    expect(resolveGoogleAuthConfig({ envClientId: " ", envClientSecret: "" })).toBeNull();
  });

  it("reads the environment before the config file", () => {
    expect(resolveGoogleAuthConfig({
      envClientId: " env-id ",
      envClientSecret: "env-secret",
      fromFile: { clientId: "file-id", clientSecret: "file-secret" },
    })).toEqual({ clientId: "env-id", clientSecret: "env-secret" });
    expect(resolveGoogleAuthConfig({ envClientSecret: "env-secret", fromFile: { clientId: "file-id" } }))
      .toEqual({ clientId: "file-id", clientSecret: "env-secret" });
  });

  it("refuses a client id without a secret, and a secret without an id", () => {
    expect(() => resolveGoogleAuthConfig({ envClientId: "id" })).toThrow("PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET");
    expect(() => resolveGoogleAuthConfig({ envClientSecret: "secret" })).toThrow("PAPERCLIP_AUTH_GOOGLE_CLIENT_ID");
  });
});

describe("signInOptions", () => {
  it("tells the apps which sign-in buttons to show, without secrets", () => {
    expect(signInOptions({ google: { clientId: "id", clientSecret: "secret" }, disableSignUp: false }))
      .toEqual({ emailPassword: true, emailSignUp: true, google: true });
    expect(signInOptions({ google: null, disableSignUp: true }))
      .toEqual({ emailPassword: true, emailSignUp: false, google: false });
  });
});

describe("issuer for a configured social provider", () => {
  it("stamps local:oauth:<provider> like migration 0230's backfill", () => {
    expect(legacyAccountIssuerForCreate({ providerId: "google" }, ["google"])).toBe("local:oauth:google");
  });

  it("keeps an explicit issuer, and still invents none for other providers", () => {
    expect(legacyAccountIssuerForCreate({ providerId: "google", issuer: "https://accounts.google.com" }, ["google"]))
      .toBe("https://accounts.google.com");
    expect(legacyAccountIssuerForCreate({ providerId: "github" }, ["google"])).toBeNull();
  });
});
