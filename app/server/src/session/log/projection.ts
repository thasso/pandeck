/**
 * Project raw log entries into the two conversation views:
 *   - CLIENT: strips server-only fields (`providerMessageId`, `metadata`,
 *     `clientRequestId`) — the public {@link SessionEntry}.
 *   - SERVER: retains them for fork/resume anchoring and log-search.
 *
 * Bookkeeping entries (`message.providerBound`, `tool.audit`, `run.*`,
 * `command.*`) are NOT conversation entries and project to `null` here; query
 * them via the store's audit-specific helpers instead.
 */
import type {
  AgentContentBlock,
  SessionEntry,
} from "@assistant/shared/session";
import type {
  ClientTimelineEntry,
  HostCommandClientEntry,
} from "@assistant/shared/runtime";
import {
  isConversationEntry,
  isHostCommandResultEntry,
  type ConversationRawEntry,
  type AssistantRawEntry,
  type HostCommandResultEntry,
  type ProviderNoticeEntry,
  type SessionLogEntry,
  type ToolResultRawEntry,
} from "./rawEntry.ts";
import {
  lazyAssistantContent,
  lazyToolResultContent,
  compactToolCardPayload,
  resultKeepsFullToolInput,
  shouldKeepFullToolInput,
  toolInputExceedsInline,
  type ToolCallInfo,
} from "./timelinePayloadPolicy.ts";

// The client timeline types live in the shared package; re-export for the
// server's existing importers.
export type { ClientTimelineEntry, HostCommandClientEntry };

/** Server projection = the client entry plus retained server-only anchoring fields. */
export type ServerSessionEntry = SessionEntry & {
  providerMessageId?: string;
  /**
   * The native id this entry's TURN ends on (see
   * `MessageProviderBoundEntry.providerTurnEndId`). Present on every aggregated
   * assistant entry a turn reconciliation placed — equal to `providerMessageId`
   * whenever the turn ended on its own final message — and absent otherwise, so
   * its presence is what tells a reconciled binding from one that never resolved
   * a turn end.
   */
  providerTurnEndId?: string;
  metadata?: Record<string, unknown>;
  clientRequestId?: string;
};

/** The native ids one entry is bound to, as {@link effectiveBindings} resolves them. */
interface EntryBinding {
  providerMessageId: string;
  providerTurnEndId?: string;
}

/** Project a raw host-command result entry into its client timeline form. */
export function projectHostCommandForClient(
  entry: HostCommandResultEntry,
): HostCommandClientEntry {
  return {
    id: entry.id,
    seq: entry.seq,
    createdAt: entry.createdAt,
    ...(entry.inheritedFrom ? { inheritedFrom: entry.inheritedFrom } : {}),
    type: "command.result",
    name: entry.name,
    card: entry.card,
  };
}

export function projectProviderNoticeForClient(
  entry: ProviderNoticeEntry,
): SessionEntry {
  const info = entry.providerError;
  const details = [
    info ? `Provider diagnostic: ${info.kind} — ${info.rawMessage}` : undefined,
    info?.provider || info?.model
      ? `Model: ${[info.provider, info.model].filter(Boolean).join("/")}`
      : undefined,
    entry.attempt !== undefined
      ? `Attempt: ${entry.attempt}/${entry.maxAttempts ?? "?"}`
      : undefined,
    entry.delayMs !== undefined ? `Retry delay: ${entry.delayMs}ms` : undefined,
    entry.phase ? `Phase: ${entry.phase}` : undefined,
    entry.requestBytes !== undefined
      ? `Request bytes: ${entry.requestBytes}`
      : undefined,
  ].filter((detail): detail is string => Boolean(detail));
  const message = details.length
    ? `${entry.message}\n\n${details.join("\n")}`
    : entry.message;
  return {
    id: entry.id,
    seq: entry.seq,
    createdAt: entry.createdAt,
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: message }],
    ...(entry.severity === "error" ? { error: entry.message } : {}),
  };
}

/** Build the full server entry from a conversation raw entry (retains everything renderable + anchors). */
function projectForServer(
  entry: ConversationRawEntry,
  binding?: EntryBinding,
): ServerSessionEntry {
  const base = projectForClient(entry, binding);
  const server: ServerSessionEntry = { ...base };
  const anchor = binding?.providerMessageId ?? entry.providerMessageId;
  if (anchor !== undefined) server.providerMessageId = anchor;
  if (binding?.providerTurnEndId !== undefined)
    server.providerTurnEndId = binding.providerTurnEndId;
  if (entry.metadata !== undefined) server.metadata = entry.metadata;
  if (entry.role === "user" && entry.clientRequestId !== undefined)
    server.clientRequestId = entry.clientRequestId;
  return server;
}

/** Build the client entry from a conversation raw entry (server-only fields removed). */
export function projectForClient(
  entry: ConversationRawEntry,
  binding?: EntryBinding,
): SessionEntry {
  const envelope = {
    id: entry.id,
    seq: entry.seq,
    createdAt: entry.createdAt,
    // The native anchor itself stays server-side; the client learns only WHETHER
    // this entry can be branched at, which is what decides if the transcript
    // offers the action (see `SessionEntry.forkable`). Both binding routes count
    // — see `effectiveBindings`.
    ...((binding?.providerMessageId ?? entry.providerMessageId)
      ? { forkable: true as const }
      : {}),
    // Unlike the anchor, fork PROVENANCE is public: the transcript marks where
    // an inherited prefix ends and links back to the session that wrote it.
    ...(entry.inheritedFrom ? { inheritedFrom: entry.inheritedFrom } : {}),
  };
  switch (entry.role) {
    case "user":
      return {
        ...envelope,
        type: "message",
        role: "user",
        origin: entry.origin,
        ...(entry.hidden ? { hidden: true } : {}),
        ...(entry.delivery ? { delivery: entry.delivery } : {}),
        ...(entry.peerPrompt ? { peerPrompt: entry.peerPrompt } : {}),
        ...(entry.skillCommand ? { skillCommand: entry.skillCommand } : {}),
        content: entry.content,
      };
    case "assistant":
      return {
        ...envelope,
        type: "message",
        role: "assistant",
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        content: entry.content,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        ...(entry.stopReason !== undefined
          ? { stopReason: entry.stopReason }
          : {}),
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
        ...(entry.startedAt !== undefined
          ? { startedAt: entry.startedAt }
          : {}),
        ...(entry.completedAt !== undefined
          ? { completedAt: entry.completedAt }
          : {}),
      };
    case "toolResult":
      return {
        ...envelope,
        type: "message",
        role: "toolResult",
        toolCallId: entry.toolCallId,
        ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
        content: entry.content,
        ...(entry.isError !== undefined ? { isError: entry.isError } : {}),
        ...(entry.resultDiff !== undefined
          ? { resultDiff: entry.resultDiff }
          : {}),
        ...(entry.cardPayload !== undefined
          ? { cardPayload: entry.cardPayload }
          : {}),
      };
  }
}

/** Project a whole raw log into the ordered client conversation view. */
export function projectLogForClient(
  entries: readonly SessionLogEntry[],
): SessionEntry[] {
  const bound = effectiveBindings(entries);
  const out: SessionEntry[] = [];
  for (const e of entries)
    if (isConversationEntry(e)) out.push(projectForClient(e, bound.get(e.id)));
  return out;
}

/**
 * Project a whole raw log into the ordered client TIMELINE: conversation entries
 * AND host-command cards, interleaved by `seq`. This is what the transport renders
 * (so reconnect re-shows `/commit`/`/compact`); stats keep using the conversation-
 * only {@link projectLogForClient}.
 */
export interface ClientTimelineProjectionOptions {
  /** Replace large hidden/collapsed block bodies with previews + lazy refs. */
  lazyBodies?: boolean;
  /**
   * Project only these entry ids (still in timeline order, still against the
   * WHOLE log, so a lazy decision that depends on another entry — a result's
   * rich-card policy lifting its call's input summary — comes out the same).
   */
  only?: ReadonlySet<string>;
  /**
   * Carry CONTENT only from this row index on; every earlier row is projected
   * with an empty body.
   *
   * A snapshot sends the timeline's tail, and the rows before it exist for two
   * things only — being counted, and being summed into the window's turn-stats
   * seed — neither of which reads a block. Building their bodies anyway is what
   * made opening a long session slow: previewing every tool result and thinking
   * block in a 2,900-row session measured 144ms, against 6ms for the tail the
   * reader actually gets. Row IDENTITY and row COUNT are unchanged, so every
   * index the wire speaks in still means the same thing.
   *
   * Nothing content-bearing may be derived from a row below this line. The two
   * consumers that walk backwards past the window — the renderability floor and
   * the window's turn-boundary snap — stay inside the fully projected tail by
   * construction (`CONTENT_TAIL_ROWS`).
   */
  contentFromRow?: number;
}

/** Whether this raw entry becomes a client timeline ROW. */
function isTimelineRow(entry: SessionLogEntry): boolean {
  return (
    isConversationEntry(entry) ||
    isHostCommandResultEntry(entry) ||
    entry.type === "provider.notice"
  );
}

/** How many rows a raw log projects to, without projecting any of them. */
export function countTimelineRows(entries: readonly SessionLogEntry[]): number {
  let rows = 0;
  for (const entry of entries) if (isTimelineRow(entry)) rows += 1;
  return rows;
}

/** An entry projected for COUNTING and SUMMING only — see `contentFromRow`. */
function projectWithoutContent(
  entry: ConversationRawEntry,
  binding?: EntryBinding,
): SessionEntry {
  return projectForClient(
    { ...entry, content: [] } as ConversationRawEntry,
    binding,
  );
}

export function projectLogTimelineForClient(
  entries: readonly SessionLogEntry[],
  opts: ClientTimelineProjectionOptions = {},
): ClientTimelineEntry[] {
  const out: ClientTimelineEntry[] = [];
  const bound = effectiveBindings(entries);
  const contentFrom = opts.contentFromRow ?? 0;
  const lazyIndex = opts.lazyBodies
    ? buildLazyProjectionIndex(entries)
    : undefined;
  let row = 0;
  for (const e of entries) {
    // Counted before the `only` filter: a row's index is its place in the WHOLE
    // timeline, which is what `contentFromRow` and every wire index mean.
    const index = isTimelineRow(e) ? row++ : -1;
    if (opts.only && !opts.only.has(e.id)) continue;
    const bodyless = index >= 0 && index < contentFrom;
    if (isConversationEntry(e))
      out.push(
        bodyless
          ? projectWithoutContent(e, bound.get(e.id))
          : lazyIndex
            ? projectForClientLazy(e, lazyIndex, bound.get(e.id))
            : projectForClient(e, bound.get(e.id)),
      );
    else if (isHostCommandResultEntry(e))
      out.push(projectHostCommandForClient(e));
    else if (e.type === "provider.notice")
      out.push(projectProviderNoticeForClient(e));
  }
  return out;
}

/**
 * The client projection of ONE appended entry, plus whatever its arrival
 * changes about entries the client already holds — the live counterpart of a
 * reconnect snapshot, projected by the same lazy policy so a turn watched live
 * leaves the browser with the rows a reload would send.
 *
 * Today one arrival touches a second row: a tool result whose card READS the
 * call's input (`resultKeepsFullToolInput` — the Task card, which lines the
 * operations up with what changed) lifts the input summary off its declaring
 * call. The declaring entry is re-sent only when the client's copy was
 * actually summarized (the input exceeded the inline bound); a small input was
 * whole from the start. Empty when `entryId` is not a client-visible entry.
 */
export function projectTimelineDeltaForClient(
  entries: readonly SessionLogEntry[],
  entryId: string,
  index?: TimelineDeltaIndex,
): ClientTimelineEntry[] {
  const indexed = index?.project(entries, entryId);
  if (indexed !== undefined) return indexed;

  // Scan fallback, including duplicate entry ids: the first match decides what
  // to touch, but all rows with those ids are projected in log order.
  const appended = entries.find((e) => e.id === entryId);
  if (!appended) return [];
  const ids = new Set([entryId]);
  if (isConversationEntry(appended) && appended.role === "toolResult") {
    const declarerId = rowEntryIdFor(entries, entryId);
    const declarer =
      declarerId === entryId
        ? undefined
        : entries.find((e) => e.id === declarerId);
    if (declarerCorrection(appended, declarer)) ids.add(declarerId);
  }
  return projectLogTimelineForClient(entries, { lazyBodies: true, only: ids });
}

function declarerCorrection(
  result: ToolResultRawEntry,
  declarer: SessionLogEntry | undefined,
): AssistantRawEntry | undefined {
  if (declarer?.type !== "message" || declarer.role !== "assistant")
    return undefined;
  // When one assistant declares the same id twice, correction uses its FIRST
  // matching block. Body projection below instead uses the last global call.
  const call = declarer.content.find(
    (block): block is Extract<AgentContentBlock, { type: "toolCall" }> =>
      block.type === "toolCall" && block.toolCallId === result.toolCallId,
  );
  // A running question already had the whole input, so it needs no correction.
  if (
    call &&
    toolInputExceedsInline(call.input) &&
    !shouldKeepFullToolInput(call.name, call.input) &&
    resultKeepsFullToolInput(
      result,
      {
        entryId: declarer.id,
        blockIndex: 0,
        name: call.name,
        input: call.input,
      },
      textOf(result.content),
    )
  )
    return declarer;
  return undefined;
}

interface ToolHistory {
  call?: ToolCallInfo;
  results: ToolResultRawEntry[];
  checkedResults: number;
  keepsFullInput: boolean;
}

/**
 * Per-log index for live deltas only. Catch up on read, never on adoption: a
 * SessionLog can load, append or inherit rows without touching this projection.
 * Raw records and blocks are immutable, so the index can retain references.
 */
export class TimelineDeltaIndex {
  private cursor = 0;
  private hasDuplicateIds = false;
  private readonly rows = new Map<string, SessionLogEntry>();
  private readonly bindings = new Map<string, EntryBinding>();
  private readonly tools = new Map<string, ToolHistory>();
  private readonly precedingDeclarers = new Map<string, string>();
  private readonly lazyIndex: LazyProjectionIndex = {
    toolCalls: { get: (id) => this.tools.get(id)?.call },
    fullToolCallIds: { has: (id) => this.keepsFullToolInput(id) },
  };

  /** Undefined requests the scan fallback. An empty delta is a valid result. */
  project(
    entries: readonly SessionLogEntry[],
    entryId: string,
  ): ClientTimelineEntry[] | undefined {
    if (this.hasDuplicateIds) return undefined;
    try {
      for (; this.cursor < entries.length; this.cursor++) {
        const entry = entries[this.cursor]!;
        if (this.rows.has(entry.id)) {
          this.hasDuplicateIds = true;
          this.clear();
          return undefined;
        }
        this.add(entry);
      }
    } catch {
      // A malformed persisted row may fail indexing. Do not retain a partial
      // index or replace the scan path's behavior (e.g. a missing id is empty).
      this.clear();
      return undefined;
    }

    const entry = this.rows.get(entryId);
    if (!entry) return [];
    if (isConversationEntry(entry)) {
      if (entry.role === "toolResult") {
        const declarerId = this.precedingDeclarers.get(entryId);
        const declarer =
          declarerId === undefined ? undefined : this.rows.get(declarerId);
        // Preceding declarer is in log order before the result, regardless of
        // which call the full lazy policy uses for the bodies in those rows.
        const correction = declarerCorrection(entry, declarer);
        if (correction)
          return [
            this.projectConversation(correction),
            this.projectConversation(entry),
          ];
      }
      return [this.projectConversation(entry)];
    }
    if (isHostCommandResultEntry(entry))
      return [projectHostCommandForClient(entry)];
    if (entry.type === "provider.notice")
      return [projectProviderNoticeForClient(entry)];
    return [];
  }

  private clear(): void {
    this.cursor = 0;
    this.rows.clear();
    this.bindings.clear();
    this.tools.clear();
    this.precedingDeclarers.clear();
  }

  private add(entry: SessionLogEntry): void {
    this.rows.set(entry.id, entry);
    if (entry.type === "message.providerBound")
      this.bindings.set(entry.boundEntryId, entry);
    if (!isConversationEntry(entry)) return;
    if (entry.role === "assistant") {
      entry.content.forEach((block, blockIndex) => {
        if (block.type !== "toolCall") return;
        const tool = this.toolHistory(block.toolCallId);
        tool.call = {
          entryId: entry.id,
          blockIndex,
          name: block.name,
          input: block.input,
        };
        // Every result is interpreted against the latest global call, even a
        // result that arrived before it. Recheck this id on its next read.
        tool.checkedResults = 0;
        tool.keepsFullInput = false;
      });
    } else if (entry.role === "toolResult") {
      const tool = this.toolHistory(entry.toolCallId);
      if (tool.call) this.precedingDeclarers.set(entry.id, tool.call.entryId);
      tool.results.push(entry);
    }
  }

  private toolHistory(id: string): ToolHistory {
    let tool = this.tools.get(id);
    if (!tool) {
      tool = { results: [], checkedResults: 0, keepsFullInput: false };
      this.tools.set(id, tool);
    }
    return tool;
  }

  private keepsFullToolInput(id: string): boolean {
    const tool = this.tools.get(id);
    if (!tool) return false;
    if (tool.results.length === 0)
      return shouldKeepFullToolInput(tool.call?.name, tool.call?.input);
    // Result policy is an OR over that id's results. With an unchanged call,
    // we only need the unchecked suffix, and can stop on the first match.
    while (!tool.keepsFullInput && tool.checkedResults < tool.results.length) {
      const result = tool.results[tool.checkedResults]!;
      tool.keepsFullInput = resultKeepsFullToolInput(
        result,
        tool.call,
        textOf(result.content),
      );
      tool.checkedResults++;
    }
    return tool.keepsFullInput;
  }

  private projectConversation(entry: ConversationRawEntry): SessionEntry {
    return projectForClientLazy(
      entry,
      this.lazyIndex,
      this.bindings.get(entry.id),
    );
  }
}

/**
 * The transcript ROW an entry renders in, as an entry id. Every entry is its
 * own row except a tool result, which folds into the assistant entry that
 * declared its call — the LAST such declaration before the result, which is the
 * ownership rule `entriesToDisplayMessages` applies. An anchor has to name the
 * row and not the entry, because a row is what the browser can scroll to.
 *
 * A result whose declaring call is not in this log (an impossible log, or one
 * cut by a fork) stays its own anchor: nothing else is closer to it.
 */
export function rowEntryIdFor(
  entries: readonly SessionLogEntry[],
  entryId: string,
): string {
  const declarer = new Map<string, string>();
  for (const e of entries) {
    if (!isConversationEntry(e)) continue;
    if (e.role === "assistant") {
      for (const block of e.content)
        if (block.type === "toolCall") declarer.set(block.toolCallId, e.id);
      continue;
    }
    if (e.id !== entryId) continue;
    if (e.role === "toolResult") return declarer.get(e.toolCallId) ?? entryId;
    return entryId;
  }
  return entryId;
}

interface LazyProjectionIndex {
  toolCalls: Pick<ReadonlyMap<string, ToolCallInfo>, "get">;
  fullToolCallIds: Pick<ReadonlySet<string>, "has">;
}

function buildLazyProjectionIndex(
  entries: readonly SessionLogEntry[],
): LazyProjectionIndex {
  const toolCalls = new Map<string, ToolCallInfo>();
  for (const e of entries) {
    if (!isConversationEntry(e) || e.role !== "assistant") continue;
    e.content.forEach((block, blockIndex) => {
      if (block.type === "toolCall")
        toolCalls.set(block.toolCallId, {
          entryId: e.id,
          blockIndex,
          name: block.name,
          input: block.input,
        });
    });
  }
  // A call's input stays whole only when the card its result renders reads
  // that input; a card that renders from the payload alone leaves a large
  // input summarized like any other (`resultKeepsFullToolInput`).
  const fullToolCallIds = new Set<string>();
  const completedToolCallIds = new Set<string>();
  for (const e of entries) {
    if (!isConversationEntry(e) || e.role !== "toolResult") continue;
    completedToolCallIds.add(e.toolCallId);
    const call = toolCalls.get(e.toolCallId);
    if (resultKeepsFullToolInput(e, call, textOf(e.content)))
      fullToolCallIds.add(e.toolCallId);
  }
  // A validated ask_questions call is rendered while it is running, so its
  // input remains available in a mid-turn snapshot. Once a result exists, the
  // result policy above decides whether the completed row earned that input.
  for (const [toolCallId, call] of toolCalls)
    if (
      !completedToolCallIds.has(toolCallId) &&
      shouldKeepFullToolInput(call.name, call.input)
    )
      fullToolCallIds.add(toolCallId);
  return { toolCalls, fullToolCallIds };
}

function projectForClientLazy(
  entry: ConversationRawEntry,
  index: LazyProjectionIndex,
  binding?: EntryBinding,
): SessionEntry {
  if (entry.role === "assistant")
    return projectForClient(
      {
        ...entry,
        content: lazyAssistantContent(
          entry as AssistantRawEntry,
          index.fullToolCallIds,
        ),
      },
      binding,
    );
  if (entry.role === "toolResult") {
    const { cardPayload: _cardPayload, ...rest } = entry;
    return {
      ...projectForClient(
        {
          ...rest,
          content: lazyToolResultContent(
            entry as ToolResultRawEntry,
            index.toolCalls.get(entry.toolCallId),
          ),
        },
        binding,
      ),
      ...compactToolCardPayload(entry as ToolResultRawEntry),
    };
  }
  return projectForClient(entry, binding);
}

function textOf(content: readonly AgentContentBlock[]): string {
  return content
    .filter(
      (c): c is Extract<AgentContentBlock, { type: "text" }> =>
        c.type === "text",
    )
    .map((c) => c.text)
    .join("\n");
}

/**
 * The native id each entry is EFFECTIVELY bound to.
 *
 * An anchor reaches an entry two ways: inline on the row (a harness that knows
 * the id as the turn completes) or as a later immutable `message.providerBound`
 * row (a harness that recovers ids from a post-turn scan — pi binds every entry
 * this way, and it is the ONLY way its entries are ever anchored). Any view that
 * cares about anchors must fold both, or a whole harness silently looks
 * unanchored and cannot be forked.
 *
 * The bookkeeping row wins: it is the later, post-persistence correction.
 */
function effectiveBindings(
  entries: readonly SessionLogEntry[],
): Map<string, EntryBinding> {
  const bound = new Map<string, EntryBinding>();
  for (const e of entries)
    if (e.type === "message.providerBound")
      bound.set(e.boundEntryId, {
        providerMessageId: e.providerMessageId,
        ...(e.providerTurnEndId
          ? { providerTurnEndId: e.providerTurnEndId }
          : {}),
      });
  return bound;
}

/** Project a whole raw log into the ordered server conversation view. */
export function projectLogForServer(
  entries: readonly SessionLogEntry[],
): ServerSessionEntry[] {
  const bound = effectiveBindings(entries);
  const out: ServerSessionEntry[] = [];
  for (const e of entries)
    if (isConversationEntry(e)) out.push(projectForServer(e, bound.get(e.id)));
  return out;
}
