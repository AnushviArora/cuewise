"use client";

/** Shown if a page crashes. No error details are shown to visitors. */
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main id="main" className="mx-auto flex min-h-dvh max-w-lg flex-col items-center justify-center gap-4 px-5 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="text-sm text-muted">Please try again. If it keeps happening, reload the page.</p>
      <button type="button" onClick={reset} className="rounded-xl bg-accent px-5 py-3 text-sm font-semibold text-accent-on">
        Try again
      </button>
    </main>
  );
}
