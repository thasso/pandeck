import type { DisplayMessage } from "@assistant/shared";
import { extractPaObjectLinkUris } from "@assistant/shared/objectLinks";

/** Session ids named in the rendered text, lower-cased like the autolink's lookup. */
const SESSION_ID_IN_TEXT =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

type MessageMentions = {
  sessionIds: readonly string[];
  paUris: readonly string[];
};

const EMPTY: readonly string[] = [];
const NO_MENTIONS: MessageMentions = { sessionIds: EMPTY, paUris: EMPTY };
// The display projection reuses unchanged rows and replaces changed rows,
// including the live tail. A weak key lets removed rows leave with their cache.
const mentionsByMessage = new WeakMap<DisplayMessage, MessageMentions>();

/**
 * What the transcript's link references are narrowed against.
 *
 * Both reference lists (`pa://` objects in `App.tsx`, sessions in
 * `MessageList.tsx`) are filtered to the objects the rendered text MENTIONS, so
 * naming an unrelated object is not a content change for every message on
 * screen. That makes this scan load-bearing in a way it was not when it only
 * decided which links to ask the server about: a field it forgets is a link
 * that silently renders without its title.
 *
 * So the one rule here is that it must cover EVERY string a transcript row
 * hands to `Markdown` with reference props. Today that is a text block and a
 * compaction card's summary (`AssistantMessage.tsx`); a peer-prompt card gets
 * no reference props and so needs no mention. Add the field here in the same
 * change that renders it.
 */
function mentionsOf(message: DisplayMessage): MessageMentions {
  const cached = mentionsByMessage.get(message);
  if (cached) return cached;

  let sessionIds: string[] | undefined;
  let paUris: string[] | undefined;
  for (const block of message.blocks) {
    const text =
      block.kind === "text"
        ? block.text
        : block.kind === "compaction"
          ? block.compaction.summary
          : "";
    if (!text) continue;
    for (const match of text.matchAll(SESSION_ID_IN_TEXT))
      (sessionIds ??= []).push(match[0].toLowerCase());
    for (const uri of extractPaObjectLinkUris(text)) (paUris ??= []).push(uri);
  }
  const mentions =
    sessionIds || paUris
      ? { sessionIds: sessionIds ?? EMPTY, paUris: paUris ?? EMPTY }
      : NO_MENTIONS;
  mentionsByMessage.set(message, mentions);
  return mentions;
}

export function mentionedSessionIds(
  messages: readonly DisplayMessage[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages)
    for (const id of mentionsOf(message).sessionIds) ids.add(id);
  return ids;
}

/** `pa://` uris the rendered text mentions, with the renderer's own extractor. */
export function mentionedPaUris(messages: readonly DisplayMessage[]): string[] {
  const uris = new Set<string>();
  for (const message of messages)
    for (const uri of mentionsOf(message).paUris) uris.add(uri);
  return [...uris];
}
