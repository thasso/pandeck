import { useEffect, useState } from "react";

type Highlighter = typeof import("./highlighter.ts");
let highlighter: Highlighter | undefined;
let pending: Promise<Highlighter> | undefined;

function loadHighlighter(): Promise<Highlighter> {
  return (pending ??= import("./highlighter.ts")
    .then((module) => (highlighter = module))
    .finally(() => {
      pending = undefined;
    }));
}

/** Return the shared highlighter once the requested grammar is ready. */
export function useHighlighterLanguage(
  language?: string,
): Highlighter | undefined {
  // Read the module and grammar caches on every render. Reopening an already
  // highlighted block should not flash plaintext.
  const ready = highlighter?.isLanguageSupported(language)
    ? highlighter
    : undefined;
  const [, setLoadVersion] = useState(0);

  useEffect(() => {
    if (ready || !language || language === "plaintext") return;
    let cancelled = false;
    void (highlighter ? Promise.resolve(highlighter) : loadHighlighter())
      .then((module) => module.ensureLanguageLoaded(language))
      .then((loaded) => {
        if (!cancelled && loaded) setLoadVersion((current) => current + 1);
      })
      // A failed optional import leaves the source usable as plaintext.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ready, language]);

  return ready;
}
