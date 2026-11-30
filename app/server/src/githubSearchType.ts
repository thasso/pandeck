/**
 * Whether a GitHub issue search names its type (`is:pr`, `type:issue`, …),
 * one rule for both sides (Task-1448): the gateway edge forwards
 * `/search/issues` only for a typed search, and ticket search adds the types
 * itself only when the text names none.
 *
 * Import-free on purpose: the gateway may import it (`workerBoundary.test.ts`
 * `GATEWAY_ALLOWED`), and its closure must stay `node:`-only.
 */

const TYPE_QUALIFIERS = new Set([
  "is:issue",
  "is:pr",
  "is:pull-request",
  "type:issue",
  "type:pr",
]);

/**
 * `typed` when a standalone type qualifier stands outside every quoted
 * phrase; `untyped` when none does; `ambiguous` for quoting a reader could
 * split two ways: an unmatched `"`, or a `\"` that GitHub might read as an
 * escape. A quoted phrase is one word with what touches it (`label:"a b"`),
 * so a qualifier inside or glued to one does not count.
 */
export function githubSearchType(
  text: string,
): "typed" | "untyped" | "ambiguous" {
  if (text.includes('\\"')) return "ambiguous";
  const words: string[] = [];
  let word = "";
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    if (!quoted && /\s/.test(c)) {
      words.push(word);
      word = "";
    } else word += c;
  }
  if (quoted) return "ambiguous";
  words.push(word);
  return words.some((w) => TYPE_QUALIFIERS.has(w.toLowerCase()))
    ? "typed"
    : "untyped";
}
