import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { authApi, authErrorMessage } from "../api/auth";
import { queryKeys } from "../lib/queryKeys";
import { safeNextPath } from "../context/WorkspaceContext";
import { PageSkeleton } from "../components/PageSkeleton";

type Mode = "sign-in" | "sign-up";

const COPY: Record<Mode, { title: string; lede: string; submit: string; busy: string; switchText: string; switchLink: string }> = {
  "sign-in": {
    title: "Welcome back",
    lede: "Sign in to see your requests and your team's work.",
    submit: "Sign in",
    busy: "Signing in…",
    switchText: "New to Orqestra?",
    switchLink: "Create an account",
  },
  "sign-up": {
    title: "Create your account",
    lede: "Tell Orqestra what you need done. Your AI team gets it done.",
    submit: "Create account",
    busy: "Creating your account…",
    switchText: "Already have an account?",
    switchLink: "Sign in",
  },
};

function GoogleMark() {
  // Google's "G" in its brand colors, as Google's sign-in guidelines ask.
  return (
    <svg viewBox="0 0 48 48" className="size-5" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

function Field({ label, children, htmlFor, help }: { label: string; htmlFor: string; help?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-orq-ink">{label}</label>
      {children}
      {help ? <p className="text-sm text-orq-ink-muted">{help}</p> : null}
    </div>
  );
}

/** Sign in and sign up: email and password, plus Google when this Orqestra has it. */
export function AuthPage({ mode }: { mode: Mode }) {
  const copy = COPY[mode];
  const [params] = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const ids = { name: useId(), email: useId(), password: useId() };
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    document.title = `${copy.submit === "Sign in" ? "Sign in" : "Create account"} · Orqestra`;
  }, [copy.submit]);
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession });
  const options = useQuery({ queryKey: queryKeys.auth.signInOptions, queryFn: authApi.signInOptions, staleTime: Infinity });

  const submit = useMutation({
    mutationFn: () => mode === "sign-in"
      ? authApi.signInEmail({ email: email.trim(), password })
      : authApi.signUpEmail({ name: name.trim(), email: email.trim(), password }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      navigate(next, { replace: true });
    },
  });
  const google = useMutation({
    mutationFn: () => authApi.googleSignInUrl(next),
    onSuccess: (url) => window.location.assign(url),
  });

  if (session.isLoading) return <main className="orq-surface min-h-dvh"><div className="orq-page mx-auto px-4 pt-16"><PageSkeleton /></div></main>;
  if (session.data) return <Navigate to={next} replace />;

  // A Google sign-in that failed comes back here with ?error=<code>.
  const returnedError = params.get("error");
  const errorMessage = submit.isError
    ? authErrorMessage(submit.error)
    : google.isError
      ? authErrorMessage(google.error)
      : returnedError
        ? "Google sign-in didn't finish. Try again."
        : null;
  const returnedCopy = returnedError === "account_not_linked"
    ? "This email already has a password account. Sign in with your password."
    : null;
  const signUpClosed = mode === "sign-up" && options.data?.emailSignUp === false;
  const switchTo = mode === "sign-in" ? "/sign-up" : "/sign-in";
  const switchHref = next === "/" ? switchTo : `${switchTo}?next=${encodeURIComponent(next)}`;

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    submit.mutate();
  }

  return (
    <main className="orq-surface flex min-h-dvh items-start justify-center px-4 pt-16 sm:pt-24">
      <div className="w-full max-w-md space-y-8">
        <header className="space-y-3 text-center">
          <p className="orq-display text-lg font-semibold text-orq-accent">Orqestra</p>
          <h1 className="orq-display text-3xl font-semibold text-orq-ink">{copy.title}</h1>
          <p className="text-base text-orq-ink-muted">{copy.lede}</p>
        </header>

        <div className="space-y-6 rounded-2xl border border-orq-border bg-orq-raised p-6 sm:p-8">
          {(returnedCopy ?? errorMessage) ? (
            <p role="alert" className="rounded-lg bg-orq-warn-soft p-3 text-sm text-orq-ink">{returnedCopy ?? errorMessage}</p>
          ) : null}

          {signUpClosed ? (
            <p className="text-base text-orq-ink">New accounts are closed on this Orqestra. Ask your administrator for an invite.</p>
          ) : (
            <>
              {options.data?.google ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    onClick={() => google.mutate()}
                    disabled={google.isPending || submit.isPending}
                  >
                    <GoogleMark />
                    {google.isPending ? "Opening Google…" : "Continue with Google"}
                  </Button>
                  <div className="flex items-center gap-3 text-sm text-orq-ink-muted" aria-hidden="true">
                    <span className="h-px flex-1 bg-orq-border" />or<span className="h-px flex-1 bg-orq-border" />
                  </div>
                </>
              ) : null}

              <form className="space-y-4" onSubmit={onSubmit}>
                {mode === "sign-up" ? (
                  <Field label="Your name" htmlFor={ids.name}>
                    <Input id={ids.name} autoComplete="name" required value={name} onChange={(event) => setName(event.target.value)} className="min-h-11" />
                  </Field>
                ) : null}
                <Field label="Email" htmlFor={ids.email}>
                  <Input id={ids.email} type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} className="min-h-11" />
                </Field>
                <Field label="Password" htmlFor={ids.password} help={mode === "sign-up" ? "At least 8 characters." : undefined}>
                  <Input
                    id={ids.password}
                    type="password"
                    autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
                    required
                    minLength={mode === "sign-up" ? 8 : undefined}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="min-h-11"
                  />
                </Field>
                <Button type="submit" variant="orq" className="min-h-11 w-full" disabled={submit.isPending || google.isPending}>
                  {submit.isPending ? copy.busy : copy.submit}
                </Button>
              </form>
            </>
          )}
        </div>

        <p className="text-center text-sm text-orq-ink-muted">
          {copy.switchText}{" "}
          <Link to={switchHref} className="orq-focus rounded-sm text-orq-accent underline underline-offset-4">{copy.switchLink}</Link>
        </p>
      </div>
    </main>
  );
}
