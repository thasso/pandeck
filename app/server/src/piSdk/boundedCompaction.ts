/**
 * Bounded compaction summaries for pi sessions
 * (`docs/compaction-window.md` "Summary budget").
 *
 * pi's own summarizer asks the model to "PRESERVE all existing information"
 * of the previous summary and sets no output limit, so every compaction can
 * only grow the summary (earendil-works/pi#12242). Summaries of 500k
 * characters took longer than the Codex backend's 900-second stream limit,
 * after which every compaction failed and pi retried it before each turn
 * (earendil-works/pi#12483).
 *
 * This hidden extension answers `session_before_compact` with its own
 * compaction: the same preparation, cut point and structured format, but a
 * merging update prompt with a size target, and a hard output cap from
 * Settings (`models.compactionSummaryTokenCap`). The request goes through the
 * session's own model runtime, at the session's thinking level.
 *
 * A failed summary never falls back to pi's unbounded one: the handler
 * cancels and leaves the reason in {@link PiBoundedCompactionState.failure},
 * which the engine reports in place of pi's silent cancellation
 * (`piEngine.ts`). After {@link PI_THRESHOLD_COMPACTION_FAILURE_LIMIT}
 * failed threshold compactions in a row, threshold compaction pauses until
 * the next prompt; manual `/compact` and overflow recovery always run.
 */
import { randomUUID } from "node:crypto";
import {
  convertToLlm,
  serializeConversation,
  type CompactionResult,
  type ExtensionContext,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** Threshold compactions that may fail in a row before they pause. */
export const PI_THRESHOLD_COMPACTION_FAILURE_LIMIT = 2;

/** The engine-owned state the extension reads and reports through. */
export interface PiBoundedCompactionState {
  /** Most output tokens, reasoning included, one summary request may use. */
  tokenCap: number;
  /** Failed threshold compactions since the last success or prompt. */
  thresholdFailures: number;
  /** Why the last compaction failed, until the engine reports it. */
  failure?: string | undefined;
}

/** What a bounded compaction stores in its entry's `details`. */
export interface PiBoundedCompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
}

type StreamSimple = ExtensionContext["modelRegistry"]["streamSimple"];
type SummaryModel = Parameters<StreamSimple>[0];
type SummaryContext = Parameters<StreamSimple>[1];
type SummaryOptions = NonNullable<Parameters<StreamSimple>[2]>;
type SummaryResponse = Awaited<ReturnType<ReturnType<StreamSimple>["result"]>>;
type SummaryUsage = SummaryResponse["usage"];
type Preparation = SessionBeforeCompactEvent["preparation"];

const SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const FORMAT = `## Goal
[What the user is trying to accomplish; several items if the session covers different tasks]

## Constraints & Preferences
- [Constraints, preferences and requirements the user stated, or "(none)"]

## Progress
### Done
- [x] [Completed work, one short line per item]

### In Progress
- [ ] [Current work]

### Blocked
- [Open blockers, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Data, examples or references needed to continue, or "(none)"]`;

/**
 * The size the prompt asks for: a quarter of the cap, so reasoning and an
 * overrun still fit under it.
 */
export function summaryTargetTokens(tokenCap: number): number {
  return Math.max(1_000, Math.floor(tokenCap / 4));
}

function initialPrompt(target: number): string {
  return `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Keep the whole summary under about ${target.toLocaleString("en-US")} tokens.

Use this EXACT format:

${FORMAT}

Keep each section concise. Preserve exact file paths, function names, identifiers and error messages that are still relevant.`;
}

function updatePrompt(target: number): string {
  return `The messages above are NEW conversation messages. Rewrite the summary in <previous-summary> tags into ONE updated summary that also covers them. RULES:
- Keep the whole summary under about ${target.toLocaleString("en-US")} tokens, however long the session has run. Compress older material harder than recent material to stay within it.
- Write one merged summary, not the previous summary with additions appended.
- State each fact once: merge duplicates and overlapping items.
- Collapse finished work under "Done" to one short line per item, and group many small items into one line.
- Drop items that are resolved, superseded or no longer relevant (old blockers, abandoned approaches, replaced plans) unless they explain a decision still in force.
- Move items from "In Progress" to "Done" when completed, and rewrite "Next Steps" for the current state.
- Preserve exact file paths, function names, identifiers and error messages that are still relevant.

Use this EXACT format:

${FORMAT}`;
}

function turnPrefixPrompt(target: number): string {
  return `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above, under about ${target.toLocaleString("en-US")} tokens. It will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;
}

const FILE_BLOCK = /\s*<(read-files|modified-files)>[\s\S]*?<\/\1>/g;

/**
 * The previous summary without its file lists: they travel in `details` and
 * are appended again after the new summary, so the model never rewrites them.
 */
export function withoutFileLists(summary: string): string {
  return summary.replace(FILE_BLOCK, "").trimEnd();
}

/**
 * The file lists the new entry carries: pi's own from the summarized
 * messages (and from a previous pi-written compaction), plus those of a
 * previous compaction this extension wrote, which pi skips (`fromHook`).
 */
export function compactionFileLists(
  preparation: Preparation,
  branchEntries: readonly SessionEntry[],
): PiBoundedCompactionDetails {
  const read = new Set(preparation.fileOps.read);
  const modified = new Set([
    ...preparation.fileOps.edited,
    ...preparation.fileOps.written,
  ]);
  const previous = [...branchEntries]
    .reverse()
    .find((entry) => entry.type === "compaction");
  if (previous?.type === "compaction" && previous.fromHook) {
    const details = previous.details as Partial<PiBoundedCompactionDetails>;
    for (const file of stringArray(details?.readFiles)) read.add(file);
    for (const file of stringArray(details?.modifiedFiles)) modified.add(file);
  }
  return {
    readFiles: [...read].filter((file) => !modified.has(file)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** pi's file-list blocks, so the summary reads as one pi wrote. */
function formatFileLists(details: PiBoundedCompactionDetails): string {
  const sections: string[] = [];
  if (details.readFiles.length > 0)
    sections.push(
      `<read-files>\n${details.readFiles.join("\n")}\n</read-files>`,
    );
  if (details.modifiedFiles.length > 0)
    sections.push(
      `<modified-files>\n${details.modifiedFiles.join("\n")}\n</modified-files>`,
    );
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

function addUsage(a: SummaryUsage | undefined, b: SummaryUsage): SummaryUsage {
  if (!a) return b;
  return {
    ...a,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

export interface BoundedCompactionInput {
  event: Pick<
    SessionBeforeCompactEvent,
    "preparation" | "branchEntries" | "customInstructions" | "signal"
  >;
  model: SummaryModel;
  /** The session's thinking level; summaries reason at the same effort. */
  thinkingLevel: string | undefined;
  tokenCap: number;
  stream: StreamSimple;
}

/**
 * Write the compaction pi would, with bounded summaries. Throws with the
 * reason when a summary fails, stops at the cap or the request is aborted.
 */
export async function boundedCompaction(
  options: BoundedCompactionInput,
): Promise<CompactionResult<PiBoundedCompactionDetails>> {
  // The setting is global; a model with a smaller output maximum would reject
  // it, and pi clamps a request only to the context space left.
  const modelMax = options.model.maxTokens;
  const input =
    modelMax > 0 && modelMax < options.tokenCap
      ? { ...options, tokenCap: modelMax }
      : options;
  const { preparation, branchEntries, customInstructions } = input.event;
  const target = summaryTargetTokens(input.tokenCap);
  const focus = customInstructions
    ? `\n\nAdditional focus: ${customInstructions}`
    : "";
  const previous =
    preparation.previousSummary !== undefined
      ? withoutFileLists(preparation.previousSummary)
      : undefined;

  let usage: SummaryUsage | undefined;
  const summarize = async (prompt: string, label: string) => {
    const response = await requestSummary(input, prompt, label);
    usage = addUsage(usage, response.usage);
    return summaryText(response);
  };

  const historyPrompt = (): string => {
    const conversation = serializeConversation(
      convertToLlm(preparation.messagesToSummarize),
    );
    let text = `<conversation>\n${conversation}\n</conversation>\n\n`;
    if (previous !== undefined)
      text += `<previous-summary>\n${previous}\n</previous-summary>\n\n`;
    return (
      text +
      (previous !== undefined ? updatePrompt(target) : initialPrompt(target)) +
      focus
    );
  };

  let summary: string;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    const history =
      preparation.messagesToSummarize.length > 0
        ? await summarize(historyPrompt(), "Summarization")
        : (previous ?? "No prior history.");
    const prefixConversation = serializeConversation(
      convertToLlm(preparation.turnPrefixMessages),
    );
    const prefix = await summarize(
      `# Conversation\n${prefixConversation}\n\n# Instructions\n${turnPrefixPrompt(target)}${focus}`,
      "Turn prefix summarization",
    );
    summary = `${history}\n\n---\n\n**Turn Context (split turn):**\n\n${prefix}`;
  } else {
    summary = await summarize(historyPrompt(), "Summarization");
  }

  const details = compactionFileLists(preparation, branchEntries);
  return {
    summary: summary + formatFileLists(details),
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    ...(usage ? { usage } : {}),
    details,
  };
}

/**
 * Most output tokens and the reasoning effort of one summary request. The cap
 * bounds the whole response, reasoning included: most adapters send
 * `maxTokens` as that ceiling, while pi-ai's budget-thinking ones (Anthropic
 * Messages without adaptive thinking, Bedrock Claude without it) send
 * `maxTokens` plus the thinking budget. Their request body is clamped back to
 * the cap, with the budget at most half of it; any other body passes as it is.
 */
function summaryOutputOptions(
  input: BoundedCompactionInput,
): Pick<SummaryOptions, "maxTokens" | "reasoning" | "onPayload"> {
  const level = input.thinkingLevel;
  const reasoning =
    input.model.reasoning && level && level !== "off"
      ? { reasoning: level as NonNullable<SummaryOptions["reasoning"]> }
      : {};
  return {
    maxTokens: input.tokenCap,
    ...reasoning,
    onPayload: (payload) => withinOutputCap(payload, input.tokenCap),
  };
}

type PayloadRecord = Record<string, unknown>;

function isPayloadRecord(value: unknown): value is PayloadRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The request body with its response ceiling at most `cap`, or `undefined` to
 * send it unchanged. Reads the providers' own fields: Anthropic Messages'
 * `max_tokens` and `thinking`, Bedrock Converse's `inferenceConfig.maxTokens`
 * and `additionalModelRequestFields.thinking`.
 */
function withinOutputCap(payload: unknown, cap: number): unknown {
  if (!isPayloadRecord(payload)) return undefined;
  if (typeof payload.max_tokens === "number") {
    if (payload.max_tokens <= cap) return undefined;
    return {
      ...payload,
      max_tokens: cap,
      ...thinkingWithin(payload.thinking, cap),
    };
  }
  const inference = payload.inferenceConfig;
  if (!isPayloadRecord(inference) || typeof inference.maxTokens !== "number")
    return undefined;
  if (inference.maxTokens <= cap) return undefined;
  const extra = payload.additionalModelRequestFields;
  return {
    ...payload,
    inferenceConfig: { ...inference, maxTokens: cap },
    ...(isPayloadRecord(extra)
      ? {
          additionalModelRequestFields: {
            ...extra,
            ...thinkingWithin(extra.thinking, cap),
          },
        }
      : {}),
  };
}

/** A budget-based `thinking` block whose budget fits half the cap. */
function thinkingWithin(
  thinking: unknown,
  cap: number,
): { thinking?: PayloadRecord } {
  if (
    !isPayloadRecord(thinking) ||
    thinking.type !== "enabled" ||
    typeof thinking.budget_tokens !== "number"
  )
    return {};
  return {
    thinking: {
      ...thinking,
      budget_tokens: Math.min(thinking.budget_tokens, Math.floor(cap / 2)),
    },
  };
}

async function requestSummary(
  input: BoundedCompactionInput,
  prompt: string,
  label: string,
): Promise<SummaryResponse> {
  const context: SummaryContext = {
    systemPrompt: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: prompt }],
        timestamp: Date.now(),
      },
    ],
  };
  const options: SummaryOptions = {
    ...summaryOutputOptions(input),
    signal: input.event.signal,
    // A one-off request: no cache writes, and its own routing id, as pi's.
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  const response = await input.stream(input.model, context, options).result();
  if (response.stopReason === "error" || response.stopReason === "aborted")
    throw new Error(
      `${label} failed: ${response.errorMessage || response.stopReason}`,
    );
  if (response.stopReason === "length")
    throw new Error(
      `${label} failed: the summary reached the limit of ${input.tokenCap.toLocaleString("en-US")} output tokens before it was complete`,
    );
  if (response.content.some((block) => block.type === "toolCall"))
    throw new Error(`${label} failed: the model tried to call a tool`);
  return response;
}

function summaryText(response: SummaryResponse): string {
  const text = response.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
    .trim();
  if (!text) throw new Error("Summarization failed: the summary was empty");
  return text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The hidden extension. It must never throw: pi swallows a handler's throw
 * and then runs its own unbounded summary.
 */
export function createPiBoundedCompactionExtension(
  state: PiBoundedCompactionState,
): ExtensionFactory {
  return (pi) => {
    pi.on("input", () => {
      state.thresholdFailures = 0;
    });
    pi.on("session_before_compact", async (event, ctx) => {
      state.failure = undefined;
      if (
        event.reason === "threshold" &&
        state.thresholdFailures >= PI_THRESHOLD_COMPACTION_FAILURE_LIMIT
      )
        return { cancel: true };
      const model = ctx.model;
      // pi refuses a compaction without a model before it emits this event.
      if (!model) return { cancel: true };
      try {
        const compaction = await boundedCompaction({
          event,
          model,
          thinkingLevel: ctx.thinkingLevel,
          tokenCap: state.tokenCap,
          stream: (m, c, o) => ctx.modelRegistry.streamSimple(m, c, o),
        });
        state.thresholdFailures = 0;
        return { compaction };
      } catch (error) {
        if (event.signal.aborted) return { cancel: true };
        let failure = errorText(error);
        if (event.reason === "threshold") {
          state.thresholdFailures += 1;
          if (state.thresholdFailures >= PI_THRESHOLD_COMPACTION_FAILURE_LIMIT)
            failure += `. Automatic compaction is paused after ${PI_THRESHOLD_COMPACTION_FAILURE_LIMIT} failures in a row, until the next prompt or /compact.`;
        }
        state.failure = failure;
        return { cancel: true };
      }
    });
  };
}
