import type { SignInOptions } from "@paperclipai/shared";

/**
 * Social sign-in providers (doc/plans/2026-12-08-orqestra-saas-step1-accounts.md,
 * section 4). Google is on only when both its client id and secret are set:
 * env `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID` / `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET`,
 * or `auth.socialProviders.google` in the config file (prefer the env for the secret).
 */

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
}

export function resolveGoogleAuthConfig(input: {
  envClientId?: string;
  envClientSecret?: string;
  fromFile?: { clientId?: string; clientSecret?: string };
}): GoogleAuthConfig | null {
  const clientId = input.envClientId?.trim() || input.fromFile?.clientId?.trim() || "";
  const clientSecret = input.envClientSecret?.trim() || input.fromFile?.clientSecret?.trim() || "";
  if (!clientId && !clientSecret) return null;
  if (!clientSecret) {
    throw new Error("Google sign-in has a client id but no secret: set PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET");
  }
  if (!clientId) {
    throw new Error("Google sign-in has a secret but no client id: set PAPERCLIP_AUTH_GOOGLE_CLIENT_ID");
  }
  return { clientId, clientSecret };
}

/** The provider ids Better Auth registers, for the account issuer stamp. */
export function configuredSocialProviderIds(google: GoogleAuthConfig | null): string[] {
  return google ? ["google"] : [];
}

export function signInOptions(input: { google: GoogleAuthConfig | null; disableSignUp: boolean }): SignInOptions {
  return { emailPassword: true, emailSignUp: !input.disableSignUp, google: input.google !== null };
}
