/** Pure line and word diff helpers used by native edit tool cards. */

type MarkdownDiffRunType = "equal" | "add" | "del";

export interface MarkdownDiffRun {
  type: MarkdownDiffRunType;
  /** The lines in this run (no trailing newlines). */
  lines: string[];
}

/** One inline word-level segment: contiguous unchanged, added, or removed text. */
export interface MarkdownWordSegment {
  type: MarkdownDiffRunType;
  text: string;
}

export interface MarkdownDiffOptions {
  /** Treat leading/trailing whitespace as insignificant when comparing. */
  ignoreWhitespace?: boolean;
  /**
   * Token splitter for the WORD diff. Defaults to whitespace-delimited words,
   * which is right for prose; code callers pass a finer one (see
   * `toolOutput.ts`'s `tokenizeCode`) so a mark lands on the identifier that
   * changed rather than the whole `oldName(1);` blob.
   */
  tokenize?: (text: string) => string[];
}

/** Beyond this token-pair product we skip LCS and emit a coarse whole-block diff. */
const LCS_CELL_LIMIT = 4_000_000;

/**
 * Line-level diff between two texts, as ordered runs (adjacent same-type runs
 * merged). Common prefix/suffix are trimmed before the LCS so large mostly
 * unchanged documents stay cheap; a pathologically large differing middle
 * degrades to one delete + one add run rather than a slow DP.
 */
export function diffMarkdownLines(
  oldText: string,
  newText: string,
  options: MarkdownDiffOptions = {},
): MarkdownDiffRun[] {
  const norm = options.ignoreWhitespace
    ? (line: string) => line.trim()
    : identity;
  return diffTokens(splitLines(oldText), splitLines(newText), norm).map(
    (run) => ({ type: run.type, lines: run.tokens }),
  );
}

/**
 * Word-level diff between two texts, as ordered inline segments. Whitespace is
 * kept as its own tokens so spacing is preserved when segments are concatenated.
 */
export function diffMarkdownWords(
  oldText: string,
  newText: string,
  options: MarkdownDiffOptions = {},
): MarkdownWordSegment[] {
  const norm = options.ignoreWhitespace
    ? (token: string) => (/^\s+$/.test(token) ? " " : token)
    : identity;
  const split = options.tokenize ?? tokenizeWords;
  return diffTokens(split(oldText), split(newText), norm).map((run) => ({
    type: run.type,
    text: run.tokens.join(""),
  }));
}

interface TokenRun {
  type: MarkdownDiffRunType;
  tokens: string[];
}

/**
 * Core diff over two token arrays, comparing tokens by their normalized key but
 * emitting the original tokens. Trims common prefix/suffix, then LCS on the
 * middle (with a coarse fallback for very large regions).
 */
function diffTokens(
  a: string[],
  b: string[],
  norm: (token: string) => string,
): TokenRun[] {
  const aKeys = a.map(norm);
  const bKeys = b.map(norm);

  const runs: TokenRun[] = [];
  const push = (type: MarkdownDiffRunType, tokens: string[]) => {
    if (tokens.length === 0) return;
    const last = runs[runs.length - 1];
    if (last && last.type === type) last.tokens.push(...tokens);
    else runs.push({ type, tokens: [...tokens] });
  };

  let start = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (start < maxPrefix && aKeys[start] === bKeys[start]) start++;
  push("equal", a.slice(0, start));

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && aKeys[aEnd - 1] === bKeys[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const aMid = a.slice(start, aEnd);
  const bMid = b.slice(start, bEnd);
  if (
    aMid.length === 0 ||
    bMid.length === 0 ||
    aMid.length * bMid.length > LCS_CELL_LIMIT
  ) {
    push("del", aMid);
    push("add", bMid);
  } else {
    for (const op of lcsDiff(
      aKeys.slice(start, aEnd),
      bKeys.slice(start, bEnd),
      aMid,
      bMid,
    ))
      push(op.type, op.tokens);
  }

  push("equal", a.slice(aEnd));
  return runs;
}

/** Classic LCS DP edit script; compares by keys, emits the paired originals. */
function lcsDiff(
  aKeys: string[],
  bKeys: string[],
  a: string[],
  b: string[],
): TokenRun[] {
  const n = aKeys.length;
  const m = bKeys.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  const at = (i: number, j: number) => dp[i * width + j]!;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        aKeys[i] === bKeys[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }

  const ops: TokenRun[] = [];
  const emit = (type: MarkdownDiffRunType, token: string) => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.tokens.push(token);
    else ops.push({ type, tokens: [token] });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aKeys[i] === bKeys[j]) {
      emit("equal", a[i]!);
      i++;
      j++;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      emit("del", a[i]!);
      i++;
    } else {
      emit("add", b[j]!);
      j++;
    }
  }
  while (i < n) emit("del", a[i++]!);
  while (j < m) emit("add", b[j++]!);
  return ops;
}

function identity(value: string): string {
  return value;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

/** Split into alternating word and whitespace tokens, preserving all characters. */
function tokenizeWords(text: string): string[] {
  if (text === "") return [];
  return text
    .replace(/\r\n/g, "\n")
    .split(/(\s+)/)
    .filter((token) => token.length > 0);
}
