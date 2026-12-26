/**
 * pi's context reading, anchored on what the provider last counted.
 *
 * pi's own reading (`AgentSession.getContextUsage`) is the last trusted
 * assistant usage plus an estimate of the messages after it — until any
 * context edit lands after that usage. From then on pi distrusts the reading
 * and estimates the WHOLE context from text length, which on a long session can
 * be tens of thousands of tokens short. pi writes such edits itself (a cut-off
 * tool call it refuses, with its result) and Pandeck does too (a continued
 * failed turn, dropped encrypted reasoning); usually they remove a few hundred
 * tokens, and a session whose turns keep failing never gets a new reading.
 *
 * This keeps the provider's number and estimates only what changed since:
 * the anchor is the last assistant after the latest compaction that reports
 * usage and did not error or abort; edits written after it subtract the
 * estimated size of what they removed or shrank; messages after it in the
 * projected context add their estimate, as pi's own reading does. Without such
 * an anchor it answers nothing and pi's reading stands (unknown right after a
 * compaction, an estimate in a session that never got a reply).
 */
import {
  calculateContextTokens,
  estimateTokens,
  sessionEntryToContextMessages,
  type AgentSession,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

type AgentMessage = Parameters<typeof estimateTokens>[0];
type MessageEntry = Extract<SessionEntry, { type: "message" }>;
type AssistantMessage = Extract<MessageEntry["message"], { role: "assistant" }>;

function isTrustedReading(entry: SessionEntry): entry is MessageEntry & {
  message: AssistantMessage;
} {
  if (entry.type !== "message" || entry.message.role !== "assistant")
    return false;
  const { stopReason, usage } = entry.message;
  return (
    stopReason !== "aborted" &&
    stopReason !== "error" &&
    calculateContextTokens(usage) > 0
  );
}

/**
 * The model-context size of `entry` (a message or an extension's custom
 * message, as pi projects it) under `edit`, or 0 when the edit omits it.
 */
function estimated(
  entry: SessionEntry,
  edit: { content: unknown } | null | undefined,
): number {
  if (edit === null) return 0;
  let tokens = 0;
  for (const message of sessionEntryToContextMessages(entry))
    tokens += estimateTokens(
      edit === undefined
        ? message
        : ({ ...message, content: edit.content } as AgentMessage),
    );
  return tokens;
}

/**
 * Context tokens anchored on the provider's last reading, or undefined when
 * there is no reading to anchor on and pi's own reading should stand.
 */
export function anchoredContextTokens(
  session: Pick<AgentSession, "sessionManager">,
): number | undefined {
  const manager = session.sessionManager;
  const branch = manager.getBranch();
  let compactionAt = -1;
  for (let i = branch.length - 1; i >= 0; i--)
    if (branch[i]!.type === "compaction") {
      compactionAt = i;
      break;
    }
  let anchorAt = -1;
  for (let i = branch.length - 1; i > compactionAt; i--)
    if (isTrustedReading(branch[i]!)) {
      anchorAt = i;
      break;
    }
  if (anchorAt === -1) return undefined;
  const anchor = branch[anchorAt] as MessageEntry & {
    message: AssistantMessage;
  };

  // Each entry's edit as the provider saw it at the anchor, then as it is.
  const byId = new Map(branch.map((entry) => [entry.id, entry]));
  const indexOf = new Map(branch.map((entry, i) => [entry.id, i]));
  const before = new Map<string, { content: unknown } | null>();
  const after = new Map<string, { content: unknown } | null>();
  branch.forEach((entry, i) => {
    if (entry.type !== "context_edit") return;
    (i < anchorAt ? before : after).set(entry.targetId, entry.replacement);
  });

  // The anchor's own reply is context only while it is not omitted.
  const usage = anchor.message.usage;
  const promptSide = usage.input + usage.cacheRead + usage.cacheWrite;
  let tokens =
    after.get(anchor.id) === null ? promptSide : calculateContextTokens(usage);

  // Edits since the anchor to what it had counted, the anchor's own reply
  // included when an edit shrank it rather than omitting it (handled above).
  // Only entries in the compaction-aware context count: the anchor follows the
  // latest compaction, so what pi keeps before it now is what it kept then,
  // and an entry summarized away was never part of the provider's count.
  const projected = manager.buildSessionProjection().entries;
  const inContext = new Set(projected.map(({ sourceEntry }) => sourceEntry.id));
  for (const [targetId, replacement] of after) {
    if (targetId === anchor.id && replacement === null) continue;
    if (!inContext.has(targetId)) continue;
    const target = byId.get(targetId);
    const index = indexOf.get(targetId);
    if (!target || index === undefined || index > anchorAt) continue;
    const then = before.has(targetId) ? before.get(targetId) : undefined;
    tokens -= estimated(target, then) - estimated(target, replacement);
  }

  // Messages after the anchor, as the projected context holds them.
  for (const { sourceEntry, messages } of projected) {
    if ((indexOf.get(sourceEntry.id) ?? -1) <= anchorAt) continue;
    for (const message of messages) tokens += estimateTokens(message);
  }
  return Math.max(0, Math.round(tokens));
}

/**
 * pi's session stats with the context reading anchored on the provider's last
 * count when there is one ({@link anchoredContextTokens}).
 */
export function piSessionStats(
  session: Pick<AgentSession, "sessionManager" | "getSessionStats">,
): ReturnType<AgentSession["getSessionStats"]> {
  const stats = session.getSessionStats();
  const usage = stats.contextUsage;
  if (!usage) return stats;
  const tokens = anchoredContextTokens(session);
  if (tokens === undefined) return stats;
  return {
    ...stats,
    contextUsage: {
      ...usage,
      tokens,
      percent:
        usage.contextWindow > 0 ? (tokens / usage.contextWindow) * 100 : null,
    },
  };
}
