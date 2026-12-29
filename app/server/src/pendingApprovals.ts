/**
 * Unified, harness-neutral approval subsystem (Task 108).
 *
 * ONE durable, store-driven flow behind every agent-proposed mutation
 * (GitHub/Forgejo PR writes, Jira/Tempo edits, commit dry-runs). It mirrors the
 * question flow's six
 * properties so approvals behave the same on pi AND claude-sdk:
 *
 *  - persistent: records live in SQLite (`db/approvalStore.ts`) and survive reload;
 *  - attention: a pending approval marks the session `awaitingInput` (sidebar icon);
 *  - interactive + decision-recorded: the card runs pending → executing → executed
 *    | failed | rejected, and the decision/result are stored on the card;
 *  - card delivery: injected into both harnesses' snapshots and re-emitted to a
 *    viewer on attach, so it survives reload/navigation;
 *  - agent-informed: resolving resumes the idle session with a hidden outcome
 *    prompt (the connection drives the runtime facade, like a question answer);
 *  - harness-neutral: Approve/Reject is a connection command against THIS store,
 *    not a pi-only accept method.
 *
 * Each mutation family registers an {@link ApprovalExecutor} (server-side action)
 * and creates cards via {@link createApproval}; execution happens ONLY on approve.
 *
 * "Approve for session" also records the card's operations as session GRANTS
 * (`@assistant/shared` `approvalGrants.ts`), stored beside the cards. A later
 * card whose operations are all granted is still created and shown, but it is
 * approved by the server instead of blocking the session, and its outcome
 * reaches the agent through the same handoff as a clicked decision. A spawned
 * session's cards are also covered by its spawn ancestors' INHERITABLE grants
 * ("Also sessions it starts"), looked up live on every check and never copied.
 */
import { randomUUID } from "node:crypto";
import { notifySessionBlocked } from "./webPush.ts";
import { placeCardRows } from "@assistant/shared/cardPlacement";
import {
  applyPatch,
  approvalGrantKeys,
  grantableAheadOfTime,
  requestableUpFront,
} from "@assistant/shared";
import {
  approvalMessageId,
  formatPaObjectLink,
} from "@assistant/shared/objectLinks";
import type {
  AgentDefinitionApprovalBody,
  ApprovalBody,
  ApprovalCard,
  ApprovalDecision,
  ApprovalGrant,
  ApprovalGrantInheritance,
  ApprovalKind,
  ApprovalResolutionEdits,
  DisplayMessage,
  InheritedApprovalGrant,
  Patch,
  ThinkingLevel,
} from "@assistant/shared";
import { AGENT_DEFAULT_EFFORT } from "./agents/agentLibrary.ts";
import { inDbTransaction } from "./db/index.ts";
import { touchSessionRows } from "./db/sessionListChanges.ts";
import { approvalStore, type StoredApproval } from "./db/approvalStore.ts";
import { sessionStore, type SpawnGrantEdge } from "./db/sessionStore.ts";

/** Hidden-prompt lead line handed to the agent when an approval resolves. */
const APPROVAL_OUTCOME_MARKER = "[approval decision]";

/** Durable record: the client-facing card plus server-only execution context. */
interface ApprovalRecord {
  card: ApprovalCard;
  /** Kind-specific execution context, never sent to the client (e.g. a cwd, config hints). */
  context: Record<string, unknown>;
}

/**
 * A card prepared for a route its executor does not declare (Task-1463 P6a,
 * P6B-F3): it fails with this before any executor code runs.
 */
export const ROUTE_UNSUPPORTED =
  "This change was prepared for a route this server version can't apply. Nothing was written; ask for it again.";

/** A mutation family's server-side executor. `execute` throws on failure. */
export interface ApprovalExecutor {
  /**
   * The routes it applies (a card's persisted `context.via`). A card with a
   * `via` not listed here fails `ROUTE_UNSUPPORTED` at the start of its
   * resolution, before `prepare` and `execute`; a card without one runs as
   * ever. Undeclared, every routed card fails closed.
   */
  readonly routes?: readonly string[];
  /**
   * Settle what will actually execute, returning the body to execute. Runs —
   * and is persisted — BEFORE the card leaves `pending`, so a refusal leaves a
   * card the user can fix and approve again. Only kinds whose card is editable
   * implement it.
   *
   * It runs on EVERY approval, with or without `edits`: a card can sit pending
   * while the world moves under it, so the untouched rows need revalidating
   * just as much as the edited ones.
   */
  prepare?(
    card: ApprovalCard,
    edits: ApprovalResolutionEdits | undefined,
  ): Promise<ApprovalBody>;
  /**
   * Perform the approved action. May mutate `card.body` items with per-item
   * results for display. Returns a short human outcome (+ optional result URL).
   * For a write not yet made after an await, `assertAuthorized` rechecks any
   * standing grant the decision relied on. A clicked approval needs no grant.
   * `authorized` is a private copy of the record as it was set executing,
   * taken before that card's broadcast; an executor that must run only that
   * record compares the store against it.
   */
  execute(
    card: ApprovalCard,
    context: Record<string, unknown>,
    assertAuthorized?: () => void,
    authorized?: {
      readonly card: ApprovalCard;
      readonly context: Record<string, unknown>;
    },
  ): Promise<{ resultSummary: string; resultUrl?: string }>;
  /**
   * Drop anything `prepare` held in memory for this resolution. Called once
   * the resolution ends, whether it executed, failed, or stopped before
   * `execute` ran.
   */
  release?(card: ApprovalCard): void;
}

const executors = new Map<ApprovalKind, ApprovalExecutor>();

/** Register the executor for an approval kind (called once at module load by each family). */
export function registerApprovalExecutor(
  kind: ApprovalKind,
  executor: ApprovalExecutor,
): void {
  executors.set(kind, executor);
}

/* ------------------------------- store access ------------------------------ */

/**
 * A stored record as the domain reads it: reconciled on every read, as the file
 * store did, so a card written with the legacy shape still reads repaired.
 */
const asRecord = (stored: StoredApproval): ApprovalRecord => ({
  card: reconcileLegacyAgentDefinitionCard(
    reconcileLegacyPartialApprovalCard(stored.card),
  ),
  context: stored.context,
});

/**
 * Agent definition cards written before definitions listed several models hold
 * one model string and one `resolvedModel`. Lift them into the list shape so a
 * session showing one still renders.
 */
export function reconcileLegacyAgentDefinitionCard(
  card: ApprovalCard,
): ApprovalCard {
  const body = card.body;
  if (body.kind !== "agentDefinition" || Array.isArray(body.model.after))
    return card;
  const { resolvedModel, model, effort, ...rest } = body as unknown as Omit<
    AgentDefinitionApprovalBody,
    "model" | "resolvedModels" | "effort"
  > & {
    model: { before?: string; after: string };
    resolvedModel?: string;
    effort: AgentDefinitionApprovalBody["effort"] & {
      effective?: ThinkingLevel;
    };
  };
  const { effective, ...written } = effort;
  return {
    ...card,
    body: {
      ...rest,
      model: {
        ...(model.before !== undefined ? { before: [model.before] } : {}),
        after: [model.after],
      },
      resolvedModels: [
        {
          model: resolvedModel ?? model.after,
          effort: effective ?? written.after ?? AGENT_DEFAULT_EFFORT,
        },
      ],
      effort: written,
    },
  };
}

/**
 * Older executors lost their mutated item body when a post-create link failed,
 * leaving a real Jira issue represented as a total failure. The generated error
 * still contains the created subject key (`KEY↔target`), so recover that one
 * deterministic legacy shape without guessing from arbitrary failures.
 */
export function reconcileLegacyPartialApprovalCard(
  card: ApprovalCard,
): ApprovalCard {
  if (
    card.status !== "failed" ||
    card.decision !== "approved" ||
    card.body.kind !== "jiraIssue" ||
    // A legacy record can lack them; there is nothing to recover then.
    !Array.isArray(card.body.items) ||
    typeof card.error !== "string"
  )
    return card;
  const creates = card.body.items.filter(
    (item) => item.operation === "create" && !item.resultIssueKey,
  );
  if (creates.length !== 1) return card;
  const match = card.error.match(
    /\b(?:add|remove) link \S+ ([A-Z][A-Z0-9]+-\d+)↔/,
  );
  if (!match?.[1]) return card;
  const key = match[1];
  const host = card.body.jiraHost?.match(/^https?:\/\//i)
    ? card.body.jiraHost
    : card.body.jiraHost
      ? `https://${card.body.jiraHost}`
      : undefined;
  const resultUrl = host
    ? `${host.replace(/\/$/, "")}/browse/${encodeURIComponent(key)}`
    : undefined;
  const warning = card.error.replace(
    /^All \d+ Jira change\(s\) failed:\s*/,
    "Issue created, but ",
  );
  const items = card.body.items.map((item) =>
    item === creates[0]
      ? applyPatch(item, {
          issueKey: key,
          resultIssueKey: key,
          ...(resultUrl ? { resultIssueUrl: resultUrl } : {}),
          warning,
          error: undefined,
        })
      : item,
  );
  return {
    ...applyPatch(card, {
      status: "executed",
      // Cleared, not omitted: a re-executed card must lose its old error.
      error: undefined,
      resultSummary: `Created ${key} with warnings`,
      ...(resultUrl ? { resultUrl } : {}),
    }),
    body: { ...card.body, items },
  };
}

function getRecord(approvalId: string): ApprovalRecord | undefined {
  const stored = approvalStore.get(approvalId);
  return stored ? asRecord(stored) : undefined;
}

/** Current authoritative card for reconnect/error reconciliation. */
export function approvalForId(approvalId: string): ApprovalCard | undefined {
  return getRecord(approvalId)?.card;
}

/* ----------------------------- attention seam ----------------------------- */

type ChangeListener = (sessionId: string) => void;
const listeners = new Set<ChangeListener>();

/** Subscribe to pending-approval changes for a session (harness attention refresh). */
export function subscribePendingApprovalChanges(
  listener: ChangeListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emitChange(sessionId: string): void {
  // Row touches belong to createApproval/patchCard's writing transactions.
  for (const listener of listeners) listener(sessionId);
}

/** True while the session has an approval awaiting the user's decision. */
export function hasPendingApproval(sessionId: string): boolean {
  return approvalStore.sessionAwaits(sessionId);
}

/** True while an auto-approved card still waits to execute on the idle edge. */
export function hasAutoApprovalPending(sessionId: string): boolean {
  return approvalStore.autoApprovalIds(sessionId).length > 0;
}

/**
 * Auto-approvals executing right now, by session. Once execution starts the
 * card leaves `pending`, so the store alone cannot answer this; boot recovery
 * runs them outside any delivery pass, so neither can the scheduler.
 */
const executingAutoApprovals = new Map<string, number>();

/** True while an auto-approved card of this session is executing. */
export function isAutoApprovalExecuting(sessionId: string): boolean {
  return (executingAutoApprovals.get(sessionId) ?? 0) > 0;
}

/**
 * Every session currently blocked on an approval, in ONE query over the pending
 * rows. The session-list projection needs this per row; asking
 * `hasPendingApproval` once per session would be a query per row of every
 * broadcast.
 */
export function pendingApprovalSessionIds(): Set<string> {
  return approvalStore.awaitingSessionIds();
}

/* ----------------------------- read projections --------------------------- */

/** All approval cards for a session, oldest first (re-emitted to a viewer on attach). */
export function approvalsForSession(sessionId: string): ApprovalCard[] {
  return approvalStore
    .forSession(sessionId)
    .map((stored) => asRecord(stored).card);
}

/** Project approval display blocks for a session, oldest first. */
function approvalBlocksForSession(sessionId: string): DisplayMessage[] {
  return approvalsForSession(sessionId).map((approval) => ({
    id: approvalMessageId(approval.id),
    role: "assistant" as const,
    blocks: [{ kind: "approval" as const, approval }],
    createdAt: new Date(approval.createdAt).toISOString(),
  }));
}

/** Interleave approvals into a legacy DisplayMessage snapshot at their issuing tool/time. */
export function withApprovalBlocks(
  messages: DisplayMessage[],
  sessionId: string,
): DisplayMessage[] {
  return placeCardRows(messages, approvalBlocksForSession(sessionId));
}

/* ----------------------------- creation ---------------------------------- */

export interface CreateApprovalInput {
  sessionId: string;
  kind: ApprovalKind;
  title: string;
  summary?: string;
  /** Calling tool id used to restore the card's transcript position. */
  sourceToolCallId?: string;
  body: ApprovalBody;
  /** Server-only execution context (cwd, etc.). */
  context?: Record<string, unknown>;
  /**
   * Whether this card replaces an earlier one: a still-pending card of the
   * same session that matches is marked `superseded`, so a re-proposal leaves
   * ONE decision instead of two.
   */
  supersedes?: (earlier: ApprovalCard) => boolean;
}

/**
 * The sentence a proposing tool's result ends with: the card's `pa://` link,
 * so the agent can point the user AT the card instead of describing where it
 * is. The link opens the card in the transcript, wherever it has scrolled to.
 */
export function approvalCardReference(card: ApprovalCard): string {
  const uri = formatPaObjectLink({ objectType: "approval", id: card.id });
  const label = card.title.replace(/[[\]\\]/g, "\\$&");
  return `When you ask the user to decide, link the card: [${label}](${uri}).`;
}

/**
 * A read that only enriches what a proposal SHOWS (the text an edit replaces):
 * any failure leaves it out, since the approved write reports for itself
 * whether its target exists. Cancellation is not a failure: it throws, so a
 * stopped tool call never goes on to create a card.
 */
export async function proposalSnapshot<T>(
  read: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  let value: T | undefined;
  try {
    value = await read();
  } catch {
    value = undefined;
  }
  signal?.throwIfAborted();
  return value;
}

/**
 * Persist a PENDING approval and return its card. Broadcasts the new card +
 * attention — unless the session's grants already cover every operation it
 * performs: that card blocks nobody and is approved on the session's next idle
 * edge ({@link runAutoApprovals}). Earlier pending cards the input
 * `supersedes` are retired in the same store write.
 *
 * A card with a decision in flight is never superseded: the decision has
 * already read it as pending and may be executing it.
 */
export function createApproval(input: CreateApprovalInput): ApprovalCard {
  const now = Date.now();
  const coverage = grantCoverage(input.sessionId, input.body);
  const autoApproved = coverage !== undefined;
  const card: ApprovalCard = {
    renderKind: "approval",
    id: `appr_${now}_${randomUUID().slice(0, 8)}`,
    sessionId: input.sessionId,
    kind: input.kind,
    status: "pending",
    title: input.title,
    ...(input.summary ? { summary: input.summary } : {}),
    createdAt: now,
    ...(input.sourceToolCallId
      ? { sourceToolCallId: input.sourceToolCallId }
      : {}),
    ...(autoApproved ? { autoApproved: true } : {}),
    ...(coverage?.length ? { inheritedGrants: coverage } : {}),
    body: input.body,
  };
  const superseded = inDbTransaction(() => {
    const retired: ApprovalCard[] = [];
    for (const rec of approvalStore
      .pendingForSession(input.sessionId)
      .map(asRecord)) {
      if (decisionLocks.has(rec.card.id) || !input.supersedes?.(rec.card))
        continue;
      const old = applyPatch(rec.card, {
        status: "superseded",
        resolvedAt: now,
        supersededBy: card.id,
        error: undefined,
      });
      approvalStore.update({ card: old, context: rec.context });
      retired.push(old);
    }
    approvalStore.insert({ card, context: input.context ?? {} });
    touchSessionRows([input.sessionId]);
    return retired;
  });
  for (const old of superseded) void broadcast(input.sessionId, old);
  void broadcast(input.sessionId, card);
  if (autoApproved) {
    if (superseded.length > 0) emitChange(input.sessionId);
    return card;
  }
  emitChange(input.sessionId);
  // The agent has stopped until this is answered, so it is one of the two
  // cases push exists for (`docs/messaging.md`). Raised HERE, at creation,
  // rather than on every `approvalUpdate`: a resolution or an execution step is
  // not a new block. Best-effort — a failed alert never fails the proposal.
  void notifySessionBlocked(input.sessionId, "approval", card.title).catch(
    () => {},
  );
  return card;
}

/* ----------------------------- resolution -------------------------------- */

/** Patch one card and return the stored record; a patch that changes nothing writes nothing. */
function patchCard(
  approvalId: string,
  patch: Patch<ApprovalCard>,
): ApprovalRecord | undefined {
  return inDbTransaction(() => {
    const stored = approvalStore.get(approvalId);
    if (!stored) return undefined;
    const rec = asRecord(stored);
    const card = applyPatch(rec.card, patch);
    // Against the row, not `rec`: a card reconciled on read is worth storing.
    if (JSON.stringify(card) === JSON.stringify(stored.card)) return rec;
    const updated = { card, context: rec.context };
    approvalStore.update(updated);
    touchSessionRows([card.sessionId]);
    return updated;
  });
}

/**
 * One in-flight decision per approval; concurrent decisions queue behind it.
 *
 * The card's own `pending` status is NOT a claim: a decision reads it, then
 * awaits `prepare` and the executor, and nothing holds the row across those
 * awaits. Without this, two browsers could both pass the pending check
 * and run the batch twice, and — worse — an approve awaiting a model lookup
 * could resume after a reject completed and execute what the user just refused.
 * Serializing means the loser re-reads a resolved card and is told so, while a
 * `prepare` that throws still leaves the card pending for a real second attempt.
 */
const decisionLocks = new Map<string, Promise<void>>();

async function withDecisionLock<T>(
  approvalId: string,
  run: () => Promise<T>,
): Promise<T> {
  const prior = decisionLocks.get(approvalId) ?? Promise.resolve();
  // Both arms: a failed predecessor must not cancel the queued decision.
  const next = prior.then(run, run);
  const tail = next.then(
    () => {},
    () => {},
  );
  decisionLocks.set(approvalId, tail);
  void tail.then(() => {
    if (decisionLocks.get(approvalId) === tail)
      decisionLocks.delete(approvalId);
  });
  return next;
}

/**
 * Resolve an approval by the user's decision. On approve, applies any per-row
 * `edits` and executes the action (pending → executing → executed | failed); on
 * reject, records the rejection. Returns the final card plus the hidden outcome
 * prompt the caller feeds the agent. Throws if the approval is missing, already
 * resolved, or carries an edit the executor refuses — the last leaving the card
 * PENDING so the user can correct it.
 *
 * Decisions for one approval are serialized end to end (see
 * {@link decisionLocks}); a second decision resolves against the card the first
 * one left behind.
 */
export async function resolveApproval(
  approvalId: string,
  decision: ApprovalDecision,
  edits?: ApprovalResolutionEdits,
  options: { forSession?: boolean; grantInheritable?: boolean } = {},
): Promise<{ card: ApprovalCard; outcomePrompt: string }> {
  return withDecisionLock(approvalId, () =>
    resolveApprovalExclusive(approvalId, decision, edits, options),
  );
}

/**
 * Reject those of `approvalIds` still waiting in `sessionId`, answered by one
 * outcome prompt so the agent takes one turn over them, not one each. A card
 * decided elsewhere, or being decided, keeps that decision. A card that could
 * not be rejected is reported as `error` and never costs the others theirs.
 */
export async function rejectApprovals(
  sessionId: string,
  approvalIds: readonly string[],
): Promise<{ outcomePrompt?: string; error?: unknown }> {
  const waiting = (id: string): boolean => {
    const card = approvalForId(id);
    return card?.sessionId === sessionId && card.status === "pending";
  };
  const rejected: ApprovalCard[] = [];
  let error: unknown;
  for (const id of new Set(approvalIds)) {
    if (!waiting(id) || decisionLocks.has(id)) continue;
    try {
      const { card } = await withDecisionLock(id, () =>
        resolveApprovalExclusive(id, "rejected", undefined, {}),
      );
      rejected.push(card);
    } catch (err) {
      if (waiting(id)) error ??= err;
    }
  }
  const [first, ...more] = rejected;
  return {
    ...(first
      ? {
          outcomePrompt: more.length
            ? rejectionsPromptFor(rejected)
            : outcomePromptFor(first),
        }
      : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function rejectionsPromptFor(cards: readonly ApprovalCard[]): string {
  return [
    APPROVAL_OUTCOME_MARKER,
    `The user REJECTED ${cards.length} of your proposed actions:`,
    ...cards.map(
      ({ title, summary }) => `- "${title}"${summary ? ` (${summary})` : ""}`,
    ),
    "Do not perform them. Continue without them unless the user explicitly asks again.",
  ].join("\n");
}

async function resolveApprovalExclusive(
  approvalId: string,
  decision: ApprovalDecision,
  edits: ApprovalResolutionEdits | undefined,
  /**
   * `grantInheritable`: the `forSession` grants also cover the sessions it
   * starts. `underGrant`: approved by a session grant, which must still stand.
   * `onSettled`: called synchronously right after the terminal state is
   * written, before anything is awaited — see {@link autoApprove}.
   */
  options: {
    forSession?: boolean;
    grantInheritable?: boolean;
    underGrant?: boolean;
    onSettled?: (card: ApprovalCard, outcomePrompt: string) => void;
  },
): Promise<{ card: ApprovalCard; outcomePrompt: string }> {
  const rec = getRecord(approvalId);
  if (!rec) throw new Error("Approval not found or already resolved.");
  if (rec.card.status !== "pending")
    throw new Error(`This approval is already ${rec.card.status}.`);
  const sessionId = rec.card.sessionId;

  if (decision === "rejected") {
    const updated = patchCard(approvalId, {
      status: "rejected",
      decision: "rejected",
      resolvedAt: Date.now(),
      error: undefined,
    });
    emitChange(sessionId);
    if (updated) await broadcast(sessionId, updated.card);
    return {
      card: (updated ?? rec).card,
      outcomePrompt: outcomePromptFor((updated ?? rec).card),
    };
  }

  // A route this server cannot apply fails closed before any executor code:
  // no `prepare`, no `execute`, no `release`. A grant is still checked first,
  // so a revoked one leaves the card pending as ever.
  const via = rec.context.via;
  if (
    via !== undefined &&
    !executors.get(rec.card.kind)?.routes?.includes(via as string)
  ) {
    if (options.underGrant) requireGrant(rec.card);
    const failed = patchCard(approvalId, {
      status: "failed",
      decision: "approved",
      resolvedAt: Date.now(),
      error: ROUTE_UNSUPPORTED,
    });
    emitChange(sessionId);
    const card = (failed ?? rec).card;
    const outcomePrompt = outcomePromptFor(card);
    settled(options, card, outcomePrompt);
    if (failed) await broadcast(sessionId, failed.card);
    return { card, outcomePrompt };
  }

  // What will execute is settled — and persisted — while the card is still
  // pending: a refusal here must leave a card the user can adjust and approve
  // again, not a half-executed one. Called even with no edits, since a pending
  // card's world can change under it.
  // Whatever `prepare` holds for this resolution is dropped however it ends,
  // including a store write or broadcast that fails before `execute` runs.
  try {
    if (options.underGrant) requireGrant(rec.card);
    const preparer = executors.get(rec.card.kind)?.prepare;
    if (preparer) {
      const matching = edits?.kind === rec.card.body.kind ? edits : undefined;
      patchCard(approvalId, { body: await preparer(rec.card, matching) });
    }
    // Again after `prepare`: it can await a network or model lookup, and a
    // revoke that landed meanwhile must still stop what has not started.
    // Its holders are what the audit records: an ancestor's revoke meanwhile
    // can leave the card covered by a farther one.
    const inherited = options.underGrant
      ? requireGrant(getRecord(approvalId)!.card)
      : [];

    // Granted once the decision is settled, before execution: the grant is
    // permission for the operation, not a verdict on how this run turns out.
    const forSession =
      options.forSession === true &&
      approvalGrantKeys(getRecord(approvalId)!.card.body).length > 0;
    if (forSession)
      grantOperations(
        getRecord(approvalId)!.card,
        options.grantInheritable === true,
      );
    const executing = patchCard(approvalId, {
      status: "executing",
      decision: "approved",
      error: undefined,
      inheritedGrants: inherited.length > 0 ? inherited : undefined,
      ...(forSession ? { grantedForSession: true } : {}),
    });
    emitChange(sessionId); // no longer pending → clears the attention indicator
    // The record exactly as it was authorized, kept before the awaited
    // broadcast: an executor that binds its run to that record compares
    // against this copy, never a record re-read afterwards.
    const authorized = executing && structuredClone(executing);
    if (executing) await broadcast(sessionId, executing.card);

    const executor = executors.get(rec.card.kind);
    // Executors annotate the live body with per-item results. Keep this exact
    // object through both success and failure so a thrown partial execution does
    // not lose created ids, link outcomes, or item diagnostics by re-reading the
    // older persisted body.
    const live = getRecord(approvalId)!;
    try {
      if (!executor)
        throw new Error(
          `No executor registered for approval kind "${rec.card.kind}".`,
        );
      const outcome = await executor.execute(
        live.card,
        live.context,
        () => {
          if (options.underGrant) requireGrant(live.card);
        },
        authorized,
      );
      const done = patchCard(approvalId, {
        status: "executed",
        resolvedAt: Date.now(),
        resultSummary: outcome.resultSummary,
        ...(outcome.resultUrl ? { resultUrl: outcome.resultUrl } : {}),
        body: live.card.body,
      });
      const card = (done ?? live).card;
      const outcomePrompt = outcomePromptFor(card);
      settled(options, card, outcomePrompt);
      if (done) await broadcast(sessionId, done.card);
      return { card, outcomePrompt };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed = patchCard(approvalId, {
        status: "failed",
        resolvedAt: Date.now(),
        error: message,
        body: live.card.body,
      });
      const card = (failed ?? rec).card;
      const outcomePrompt = outcomePromptFor(card);
      settled(options, card, outcomePrompt);
      if (failed) await broadcast(sessionId, failed.card);
      return { card, outcomePrompt };
    }
  } finally {
    executors.get(rec.card.kind)?.release?.(rec.card);
  }
}

/** Run `onSettled`; it reports its own failure and never fails the decision. */
function settled(
  options: {
    onSettled?: (card: ApprovalCard, outcomePrompt: string) => void;
  },
  card: ApprovalCard,
  outcomePrompt: string,
): void {
  try {
    options.onSettled?.(card, outcomePrompt);
  } catch (err) {
    console.warn(
      `[approvals] could not queue the outcome of ${card.id}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** The hidden prompt that tells the agent what the user decided and what happened. */
function outcomePromptFor(card: ApprovalCard): string {
  const lines = [APPROVAL_OUTCOME_MARKER];
  if (card.decision === "rejected") {
    lines.push(
      `The user REJECTED your proposed action: "${card.title}". Do not perform it. Continue without it unless the user explicitly asks again.`,
    );
  } else if (card.status === "executed") {
    lines.push(
      card.autoApproved
        ? `Your proposed action "${card.title}" was APPROVED automatically — the user approved this operation for the rest of the session — and it executed successfully.`
        : `The user APPROVED your proposed action: "${card.title}", and it executed successfully.`,
    );
    if (card.resultSummary) lines.push(`Result: ${card.resultSummary}`);
    if (card.resultUrl) lines.push(`URL: ${card.resultUrl}`);
  } else {
    lines.push(
      card.autoApproved
        ? `Your proposed action "${card.title}" was APPROVED automatically under a session grant, but it FAILED to execute.`
        : `The user APPROVED your proposed action: "${card.title}", but it FAILED to execute.`,
    );
    if (card.error) lines.push(`Error: ${card.error}`);
  }
  return lines.join("\n");
}

/* ----------------------------- session grants ---------------------------- */

/** One operation an ancestor's grant covered on a card, and who holds it. */
type InheritedCoverage = NonNullable<ApprovalCard["inheritedGrants"]>;

/**
 * The reads a grant lookup makes. Coverage checks always read live; only one
 * grant-list fan-out shares a memo ({@link memoGrantReads}), so no authority is
 * ever cached from one check to the next.
 */
interface GrantReads {
  grantsOf(sessionId: string): ApprovalGrant[];
  edgeOf(childSessionId: string): SpawnGrantEdge | undefined;
}

const liveGrantReads: GrantReads = {
  grantsOf: (sessionId) => approvalStore.grantsForSession(sessionId),
  edgeOf: (childSessionId) => sessionStore.spawnGrantEdge(childSessionId),
};

/**
 * One read per session and per edge for the life of the returned object, so a
 * fan-out over a spawn tree reads each shared ancestor once, not once per
 * descendant.
 */
function memoGrantReads(): GrantReads {
  const grants = new Map<string, ApprovalGrant[]>();
  const edges = new Map<string, SpawnGrantEdge | undefined>();
  return {
    grantsOf(sessionId) {
      let list = grants.get(sessionId);
      if (!list)
        grants.set(sessionId, (list = liveGrantReads.grantsOf(sessionId)));
      return list;
    },
    edgeOf(childSessionId) {
      if (!edges.has(childSessionId))
        edges.set(childSessionId, liveGrantReads.edgeOf(childSessionId));
      return edges.get(childSessionId);
    },
  };
}

/**
 * The grants that reach `sessionId` from its spawn ancestors, each key once
 * with its NEAREST holder. Only an ancestor's inheritable grant counts, and a
 * session-only grant of a key does not hide a farther ancestor's inheritable
 * one. Coverage and the inspector share this one rule.
 */
function inheritedGrants(
  sessionId: string,
  reads: GrantReads,
): InheritedApprovalGrant[] {
  const inherited: InheritedApprovalGrant[] = [];
  const seen = new Set<string>();
  for (const id of sessionStore.spawnGrantAncestors(sessionId, reads.edgeOf))
    for (const grant of reads.grantsOf(id))
      if (grant.inheritable && !seen.has(grant.key)) {
        seen.add(grant.key);
        inherited.push({ ...grant, heldBy: id });
      }
  return inherited;
}

/**
 * Every key that covers the session's cards, mapped to its NEAREST holder: the
 * session's own grants whatever their scope, then the inheritable ones up the
 * spawn chain. Always read live.
 */
function grantHolders(sessionId: string): Map<string, string> {
  const holders = new Map<string, string>();
  for (const grant of liveGrantReads.grantsOf(sessionId))
    holders.set(grant.key, sessionId);
  for (const grant of inheritedGrants(sessionId, liveGrantReads))
    if (!holders.has(grant.key)) holders.set(grant.key, grant.heldBy);
  return holders;
}

/**
 * When `body` performs at least one operation and every one is held by the
 * session or an ancestor: the operations an ancestor's grant covered. Otherwise
 * undefined. Creation and every re-check share this one live lookup.
 */
function grantCoverage(
  sessionId: string,
  body: ApprovalBody,
): InheritedCoverage | undefined {
  const keys = approvalGrantKeys(body);
  if (keys.length === 0) return undefined;
  const holders = grantHolders(sessionId);
  const inherited: InheritedCoverage = [];
  for (const key of keys) {
    const holder = holders.get(key);
    if (holder === undefined) return undefined;
    if (holder !== sessionId) inherited.push({ key, fromSessionId: holder });
  }
  return inherited;
}

/** The session's own grants, oldest first. */
export function approvalGrantsForSession(sessionId: string): ApprovalGrant[] {
  return approvalStore.grantsForSession(sessionId);
}

/** The session's grant lists as the inspector shows them. */
export interface ApprovalGrantsPayload {
  /** Its OWN grants, the only ones it can revoke. */
  grants: ApprovalGrant[];
  /**
   * Each key an ancestor passes down (its inheritable grants), with the
   * nearest such holder, own keys included.
   */
  inherited: InheritedApprovalGrant[];
  /** Present when the session was spawned. */
  inheritance?: ApprovalGrantInheritance;
}

/** What the inspector shows for a session's grants, read live. */
export function approvalGrantsPayload(
  sessionId: string,
): ApprovalGrantsPayload {
  return grantsPayload(sessionId, liveGrantReads);
}

function grantsPayload(
  sessionId: string,
  reads: GrantReads,
): ApprovalGrantsPayload {
  const edge = reads.edgeOf(sessionId);
  return {
    grants: reads.grantsOf(sessionId),
    inherited: inheritedGrants(sessionId, reads),
    ...(edge
      ? {
          inheritance: {
            parentSessionId: edge.parentSessionId,
            inherits: edge.inherits,
          },
        }
      : {}),
  };
}

/** One key to grant, with the user's chosen scope. */
interface GrantWrite {
  key: string;
  inheritable: boolean;
}

/**
 * Grant each key for the rest of the session with the user's chosen scope, in
 * one transaction, then re-send the lists. Callers decide which keys a
 * decision authorizes; this writes them as given, card-only ones included. A
 * key the session already holds keeps its original grant and is only WIDENED
 * when `inheritable`: a grant is never narrowed here, only by
 * {@link setApprovalGrantScope}.
 */
function writeGrants(
  sessionId: string,
  writes: readonly GrantWrite[],
  sourceApprovalId: string,
): void {
  const now = Date.now();
  inDbTransaction(() => {
    for (const { key, inheritable } of writes) {
      const added = approvalStore.insertGrant(sessionId, {
        key,
        grantedAt: now,
        sourceApprovalId,
        inheritable,
      });
      if (!added && inheritable)
        approvalStore.setGrantInheritable(sessionId, key, true);
    }
  });
  void broadcastGrants(sessionId);
}

/** Grant every operation `card` performs for the rest of its session. */
function grantOperations(card: ApprovalCard, inheritable: boolean): void {
  writeGrants(
    card.sessionId,
    approvalGrantKeys(card.body).map((key) => ({ key, inheritable })),
    card.id,
  );
}

/**
 * Grant what the user ticked on an up-front grant request card, each key with
 * its chosen scope, and return how the session holds each afterwards. Only the
 * card's own executor calls it, after the user's click: it refuses any card
 * that is not an executing request, and any key the card does not list.
 */
export function grantRequestedOperations(
  card: ApprovalCard,
  writes: readonly GrantWrite[],
): GrantWrite[] {
  const live = getRecord(card.id)?.card;
  if (
    live?.body.kind !== "approvalGrantsRequest" ||
    live.status !== "executing" ||
    live.decision !== "approved" ||
    live.autoApproved
  )
    throw new Error("Only an approved grant request card grants these keys.");
  const listed = new Set(live.body.items.map((item) => item.key));
  for (const { key } of writes)
    if (!listed.has(key) || !requestableUpFront(key))
      throw new Error(`The request card does not list ${key}.`);
  if (writes.length > 0) writeGrants(card.sessionId, writes, card.id);
  const held = new Map(
    approvalStore
      .grantsForSession(card.sessionId)
      .map((grant) => [grant.key, grant.inheritable]),
  );
  return writes.map(({ key }) => ({
    key,
    inheritable: held.get(key) === true,
  }));
}

/**
 * The strongest scope `key` reaches `sessionId` with, read live: "inheritable"
 * when its own grant is, or when an ancestor passes the key down (an inherited
 * grant reaches the sessions it starts too); "session" when only its own
 * session-only grant holds it; undefined when nothing does. Unlike the
 * nearest-holder lookup, an own session-only grant never hides an ancestor's
 * inheritable one.
 */
export function effectiveGrantScope(
  sessionId: string,
  key: string,
): "inheritable" | "session" | undefined {
  const own = liveGrantReads
    .grantsOf(sessionId)
    .find((grant) => grant.key === key);
  if (own?.inheritable) return "inheritable";
  if (
    inheritedGrants(sessionId, liveGrantReads).some(
      (grant) => grant.key === key,
    )
  )
    return "inheritable";
  return own ? "session" : undefined;
}

/**
 * Grant one operation from the inspector, before any card asked. Only a key
 * `grantableAheadOfTime` allows is accepted — never a card-only operation,
 * a tag, or settings input. Absent `inheritable` means this session only. It
 * covers cards proposed from now on.
 */
export function grantApprovalForSession(
  sessionId: string,
  key: string,
  inheritable = false,
): void {
  if (!grantableAheadOfTime(key)) return;
  writeGrants(sessionId, [{ key, inheritable }], "");
}

/**
 * Change the scope of the session's own grants named in `keys`; keys it does
 * not hold are ignored. Narrowing works like a revoke for the sessions below
 * it: an auto-approved card there that has not started is handed back to the
 * user by {@link autoApprove}'s re-check.
 */
export function setApprovalGrantScope(
  sessionId: string,
  keys: readonly string[],
  inheritable: boolean,
): void {
  const changed = inDbTransaction(
    () =>
      keys.filter((key) =>
        approvalStore.setGrantInheritable(sessionId, key, inheritable),
      ).length,
  );
  if (changed > 0) void broadcastGrants(sessionId);
}

/**
 * Withdraw one grant. A card already approved under it keeps running; one still
 * waiting to start is handed back to the user by {@link autoApprove}.
 */
export function revokeApprovalGrant(sessionId: string, key: string): void {
  approvalStore.deleteGrant(sessionId, key);
  void broadcastGrants(sessionId);
}

/** The session grant an auto-approval relied on is gone. */
class GrantWithdrawnError extends Error {}

/** The card's coverage now, or a {@link GrantWithdrawnError}. */
function requireGrant(card: ApprovalCard): InheritedCoverage {
  const coverage = grantCoverage(card.sessionId, card.body);
  if (!coverage)
    throw new GrantWithdrawnError("The session grant was revoked.");
  return coverage;
}

/**
 * Approve a card the session's grants cover and durably queue its outcome for
 * the agent — without delivering it (see {@link runAutoApprovals}). Returns
 * whether an outcome was queued. The grant is re-checked under the decision
 * lock, before and after `prepare`, so a revoke that landed first wins; that,
 * or a `prepare` refusal, turns the card into an ordinary pending approval for
 * the user.
 */
async function autoApprove(approvalId: string): Promise<boolean> {
  const sessionId = getRecord(approvalId)?.card.sessionId;
  if (sessionId === undefined) return autoApproveCard(approvalId);
  executingAutoApprovals.set(
    sessionId,
    (executingAutoApprovals.get(sessionId) ?? 0) + 1,
  );
  try {
    return await autoApproveCard(approvalId);
  } finally {
    const left = (executingAutoApprovals.get(sessionId) ?? 1) - 1;
    if (left > 0) executingAutoApprovals.set(sessionId, left);
    else executingAutoApprovals.delete(sessionId);
  }
}

async function autoApproveCard(approvalId: string): Promise<boolean> {
  // Loaded BEFORE the decision, so queuing the outcome needs no await after
  // the terminal state is written. The module is imported lazily for the
  // same reason `hub.ts` is: it pulls in the runtime, which reads this store.
  const { enqueueAgentHandoff } = await import("./agentHandoffs.ts");
  let queued = false;
  try {
    await withDecisionLock(approvalId, async () => {
      const rec = getRecord(approvalId);
      if (!rec || rec.card.status !== "pending" || !rec.card.autoApproved)
        return;
      await resolveApprovalExclusive(approvalId, "approved", undefined, {
        underGrant: true,
        // The card is terminal from here on, so boot recovery would never
        // find it again: its outcome is queued in the same synchronous step
        // that recorded it, with no await in between.
        onSettled: (card, outcomePrompt) => {
          try {
            enqueueAgentHandoff({
              sessionId: card.sessionId,
              text: outcomePrompt,
              origin: { kind: "system", source: "approval-decision" },
            });
            queued = true;
          } catch (err) {
            // No browser asked for this decision, so the card is the only
            // place the failure can surface. The action's own outcome stands:
            // an executed card stays executed.
            const reason = err instanceof Error ? err.message : String(err);
            const note = `The agent could not be told the outcome: ${reason}`;
            patchCard(card.id, {
              error: card.error ? `${card.error} — ${note}` : note,
            });
          }
        },
      });
    });
    // Re-sent after the lock: an undeliverable outcome was noted on the card
    // after its terminal state had already been broadcast.
    const current = getRecord(approvalId)?.card;
    if (current && !queued && current.status !== "pending")
      await broadcast(current.sessionId, current);
  } catch (err) {
    const rec = getRecord(approvalId);
    if (rec?.card.status === "pending")
      handBackToUser(
        rec.card,
        err instanceof GrantWithdrawnError
          ? undefined
          : err instanceof Error
            ? err.message
            : String(err),
      );
    return false;
  }
  return queued;
}

/** An auto-approval that cannot run becomes the pending card it would have been. */
function handBackToUser(card: ApprovalCard, error?: string): void {
  const updated = patchCard(card.id, {
    autoApproved: undefined,
    inheritedGrants: undefined,
    ...(error ? { error } : {}),
  });
  emitChange(card.sessionId);
  if (updated) void broadcast(card.sessionId, updated.card);
  void notifySessionBlocked(card.sessionId, "approval", card.title).catch(
    () => {},
  );
}

/**
 * Run a session's auto-approved cards, oldest first, then start delivering
 * their outcomes, which each card queued in the same order. Called on the
 * session's idle edge, never from the proposing tool: the card is created
 * mid-turn, and an executor can need what that turn still holds (a merge
 * reserves the very worktree the turn is running in). A clicked approval
 * always comes after the turn ends too, so this is the same moment, just
 * without the wait.
 *
 * Delivery starts only once EVERY card has executed: delivering an outcome
 * starts the agent's next turn, and a later card in the batch would then run
 * beside it — a merge would find its worktree busy.
 */
export async function runAutoApprovals(
  sessionId: string,
  deliverOutcomes = true,
): Promise<void> {
  let queued = false;
  for (const id of approvalStore.autoApprovalIds(sessionId))
    if (await autoApprove(id)) queued = true;
  if (queued && deliverOutcomes) await drainOutcomes(sessionId);
}

/**
 * Resume auto-approvals a restart left in `pending`, one batch per session:
 * nothing is running at boot. One that was already executing is not retried —
 * its action may have happened.
 */
export function recoverAutoApprovalsOnBoot(
  offer: (sessionId: string) => void = (sessionId) => {
    void runAutoApprovals(sessionId).catch((err: unknown) =>
      console.warn(
        `[approvals] auto-approval recovery for ${sessionId} failed:`,
        err instanceof Error ? err.message : String(err),
      ),
    );
  },
): void {
  for (const sessionId of approvalStore.autoApprovalSessionIds())
    offer(sessionId);
}

type OutcomeDrain = (sessionId: string) => Promise<void>;
let drainOutcomesImpl: OutcomeDrain | null = null;

/** Test seam: replace the handoff drain that ends an auto-approval batch. */
export function setAutoApprovalDrainForTests(fn: OutcomeDrain | null): void {
  drainOutcomesImpl = fn;
}

async function drainOutcomes(sessionId: string): Promise<void> {
  if (drainOutcomesImpl) return drainOutcomesImpl(sessionId);
  const { drainAgentHandoffs } = await import("./agentHandoffs.ts");
  await drainAgentHandoffs(sessionId);
}

/* ----------------------------- broadcast --------------------------------- */

type BroadcastFn = (sessionId: string, approval: ApprovalCard) => void;
let broadcastImpl: BroadcastFn | null = null;
type GrantsBroadcastFn = (
  sessionId: string,
  grants: ApprovalGrant[],
  payload: ApprovalGrantsPayload,
) => void;
let broadcastGrantsImpl: GrantsBroadcastFn | null = null;

/** Test seam: replace the hub broadcast. */
export function setApprovalBroadcastForTests(
  fn: BroadcastFn | null,
  grantsFn: GrantsBroadcastFn | null = null,
): void {
  broadcastImpl = fn;
  broadcastGrantsImpl = grantsFn;
}

/**
 * Re-send the grant lists of `sessionId` and of every session spawned below
 * it, whose inherited lists may have changed with it. The lists are built
 * before anything is awaited, sharing one memo so each session's grants and
 * each edge are read once.
 */
async function broadcastGrants(sessionId: string): Promise<void> {
  const reads = memoGrantReads();
  const payloads = [
    sessionId,
    ...sessionStore.spawnedDescendantIds(sessionId),
  ].map((id) => [id, grantsPayload(id, reads)] as const);
  if (broadcastImpl) {
    for (const [id, payload] of payloads)
      broadcastGrantsImpl?.(id, payload.grants, payload);
    return;
  }
  try {
    const { hub } = await import("./hub.ts");
    for (const [id, payload] of payloads)
      hub.broadcastApprovalGrants(id, payload);
  } catch {
    // best-effort; the list is re-sent whenever the session is viewed.
  }
}

async function broadcast(
  sessionId: string,
  approval: ApprovalCard,
): Promise<void> {
  if (broadcastImpl) {
    broadcastImpl(sessionId, approval);
    return;
  }
  try {
    const { hub } = await import("./hub.ts");
    hub.broadcastApprovalUpdate(sessionId, approval);
  } catch {
    // best-effort; the card still resolves from the store on the next snapshot.
  }
}
