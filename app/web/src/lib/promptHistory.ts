import type { DisplayMessage } from "@assistant/shared";
import { VOICE_REPLY_HINT } from "./conversationText.ts";

/**
 * The prompts the user typed in this transcript, oldest first, as the composer's
 * arrow keys walk them: never a peer's, a schedule's or the system's, and a
 * prompt sent twice in a row once. Each is what sends the same thing again: a
 * leading slash that invoked nothing is escaped, or it would now run a command.
 */
export function promptHistoryOf(messages: readonly DisplayMessage[]): string[] {
  const prompts: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    if (message.promptOrigin && message.promptOrigin.kind !== "human") continue;
    let text = message.blocks
      .map((block) => (block.kind === "text" ? block.text : ""))
      .join("")
      .trim();
    if (text.endsWith(VOICE_REPLY_HINT))
      text = text.slice(0, -VOICE_REPLY_HINT.length).trim();
    if (text.startsWith("/") && !message.skillCommand) text = `/${text}`;
    if (text && text !== prompts.at(-1)) prompts.push(text);
  }
  return prompts;
}

/**
 * Whether the caret sits on the field's first (`up`) or last (`down`) line AS
 * DRAWN, so an arrow key has no line left to move to. A long line wraps, so the
 * text's own line breaks do not answer it; a hidden copy of the field does.
 */
export function caretAtFieldEdge(
  field: HTMLTextAreaElement,
  direction: "up" | "down",
): boolean {
  const { value, selectionStart: caret, selectionEnd } = field;
  if (caret !== selectionEnd) return false;
  const beyond =
    direction === "up" ? value.slice(0, caret) : value.slice(caret);
  if (beyond.includes("\n")) return false;
  if (!beyond) return true;

  const style = getComputedStyle(field);
  const copy = document.createElement("div");
  for (const property of [
    "font",
    "letter-spacing",
    "word-spacing",
    "text-indent",
    "text-transform",
    "tab-size",
    "line-height",
    "padding",
  ])
    copy.style.setProperty(property, style.getPropertyValue(property));
  Object.assign(copy.style, {
    position: "absolute",
    visibility: "hidden",
    boxSizing: "border-box",
    width: `${field.clientWidth}px`,
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
  });
  // The whole text, so a word wraps in the copy where it wraps in the field.
  const at = document.createElement("span");
  const edge = document.createElement("span");
  if (direction === "up")
    copy.append(edge, value.slice(0, caret), at, value.slice(caret));
  else copy.append(value.slice(0, caret), at, value.slice(caret), edge);
  document.body.append(copy);
  const sameLine = at.offsetTop === edge.offsetTop;
  copy.remove();
  return sameLine;
}

/** Puts the caret after the field's last character, in view. */
export function caretToFieldEnd(field: HTMLTextAreaElement): void {
  field.setSelectionRange(field.value.length, field.value.length);
  field.scrollTop = field.scrollHeight;
}
