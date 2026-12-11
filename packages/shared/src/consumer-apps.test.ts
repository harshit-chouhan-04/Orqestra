import { describe, expect, it } from "vitest";
import type { AppDefinition, ConnectionMethodDef } from "./types/app-definition.js";
import { consumerConnectMethod } from "./consumer-apps.js";

const method = (over: Partial<ConnectionMethodDef>): ConnectionMethodDef => ({
  key: "m", transport: "mcp_remote", auth: "none", ownershipModes: ["customer"], whenToUse: "", guidanceMd: "", riskTier: "S2",
  defaults: { serverUrl: "https://mcp.example/mcp" }, ...over,
});
const app = (methods: ConnectionMethodDef[], over: Partial<AppDefinition> = {}): AppDefinition => ({
  schemaVersion: 1, slug: "demo", name: "Demo", description: "", categories: ["productivity"],
  branding: { logoUrl: "/brands/apps/demo.svg" }, urlPatterns: [], methods, ...over,
});
const noClients = { oauthClientConfigured: () => false };

describe("consumerConnectMethod", () => {
  it("prefers sign-in with dynamic registration, then a key, then no auth", () => {
    const methods = [
      method({ key: "public", auth: "none" }),
      method({ key: "key", auth: "api_key", credentialFields: [
        { key: "authorization", label: "API key", type: "password", required: true, secret: true, helperMd: "From settings." },
        { key: "region", label: "Region", type: "text", advanced: true },
      ] }),
      method({ key: "oauth", auth: "oauth", ownershipModes: ["dcr", "customer"] }),
    ];
    expect(consumerConnectMethod(app(methods), noClients)).toEqual({ methodKey: "oauth", kind: "oauth", fields: [], linkRequired: false });
    expect(consumerConnectMethod(app(methods.slice(0, 2)), noClients)).toEqual({
      methodKey: "key", kind: "api_key", linkRequired: false,
      fields: [{ key: "authorization", label: "API key", secret: true, required: true, helperMd: "From settings." }],
    });
    expect(consumerConnectMethod(app(methods.slice(0, 1)), noClients)).toEqual({ methodKey: "public", kind: "none", fields: [], linkRequired: false });
  });

  it("offers customer sign-in only when the instance has a client for it", () => {
    const slack = app([method({ key: "mcp-oauth", auth: "oauth" })], { slug: "slack" });
    expect(consumerConnectMethod(slack, noClients)).toBeNull();
    expect(consumerConnectMethod(slack, { oauthClientConfigured: (slug) => slug === "slack" }))
      .toMatchObject({ methodKey: "mcp-oauth", kind: "oauth" });
  });

  it("offers a managed sign-in the deployment kept", () => {
    const gmail = app([method({ key: "paperclip-read", auth: "oauth", ownershipModes: ["platform_shared"], oauthStrategy: "paperclip_cloud_connector" })]);
    expect(consumerConnectMethod(gmail, noClients)).toMatchObject({ methodKey: "paperclip-read", kind: "oauth" });
  });

  it("asks for the provider's URL when a keyless method has no fixed address", () => {
    const zapier = app([method({ key: "generated-url", defaults: {} })]);
    expect(consumerConnectMethod(zapier, noClients)).toEqual({ methodKey: "generated-url", kind: "none", fields: [], linkRequired: true });
  });

  it("skips what the consumer app cannot set up", () => {
    expect(consumerConnectMethod(app([
      method({ key: "chat", transport: "chat_sdk", auth: "api_key" }),
      method({ key: "tenant", tenantFields: [{ key: "subdomain", label: "Subdomain", type: "text", required: true }] }),
      method({ key: "templated", defaults: { serverUrlTemplate: "https://{tenant}.example/mcp" } }),
      method({ key: "select", auth: "api_key", credentialFields: [{ key: "env", label: "Env", type: "select", required: true }] }),
    ]), noClients)).toBeNull();
    expect(consumerConnectMethod(app([method({})], { availability: { available: false } }), noClients)).toBeNull();
  });
});
