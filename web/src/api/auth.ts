import type { SignInOptions } from "@paperclipai/shared";
import { ApiError, api, request } from "./client";

export interface SessionUser {
  id: string;
  name: string | null;
  email: string | null;
  image?: string | null;
}

export interface Session {
  session: { id: string; userId: string };
  user: SessionUser;
}

/** Better Auth's codes, in words a person can act on. */
const AUTH_ERROR_COPY: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "That email and password don't match. Check them and try again.",
  USER_ALREADY_EXISTS: "An account with this email already exists. Sign in instead.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "An account with this email already exists. Sign in instead.",
  PASSWORD_TOO_SHORT: "Use a longer password: at least 8 characters.",
  PASSWORD_TOO_LONG: "That password is too long.",
  INVALID_EMAIL: "Enter a valid email address.",
  account_not_linked: "This email already has a password account. Sign in with your password.",
};

export function authErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code && AUTH_ERROR_COPY[error.code]) return AUTH_ERROR_COPY[error.code];
    if (error.status === 429) return "Too many attempts. Wait a minute and try again.";
    return error.message;
  }
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

export const authApi = {
  /** The signed-in session, or null when signed out. */
  getSession: async (): Promise<Session | null> => {
    try {
      const session = await api.get<Session | null>("/auth/get-session");
      return session && session.user ? session : null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
  signInOptions: () => api.get<SignInOptions>("/auth/sign-in-options"),
  signInEmail: (input: { email: string; password: string }) => api.post<unknown>("/auth/sign-in/email", input),
  signUpEmail: (input: { name: string; email: string; password: string }) =>
    api.post<unknown>("/auth/sign-up/email", input),
  signOut: () => api.post<unknown>("/auth/sign-out", {}),
  /**
   * Starts a Google sign-in. Better Auth answers with Google's URL; a failed
   * sign-in comes back to the sign-in page with `?error=<code>`.
   */
  googleSignInUrl: async (callbackPath: string): Promise<string> => {
    const origin = window.location.origin;
    const result = await request<{ url?: string }>("POST", "/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: `${origin}${callbackPath}`,
      errorCallbackURL: `${origin}/sign-in`,
    });
    if (!result?.url) throw new ApiError("Google sign-in is not available right now.", 500, null, result);
    return result.url;
  },
};
