import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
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
 * Arrow Up/Down through the user's earlier prompts, like a shell. A recalled
 * prompt only covers the draft: the draft itself, and its stored copy, stay as
 * they are until the user edits or sends, so neither a reload nor another
 * session loses it. An edit makes the shown text the draft.
 */
export function usePromptHistory({
  source,
  draft,
  draftKey,
  setDraft,
  field,
}: {
  source: PromptHistorySource | undefined;
  draft: string;
  /** The session draft `draft` belongs to; a recall never crosses it. */
  draftKey: string | undefined;
  /** Stores the draft. Stable. */
  setDraft: (text: string) => void;
  field: RefObject<HTMLTextAreaElement | null>;
}): {
  /** What the field shows: the recalled prompt, else the draft. */
  text: string;
  /** Replaces what the field shows, ending the recall. Stable. */
  setText: (text: string) => void;
  /** The field shows a recalled prompt, untouched. */
  recalling: boolean;
  /** Handles the key and answers true, or leaves it to the field. */
  onArrowKey: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
} {
  const [recall, setRecall] = useState<{
    /** Steps back from the newest prompt, so older ones loading in front never shift it. */
    back: number;
    text: string;
    draftKey: string | undefined;
  } | null>(null);
  const current = recall?.draftKey === draftKey ? recall : null;
  // Another session's recall ends here, not merely hidden until its return.
  if (recall && !current) setRecall(null);

  const setText = useCallback(
    (text: string) => {
      setRecall(null);
      setDraft(text);
    },
    [setDraft],
  );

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
      return true;
    }
    const prompts = source.read();
    const back = (current?.back ?? 0) + (up ? 1 : -1);
    // One ahead, so the next press usually finds its prompt loaded.
    if (up && back >= prompts.length) source.loadOlder();
    const prompt = prompts[prompts.length - back];
    if (prompt === undefined) return false;
    event.preventDefault();
    setRecall({ back, text: prompt, draftKey });
    return true;
  };

  return {
    text: current?.text ?? draft,
    setText,
    recalling: current !== null,
    onArrowKey,
  };
}
