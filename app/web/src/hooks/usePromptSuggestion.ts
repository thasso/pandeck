import { useCallback, useEffect, useRef, useState } from "react";
import { suggestPrompt } from "../lib/suggestPrompt.ts";

/** The reply a suggestion would answer; a new object only when it changes. */
export interface PromptSuggestionTarget {
  sessionId: string;
  replyId: string;
}

/**
 * The suggested next prompt for `target`'s reply. It is asked for once, and only
 * when `wanted` (an empty field that could take it); a failure is silent, since
 * nobody asked for this. The answer belongs to its target alone, so a new turn
 * or another session drops it, late answers included.
 */
export function usePromptSuggestion(
  target: PromptSuggestionTarget | null | undefined,
  wanted: boolean,
): { suggestion: string | null; dismiss: () => void } {
  const [answer, setAnswer] = useState<{
    target: PromptSuggestionTarget;
    text: string;
  } | null>(null);
  const askedFor = useRef<PromptSuggestionTarget | null>(null);

  useEffect(() => {
    if (!target || !wanted || askedFor.current === target) return;
    askedFor.current = target;
    suggestPrompt(target.sessionId).then(
      (text) => {
        if (text && askedFor.current === target) setAnswer({ target, text });
      },
      () => undefined,
    );
  }, [target, wanted]);

  const dismiss = useCallback(() => setAnswer(null), []);
  return {
    suggestion:
      wanted && answer !== null && answer.target === target
        ? answer.text
        : null,
    dismiss,
  };
}
