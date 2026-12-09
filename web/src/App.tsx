import { Button } from "@paperclipai/ui-kit/button";

/**
 * Placeholder until the consumer pages move here (step 1, slice 6 of
 * doc/plans/2026-12-08-orqestra-saas-step1-accounts.md). It uses the shared
 * kit's tokens and Button, so it also proves the kit works in this app.
 */
export function App() {
  return (
    <main className="orq-surface flex min-h-screen items-center justify-center p-6">
      <div className="space-y-4 text-center">
        <h1 className="orq-display text-3xl font-semibold">Orqestra</h1>
        <p className="text-sm text-orq-ink-muted">The consumer app is on its way.</p>
        <Button disabled>Start a chat</Button>
      </div>
    </main>
  );
}
