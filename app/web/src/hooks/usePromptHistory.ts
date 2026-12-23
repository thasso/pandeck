import {
  type KeyboardEvent,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { caretAtFieldEdge, caretToFieldEnd } from "../lib/promptHistory.ts";

/** Where the composer reads the session's earlier prompts, at key time. */
export interface PromptHistorySource {
  /** The user's prompts in the loaded transcript, oldest first. */
  read: () => string[];
  /** Ask for an older part of the transcript, when there is one. */
  loadOlder: () => void;
}

/**
 * Arrow Up/Down through the user's earlier prompts, like a shell. The unsent
 * draft waits past the newest entry. Editing a recalled prompt makes it the
 * draft, so walking on never discards typed text.
 */
export function usePromptHistory({
  source,
  text,
  textKey,
  setText,
  field,
}: {
  source: PromptHistorySource | undefined;
  text: string;
  /** The session draft `text` belongs to; a recall never crosses it. */
  textKey: string | undefined;
  setText: (text: string) => void;
  field: RefObject<HTMLTextAreaElement | null>;
}): {
  /** The field shows a recalled prompt, untouched. */
  recalling: boolean;
  /** Handles the key and answers true, or leaves it to the field. */
  onArrowKey: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
} {
  const [recall, setRecall] = useState<{
    /** Steps back from the newest prompt, so older ones loading in front never shift it. */
    back: number;
    text: string;
    draft: string;
    textKey: string | undefined;
  } | null>(null);
  const current =
    recall && recall.text === text && recall.textKey === textKey
      ? recall
      : null;

  // The caret goes to the end of what was recalled, once it is in the field.
  useLayoutEffect(() => {
    const el = field.current;
    if (!recall || !el || el.value !== recall.text) return;
    caretToFieldEnd(el);
  }, [recall, field]);

  const onArrowKey = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!source || (event.key !== "ArrowUp" && event.key !== "ArrowDown"))
      return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
      return false;
    if (event.nativeEvent.isComposing) return false;
    const up = event.key === "ArrowUp";
    if (!up && !current) return false;
    if (!caretAtFieldEdge(event.currentTarget, up ? "up" : "down"))
      return false;

    if (!up && current?.back === 1) {
      event.preventDefault();
      setRecall(null);
      setText(current.draft);
      return true;
    }
    const prompts = source.read();
    const back = (current?.back ?? 0) + (up ? 1 : -1);
    // One ahead, so the next press usually finds its prompt loaded.
    if (up && back >= prompts.length) source.loadOlder();
    const prompt = prompts[prompts.length - back];
    if (prompt === undefined) return false;
    event.preventDefault();
    setRecall({ back, text: prompt, draft: current?.draft ?? text, textKey });
    setText(prompt);
    return true;
  };

  return { recalling: current !== null, onArrowKey };
}
