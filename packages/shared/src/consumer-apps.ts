import { z } from "zod";
import type { AppCategory, AppDefinition, ConnectionMethodDef } from "./types/app-definition.js";

/**
 * Connecting apps from the consumer app
 * (doc/plans/2026-12-11-orqestra-saas-app-connections.md). A person there gets
 * one way to connect each app, chosen from the catalog and what this instance
 * has set up; nothing here names an app.
 */
export type ConsumerConnectKind = "oauth" | "api_key" | "none";

export interface ConsumerConnectField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  helperMd?: string;
  placeholder?: string;
}

export interface ConsumerConnectMethod {
  methodKey: string;
  kind: ConsumerConnectKind;
  /** For `api_key`: the values the person pastes. */
  fields: ConsumerConnectField[];
  /** For `none`: the provider gives each account its own address to paste. */
  linkRequired: boolean;
}

export interface ConsumerConnectCapabilities {
  /** Whether the operator configured an OAuth client for this app. */
  oauthClientConfigured(appSlug: string): boolean;
}

const TEXT_FIELD_TYPES = new Set(["text", "password", "textarea"]);

function needsTenantSetup(method: ConnectionMethodDef): boolean {
  return Boolean(method.defaults?.serverUrlTemplate)
    || Boolean(method.credentialMinter)
    || Boolean(method.configRequirements)
    || (method.tenantFields ?? []).some((field) => field.required && !field.hidden)
    || (method.extensionFields ?? []).some((field) => field.required && !field.hidden);
}

function rank(app: AppDefinition, method: ConnectionMethodDef, capabilities: ConsumerConnectCapabilities): number | null {
  if (method.auth === "oauth") {
    if (method.oauthClientRegistration === "dcr" || method.ownershipModes.includes("dcr")) return 0;
    // The deployment filter already dropped managed methods it cannot serve.
    if (method.oauthStrategy) return 1;
    return capabilities.oauthClientConfigured(app.slug) ? 2 : null;
  }
  if (method.auth === "api_key") {
    const required = (method.credentialFields ?? []).filter((field) => field.required && !field.hidden);
    return required.length > 0 && required.every((field) => TEXT_FIELD_TYPES.has(field.type)) ? 3 : null;
  }
  return 4;
}

/** The method the consumer app uses for this app, or null when it can't be connected there. */
export function consumerConnectMethod(app: AppDefinition, capabilities: ConsumerConnectCapabilities): ConsumerConnectMethod | null {
  if (app.availability?.available === false) return null;
  let best: { method: ConnectionMethodDef; rank: number } | null = null;
  for (const method of app.methods) {
    if (method.transport !== "mcp_remote" || needsTenantSetup(method)) continue;
    const methodRank = rank(app, method, capabilities);
    if (methodRank !== null && (!best || methodRank < best.rank)) best = { method, rank: methodRank };
  }
  if (!best) return null;
  const { method } = best;
  return {
    methodKey: method.key,
    kind: method.auth,
    fields: method.auth === "api_key"
      ? (method.credentialFields ?? []).filter((field) => field.required && !field.hidden).map((field) => ({
        key: field.key,
        label: field.label,
        secret: field.secret === true || field.type === "password",
        required: true,
        ...(field.helperMd ? { helperMd: field.helperMd } : {}),
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      }))
      : [],
    linkRequired: method.auth === "none" && !method.defaults?.serverUrl,
  };
}

/** An app as the consumer app lists it. */
export interface ConsumerAppView {
  slug: string;
  name: string;
  description: string;
  categories: AppCategory[];
  logoUrl: string;
  darkLogoUrl: string | null;
  featured: boolean;
  /** Null: not available on this Orqestra yet. */
  method: ConsumerConnectMethod | null;
  /** The workspace's shared connection, if any. */
  connection: { id: string; needsAttention: boolean; connectedAt: string } | null;
}

export interface ConsumerAppsView {
  /** Team owners and admins (and a personal workspace's person) connect and remove apps. */
  canManage: boolean;
  apps: ConsumerAppView[];
}

/** `POST /companies/:id/apps/:slug/connect` answer: OAuth needs the popup, the rest are done. */
export type ConsumerConnectResult =
  | { status: "authorize"; authorizeUrl: string; connectionId: string }
  | { status: "connected"; app: ConsumerAppView };

/** `POST /companies/:id/apps/:slug/connect` body: the pasted values, if the method takes any. */
export const consumerConnectAppSchema = z.object({
  credentialValues: z.record(z.string().trim().min(1).max(200), z.string().min(1).max(10_000)).optional(),
  link: z.string().trim().url().max(2000).optional(),
}).strict();
export type ConsumerConnectApp = z.infer<typeof consumerConnectAppSchema>;
