/**
 * Transactional peer-prompt persistence (Task 87).
 *
 * The single SQL-facing façade for cross-session peer prompts, their
 * server-owned conversations, and causal chains. It replaces the uncoordinated
 * `agent-relays.json` file: every state change is a SQLite transaction with a
 * compare-and-set guard, so concurrent enqueues and status updates cannot lose
 * rows or overwrite newer state. Legal transitions live HERE, not in tool code.
 *
 * Downstream tasks build on these seams: Task 90 (public API/provenance/auto-
 * correlation), Task 88 (dispatch/queue/drain), Task 105 (loop guard), Task 89
 * (projections/retention). Full routing/audit data stays server-side.
 */
import { randomUUID } from "node:crypto";
import { getDb, inDbTransaction } from "./index.ts";
import { nextId } from "./sequences.ts";
import { sessionStore } from "./sessionStore.ts";
import { touchSessionRows } from "./sessionListChanges.ts";
import {
  CLOSED_PEER_PROMPT_STATUSES,
  noteDeadline,
} from "./peerDeadlineClock.ts";
import type { PeerPromptHopRefusal } from "@assistant/shared";

export type PeerPromptStatus =
  /**
   * A directly spawned child's opening prompt waiting for a slot under its
   * coordinator's concurrency cap (`heldDirectPeers.ts`). Never drained, and no
   * turn: it leaves only by promotion to `queued`, refusal to `failed`, or
   * cancellation.
   */
  | "held"
  | "queued"
  | "dispatching"
  | "admitted"
  | "acknowledged"
  | "completed"
  | "awaiting_response"
  | "replied"
  | "settled"
  | "withdrawn"
  | "retryable_failed"
  | "interrupted"
  | "cancelled"
  | "failed"
  | "expired";

/**
 * WHY a delivered turn never finished, which decides whether anyone should hear
 * about it.
 *
 * `restart` — the OS process died under a turn that was otherwise healthy. The
 * recipient's context survived, so the work is usually resumable and a sender
 * waiting on a reply can re-ask or poke the recipient.
 *
 * `failure` — the provider or harness refused (usage limit, content refusal,
 * 529, a non-zero exit). Re-asking the same session often reproduces the
 * refusal, but a sender left waiting is worse: it is the one agent that can
 * route around it (a fresh session, another model, the user). Both kinds wake
 * a sender that asked for a reply; the notice says which one happened and
 * carries `failureReason`.
 *
 * `stopped` — someone ASKED for the abort: the user's Stop or a coordinator's
 * stand-down. Nothing failed and nobody is woken: the one who stopped it knows.
 * A row that wanted a reply still owes one — it stays `awaiting_response`
 * with this kind, since a stopped turn is not an answered request — and every
 * other stopped row is `interrupted`.
 */
type PeerPromptInterruptionKind = "restart" | "failure" | "stopped";

/** Terminal states that hold no further obligation and may eventually be pruned. */
const TERMINAL_STATUSES: PeerPromptStatus[] = [
  "completed",
  "replied",
  "settled",
  "withdrawn",
  "failed",
  "interrupted",
  "cancelled",
  "expired",
];

/**
 * A delivered request not yet closed: what an answer marks `replied`, a settle
 * `settled` and a withdraw `withdrawn`. Its turn may still be running.
 */
const OPEN_REQUEST_STATUSES: PeerPromptStatus[] = [
  "admitted",
  "acknowledged",
  "completed",
  "awaiting_response",
];

/** One recorded status transition, for the audit trail. */
interface PeerPromptTransition {
  to: PeerPromptStatus;
  at: number;
}

export interface PeerPromptRecord {
  id: string;
  conversationId: string;
  chainId: string;
  hop: number;
  queueSeq: number;
  senderSessionId: string;
  recipientSessionId: string;
  taskId?: string;
  prompt: string;
  responseRequested: boolean;
  status: PeerPromptStatus;
  attempts: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  failureReason?: string;
  /**
   * Why the delivered turn never finished: on every `interrupted` row, and on
   * an `awaiting_response` (or later `replied`/`expired`) row whose turn was
   * `stopped`. Absent on every other row. The peer projections
   * (`peerPrompt.ts`) show it only while it still matters.
   */
  interruptionKind?: PeerPromptInterruptionKind;
  /** When the sender was told this turn never finished; absent while it still owes one. */
  senderNotifiedAt?: number;
  senderLabel?: string;
  taskLabel?: string;
  replyToMessageId?: string;
  repliedByMessageId?: string;
  /** Why the recipient closed this request without answering it (`settled`). */
  settleReason?: string;
  /** Why its sender, or the user, withdrew this request (`withdrawn`). */
  withdrawReason?: string;
  /** Idle-edge reminder turns this request was listed in (`peerPrompt.ts`). */
  reminderCount: number;
  nextAttemptAt?: number;
  /** The id of this delivery batch's head row (set on every member, including the head itself) once admitted. */
  batchHeadId?: string;
  /**
   * When the row passed its claim gate ({@link reserveAdmission}): from then
   * on its turn may have reached the recipient's provider, whatever the app's
   * log says, so it is never sent again on a missing log entry. Cleared when
   * the delivery KNOWS nothing was sent and puts the row back.
   */
  reservedAt?: number;
  /** Bounded (most-recent-first-truncated) status transition history. */
  transitions: PeerPromptTransition[];
  createdAt: number;
  updatedAt: number;
  acceptedAt?: number;
  acknowledgedAt?: number;
  completedAt?: number;
  repliedAt?: number;
  expiresAt?: number;
}

interface PeerPromptChain {
  chainId: string;
  nextHop: number;
  closed: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  id: string;
  conversation_id: string;
  chain_id: string;
  hop: number;
  queue_seq: number;
  sender_session_id: string;
  recipient_session_id: string;
  task_id: string | null;
  prompt: string;
  response_requested: number;
  status: PeerPromptStatus;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at_ms: number | null;
  failure_reason: string | null;
  interruption_kind: PeerPromptInterruptionKind | null;
  sender_notified_at_ms: number | null;
  sender_label: string | null;
  task_label: string | null;
  reply_to_message_id: string | null;
  replied_by_message_id: string | null;
  settle_reason: string | null;
  withdraw_reason: string | null;
  reminder_count: number;
  created_at_ms: number;
  updated_at_ms: number;
  accepted_at_ms: number | null;
  acknowledged_at_ms: number | null;
  completed_at_ms: number | null;
  replied_at_ms: number | null;
  expires_at_ms: number | null;
  next_attempt_at_ms: number | null;
  transitions_json: string;
  batch_head_id: string | null;
  reserved_at_ms: number | null;
}

const MAX_TRANSITIONS = 20;

function parseTransitions(json: string): PeerPromptTransition[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Append one transition entry, keeping the audit trail bounded. */
function appendTransitionJson(
  currentJson: string,
  to: PeerPromptStatus,
  at: number,
): string {
  const history = parseTransitions(currentJson);
  history.push({ to, at });
  return JSON.stringify(
    history.length > MAX_TRANSITIONS
      ? history.slice(-MAX_TRANSITIONS)
      : history,
  );
}

function map(r: Row): PeerPromptRecord {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    chainId: r.chain_id,
    hop: r.hop,
    queueSeq: r.queue_seq,
    senderSessionId: r.sender_session_id,
    recipientSessionId: r.recipient_session_id,
    ...(r.task_id ? { taskId: r.task_id } : {}),
    prompt: r.prompt,
    responseRequested: r.response_requested === 1,
    status: r.status,
    attempts: r.attempts,
    ...(r.lease_owner ? { leaseOwner: r.lease_owner } : {}),
    ...(r.lease_expires_at_ms != null
      ? { leaseExpiresAt: r.lease_expires_at_ms }
      : {}),
    ...(r.failure_reason ? { failureReason: r.failure_reason } : {}),
    ...(r.interruption_kind ? { interruptionKind: r.interruption_kind } : {}),
    ...(r.sender_notified_at_ms != null
      ? { senderNotifiedAt: r.sender_notified_at_ms }
      : {}),
    ...(r.sender_label ? { senderLabel: r.sender_label } : {}),
    ...(r.task_label ? { taskLabel: r.task_label } : {}),
    ...(r.reply_to_message_id
      ? { replyToMessageId: r.reply_to_message_id }
      : {}),
    ...(r.replied_by_message_id
      ? { repliedByMessageId: r.replied_by_message_id }
      : {}),
    ...(r.settle_reason ? { settleReason: r.settle_reason } : {}),
    ...(r.withdraw_reason ? { withdrawReason: r.withdraw_reason } : {}),
    reminderCount: r.reminder_count,
    createdAt: r.created_at_ms,
    updatedAt: r.updated_at_ms,
    ...(r.accepted_at_ms != null ? { acceptedAt: r.accepted_at_ms } : {}),
    ...(r.acknowledged_at_ms != null
      ? { acknowledgedAt: r.acknowledged_at_ms }
      : {}),
    ...(r.completed_at_ms != null ? { completedAt: r.completed_at_ms } : {}),
    ...(r.replied_at_ms != null ? { repliedAt: r.replied_at_ms } : {}),
    ...(r.expires_at_ms != null ? { expiresAt: r.expires_at_ms } : {}),
    ...(r.next_attempt_at_ms != null
      ? { nextAttemptAt: r.next_attempt_at_ms }
      : {}),
    ...(r.batch_head_id ? { batchHeadId: r.batch_head_id } : {}),
    ...(r.reserved_at_ms != null ? { reservedAt: r.reserved_at_ms } : {}),
    transitions: parseTransitions(r.transitions_json),
  };
}

function getRow(id: string): Row | undefined {
  return getDb().prepare("SELECT * FROM peer_prompts WHERE id = ?").get(id) as
    Row | undefined;
}

/* --------------------------- session-list rows --------------------------- */

/**
 * Touch the session-list rows a write to request `row` may change, at the
 * write (`sessionListChanges.ts`): its sender and recipient (owed replies,
 * reminders, queued work); for a `held` row before or after the write, every
 * child its coordinator still holds, whose slot positions shift; and the
 * participants of the requests this row answered, whose lost-reply case
 * reads its status (`OUTSTANDING_REPLIES_SQL`, `peer_prompts_replied_by_idx`),
 * and the senders still owed a reply by this row's sender, below.
 */
function touchRequestRows(
  db: ReturnType<typeof getDb>,
  row: Pick<Row, "id" | "sender_session_id" | "recipient_session_id">,
  held: boolean,
): void {
  const ids = [row.sender_session_id, row.recipient_session_id];
  for (const answered of db
    .prepare(
      "SELECT sender_session_id, recipient_session_id FROM peer_prompts WHERE replied_by_message_id = ?",
    )
    .all(row.id) as {
    sender_session_id: string;
    recipient_session_id: string;
  }[])
    ids.push(answered.sender_session_id, answered.recipient_session_id);
  // A handoff: this sender's own request being accepted or interrupted can
  // settle what it owes the sessions waiting on it (the second NOT EXISTS of
  // `OUTSTANDING_REPLIES_SQL`; `peer_prompts_recipient_fifo_idx`).
  for (const waiting of db
    .prepare(
      "SELECT DISTINCT sender_session_id FROM peer_prompts WHERE recipient_session_id = ? AND status IN ('awaiting_response', 'replied')",
    )
    .all(row.sender_session_id) as { sender_session_id: string }[])
    ids.push(waiting.sender_session_id);
  if (held) ids.push(...heldChildIds(db, row.sender_session_id));
  touchSessionRows(ids);
}

/** The children a coordinator still holds (`peer_prompts_held_sender_idx`). */
function heldChildIds(
  db: ReturnType<typeof getDb>,
  senderSessionId: string,
): string[] {
  return (
    db
      .prepare(
        "SELECT recipient_session_id FROM peer_prompts WHERE sender_session_id = ? AND status = 'held'",
      )
      .all(senderSessionId) as { recipient_session_id: string }[]
  ).map((r) => r.recipient_session_id);
}

/**
 * The status graph's one guard (T1297-P7): nothing leaves a closed status, so
 * the deadline timer's scheduled set covers every request that can still
 * become owed (`peerDeadlineClock.ts`). Checked in {@link transitionInTxn},
 * which every transition, `transition()` and the in-transaction callers
 * alike, goes through.
 */
function assertReopensNothing(from: readonly PeerPromptStatus[]): void {
  const closed = from.filter((status) =>
    CLOSED_PEER_PROMPT_STATUSES.includes(status),
  );
  if (closed.length > 0)
    throw new Error(
      `A peer request cannot leave a closed status (${closed.join(", ")}); classify it in peerDeadlineClock.ts first.`,
    );
}

/* ------------------------------- chains ---------------------------------- */

function createChain(
  chainId = `chain_${randomUUID().slice(0, 12)}`,
  now = Date.now(),
): string {
  getDb()
    .prepare(
      "INSERT OR IGNORE INTO peer_prompt_chains (chain_id, next_hop, closed, created_at_ms, updated_at_ms) VALUES (?, 1, 0, ?, ?)",
    )
    .run(chainId, now, now);
  return chainId;
}

function getChain(chainId: string): PeerPromptChain | undefined {
  const row = getDb()
    .prepare("SELECT * FROM peer_prompt_chains WHERE chain_id = ?")
    .get(chainId) as
    | {
        chain_id: string;
        next_hop: number;
        closed: number;
        created_at_ms: number;
        updated_at_ms: number;
      }
    | undefined;
  return row
    ? {
        chainId: row.chain_id,
        nextHop: row.next_hop,
        closed: Boolean(row.closed),
        createdAt: row.created_at_ms,
        updatedAt: row.updated_at_ms,
      }
    : undefined;
}

/**
 * Atomically reserve and return the next hop of a chain. Reserving at enqueue
 * (not delivery) is what stops concurrent/pending sends oversubscribing the
 * Task-105 loop limit. Creates the chain if it does not exist.
 */
function reserveHop(chainId: string, now = Date.now()): number {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    createChain(chainId, now);
    const before = db
      .prepare("SELECT next_hop FROM peer_prompt_chains WHERE chain_id = ?")
      .get(chainId) as { next_hop: number };
    db.prepare(
      "UPDATE peer_prompt_chains SET next_hop = next_hop + 1, updated_at_ms = ? WHERE chain_id = ?",
    ).run(now, chainId);
    db.exec("COMMIT");
    return before.next_hop;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function addParticipant(
  chainId: string,
  sessionId: string,
  now = Date.now(),
): void {
  getDb()
    .prepare(
      "INSERT OR IGNORE INTO peer_prompt_chain_participants (chain_id, session_id, added_at_ms) VALUES (?, ?, ?)",
    )
    .run(chainId, sessionId, now);
}

function participantsOf(chainId: string): string[] {
  return (
    getDb()
      .prepare(
        "SELECT session_id FROM peer_prompt_chain_participants WHERE chain_id = ? ORDER BY added_at_ms",
      )
      .all(chainId) as { session_id: string }[]
  ).map((r) => r.session_id);
}

function chainsForSession(sessionId: string): string[] {
  return (
    getDb()
      .prepare(
        "SELECT chain_id FROM peer_prompt_chain_participants WHERE session_id = ?",
      )
      .all(sessionId) as { chain_id: string }[]
  ).map((r) => r.chain_id);
}

/** Close every open chain the session participates in (human-prompt reset, Task 105). */
function closeChainsForSession(sessionId: string, now = Date.now()): string[] {
  const db = getDb();
  const ids = chainsForSession(sessionId);
  if (ids.length === 0) return [];
  const stmt = db.prepare(
    "UPDATE peer_prompt_chains SET closed = 1, updated_at_ms = ? WHERE chain_id = ? AND closed = 0",
  );
  const closed: string[] = [];
  const clearRefusals = db.prepare(
    "DELETE FROM peer_prompt_hop_refusals WHERE chain_id = ? RETURNING sender_session_id",
  );
  const refused: string[] = [];
  for (const id of ids) {
    if (stmt.run(now, id).changes > 0) closed.push(id);
    for (const row of clearRefusals.all(id) as { sender_session_id: string }[])
      refused.push(row.sender_session_id);
  }
  // A refusal shows on its sender's row only while its chain is open.
  touchSessionRows(refused);
  return closed;
}

/** Persist one condition per sender/chain. A reset racing the refusal wins. */
function recordHopRefusal(
  senderSessionId: string,
  chainId: string,
  maxHops: number,
  now = Date.now(),
): boolean {
  const recorded =
    getDb()
      .prepare(
        `
    INSERT OR IGNORE INTO peer_prompt_hop_refusals
      (chain_id, sender_session_id, max_hops, created_at_ms)
    SELECT chain_id, ?, ?, ? FROM peer_prompt_chains
     WHERE chain_id = ? AND closed = 0
  `,
      )
      .run(senderSessionId, maxHops, now, chainId).changes > 0;
  if (recorded) touchSessionRows([senderSessionId]);
  return recorded;
}

/** One bounded condition per sender for the list; all resolve with their chain. */
function hopRefusalsBySender(): Map<string, PeerPromptHopRefusal> {
  const rows = getDb()
    .prepare(
      `
    SELECT r.sender_session_id, r.chain_id, r.max_hops
      FROM peer_prompt_hop_refusals r
      JOIN peer_prompt_chains c ON c.chain_id = r.chain_id
     WHERE c.closed = 0
     ORDER BY r.created_at_ms, r.chain_id
  `,
    )
    .all() as Array<{
    sender_session_id: string;
    chain_id: string;
    max_hops: number;
  }>;
  return new Map(
    rows.map((row) => [
      row.sender_session_id,
      {
        chainId: row.chain_id,
        maxHops: row.max_hops,
      },
    ]),
  );
}

/* ------------------------------- writes ---------------------------------- */

interface EnqueueInput {
  conversationId: string;
  chainId: string;
  hop: number;
  senderSessionId: string;
  recipientSessionId: string;
  taskId?: string;
  prompt: string;
  responseRequested: boolean;
  senderLabel?: string;
  taskLabel?: string;
  replyToMessageId?: string;
  expiresAt?: number;
}

/** Thrown by {@link enqueueRouted} when the causal-chain hop limit is reached. */
export class PeerPromptHopLimitError extends Error {
  readonly maxHops: number;
  readonly chainId: string;
  constructor(maxHops: number, chainId: string) {
    super(`peer-prompt chain hop limit (${maxHops}) reached`);
    this.name = "PeerPromptHopLimitError";
    this.maxHops = maxHops;
    this.chainId = chainId;
  }
}

/**
 * Thrown when a request named explicitly (an `inReplyTo` answer or a settle)
 * is no longer open when the write commits. Nothing was written.
 */
export class PeerPromptRequestClosedError extends Error {
  readonly ids: string[];
  constructor(ids: string[]) {
    super(`peer-prompt request(s) no longer open: ${ids.join(", ")}`);
    this.name = "PeerPromptRequestClosedError";
    this.ids = ids;
  }
}

interface RoutedEnqueueInput {
  conversationId: string;
  /** Preferred chain to continue. */
  chainId: string;
  /**
   * A pre-generated fresh chain id, used INSTEAD of `chainId` iff `chainId` is
   * found closed at transaction time. This closes the human-reset race: the
   * open/closed check and the enqueue happen in the same transaction, so a
   * concurrent human-prompt close can never land a new message on a chain that
   * was open only at routing-decision time.
   */
  fallbackChainId?: string;
  senderSessionId: string;
  recipientSessionId: string;
  taskId?: string;
  prompt: string;
  responseRequested: boolean;
  senderLabel?: string;
  taskLabel?: string;
  replyToMessageId?: string;
  /** Earlier requests this message answers, marked replied atomically with this enqueue. */
  markRepliedIds?: string[];
  /**
   * Every request in `markRepliedIds` must still be open, or the whole enqueue
   * rolls back with {@link PeerPromptRequestClosedError}: an explicit
   * `inReplyTo`. Without it a request closed meanwhile is skipped and the
   * message still goes out, as an inferred reply always did.
   */
  strictReplies?: boolean;
  expiresAt?: number;
  /** Extra chain participants to accumulate atomically (sender/recipient/etc.). */
  participants: string[];
  /** Loop-guard bound; reservation exceeding this rolls back without incrementing. */
  maxHops: number;
  /**
   * Insert the row `held` at a queue position allocated when its spawn was
   * admitted ({@link allocateQueueSeq}), not now: FIFO among a coordinator's
   * waiting children follows admission order, whichever creation finishes first.
   */
  held?: { queueSeq: number };
  /**
   * The new message supersedes the sender's unread messages to this recipient:
   * they are cancelled in this same transaction, so both commit or neither
   * does. `reasonFor` gets the new message's id; `onReplaced` receives the
   * cancelled rows after the commit.
   */
  replaceUnread?: {
    reasonFor: (newMessageId: string) => string;
    onReplaced: (rows: PeerPromptRecord[]) => void;
  };
}

const INSERT_MESSAGE_SQL = `
  INSERT INTO peer_prompts (
    id, conversation_id, chain_id, hop, queue_seq, sender_session_id, recipient_session_id,
    task_id, prompt, response_requested, status, attempts, sender_label, task_label,
    reply_to_message_id, created_at_ms, updated_at_ms, expires_at_ms, transitions_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
`;

function ensureChain(
  db: ReturnType<typeof getDb>,
  chainId: string,
  now: number,
): { nextHop: number; closed: boolean } {
  db.prepare(
    "INSERT OR IGNORE INTO peer_prompt_chains (chain_id, next_hop, closed, created_at_ms, updated_at_ms) VALUES (?, 1, 0, ?, ?)",
  ).run(chainId, now, now);
  const row = db
    .prepare(
      "SELECT next_hop, closed FROM peer_prompt_chains WHERE chain_id = ?",
    )
    .get(chainId) as { next_hop: number; closed: number };
  return { nextHop: row.next_hop, closed: Boolean(row.closed) };
}

/**
 * Cancel, inside the caller's transaction, every message the sender queued for
 * that recipient that it has not read yet, except `keepId` (Task-1442). A
 * `held` opening prompt is never replaced (it is a spawned child's first turn
 * and its slot), and a `dispatching` row is past recalling.
 */
function cancelUnreadInTxn(
  db: ReturnType<typeof getDb>,
  input: Pick<RoutedEnqueueInput, "recipientSessionId" | "senderSessionId">,
  keepId: string,
  reason: string,
  now: number,
): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM peer_prompts
        WHERE recipient_session_id = ? AND sender_session_id = ? AND id != ?
          AND status IN ('queued', 'retryable_failed')
        ORDER BY queue_seq`,
    )
    .all(input.recipientSessionId, input.senderSessionId, keepId) as {
    id: string;
  }[];
  return rows
    .filter((row) =>
      transitionInTxn(
        db,
        row.id,
        ["queued", "retryable_failed"],
        "cancelled",
        {
          failureReason: reason,
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
        },
        now,
      ),
    )
    .map((row) => row.id);
}

/**
 * Atomically (one transaction): re-check whether the preferred chain is closed
 * and reroute to `fallbackChainId` if so, reject when the reserved hop would
 * exceed `maxHops` except for reports to the immediate spawner (WITHOUT
 * incrementing a refused hop), reserve+increment every accepted hop,
 * accumulate participants, insert the message, and mark the requests in
 * `markRepliedIds` replied. A rollback leaves no partial chain/participant/
 * message/hop/reply state. This is the only enqueue path for sends.
 */
function enqueueRouted(
  input: RoutedEnqueueInput,
  now = Date.now(),
): PeerPromptRecord {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    let chainId = input.chainId;
    let chain = ensureChain(db, chainId, now);
    if (chain.closed && input.fallbackChainId) {
      chainId = input.fallbackChainId;
      chain = ensureChain(db, chainId, now);
    }
    const hop = chain.nextHop;
    // Only the reverse of a persisted spawn edge is exempt. Reports still
    // reserve a hop, so they cannot replenish the budget for a return trip.
    const spawner = sessionStore
      .spawnedParentsByChildIds([input.senderSessionId])
      .get(input.senderSessionId)?.parentSessionId;
    if (hop > input.maxHops && spawner !== input.recipientSessionId) {
      db.exec("ROLLBACK");
      throw new PeerPromptHopLimitError(input.maxHops, chainId);
    }
    db.prepare(
      "UPDATE peer_prompt_chains SET next_hop = next_hop + 1, updated_at_ms = ? WHERE chain_id = ?",
    ).run(now, chainId);
    const addParticipantStmt = db.prepare(
      "INSERT OR IGNORE INTO peer_prompt_chain_participants (chain_id, session_id, added_at_ms) VALUES (?, ?, ?)",
    );
    for (const p of input.participants) addParticipantStmt.run(chainId, p, now);
    const id = `pp_${now}_${randomUUID().slice(0, 8)}`;
    const queueSeq = input.held?.queueSeq ?? nextId("peer_prompt_seq");
    const status: PeerPromptStatus = input.held ? "held" : "queued";
    db.prepare(INSERT_MESSAGE_SQL).run(
      id,
      input.conversationId,
      chainId,
      hop,
      queueSeq,
      input.senderSessionId,
      input.recipientSessionId,
      input.taskId ?? null,
      input.prompt,
      input.responseRequested ? 1 : 0,
      status,
      input.senderLabel ?? null,
      input.taskLabel ?? null,
      input.replyToMessageId ?? null,
      now,
      now,
      input.expiresAt ?? null,
      JSON.stringify([{ to: status, at: now }]),
    );
    touchRequestRows(
      db,
      {
        id,
        sender_session_id: input.senderSessionId,
        recipient_session_id: input.recipientSessionId,
      },
      status === "held",
    );
    noteDeadline(input.expiresAt);
    const closed = (input.markRepliedIds ?? []).filter(
      (requestId) =>
        !transitionInTxn(
          db,
          requestId,
          OPEN_REQUEST_STATUSES,
          "replied",
          { repliedAt: now, repliedByMessageId: id },
          now,
        ),
    );
    if (input.strictReplies && closed.length > 0)
      throw new PeerPromptRequestClosedError(closed);
    const replacedIds = input.replaceUnread
      ? cancelUnreadInTxn(db, input, id, input.replaceUnread.reasonFor(id), now)
      : [];
    db.exec("COMMIT");
    input.replaceUnread?.onReplaced(replacedIds.map((r) => map(getRow(r)!)));
    return map(getRow(id)!);
  } catch (err) {
    if (!(err instanceof PeerPromptHopLimitError)) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
    }
    throw err;
  }
}

/** Insert a new peer prompt in `queued` state. Allocates the FIFO queue seq. */
function enqueue(input: EnqueueInput, now = Date.now()): PeerPromptRecord {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const id = `pp_${now}_${randomUUID().slice(0, 8)}`;
    const queueSeq = nextId("peer_prompt_seq");
    db.prepare(
      `
      INSERT INTO peer_prompts (
        id, conversation_id, chain_id, hop, queue_seq, sender_session_id, recipient_session_id,
        task_id, prompt, response_requested, status, attempts, sender_label, task_label,
        reply_to_message_id, created_at_ms, updated_at_ms, expires_at_ms, transitions_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      input.conversationId,
      input.chainId,
      input.hop,
      queueSeq,
      input.senderSessionId,
      input.recipientSessionId,
      input.taskId ?? null,
      input.prompt,
      input.responseRequested ? 1 : 0,
      input.senderLabel ?? null,
      input.taskLabel ?? null,
      input.replyToMessageId ?? null,
      now,
      now,
      input.expiresAt ?? null,
      JSON.stringify([{ to: "queued", at: now }]),
    );
    touchRequestRows(
      db,
      {
        id,
        sender_session_id: input.senderSessionId,
        recipient_session_id: input.recipientSessionId,
      },
      false,
    );
    noteDeadline(input.expiresAt);
    db.exec("COMMIT");
    return map(getRow(id)!);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

type TransitionPatch = Partial<{
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  failureReason: string | null;
  interruptionKind: PeerPromptInterruptionKind | null;
  nextAttemptAt: number | null;
  acceptedAt: number | null;
  acknowledgedAt: number | null;
  completedAt: number;
  repliedAt: number;
  repliedByMessageId: string;
  settleReason: string;
  withdrawReason: string;
  /** A request's reply deadline, restarted when a held opening prompt starts. */
  expiresAt: number | null;
  bumpAttempts: boolean;
  /** Give back the attempt a claim took, for a delivery that never failed. */
  refundAttempt: boolean;
  clearBatchHead: boolean;
  /** The row goes back undelivered: it is no longer reserved. */
  clearReservation: boolean;
  /**
   * Compare-and-set on the claim as well as the status: `attempts` as the
   * claim left it. Every claim bumps it, so a delivery whose claim was
   * requeued and taken again can no longer move the new claim's row.
   */
  expectAttempts: number;
}>;

/** Compare-and-set transition logic, assuming the caller already holds a transaction. */
function transitionInTxn(
  db: ReturnType<typeof getDb>,
  id: string,
  from: PeerPromptStatus[],
  to: PeerPromptStatus,
  patch: TransitionPatch,
  now: number,
): boolean {
  assertReopensNothing(from);
  const current = getRow(id);
  if (!current || !from.includes(current.status)) return false;
  if (
    patch.expectAttempts !== undefined &&
    current.attempts !== patch.expectAttempts
  )
    return false;
  const sets: string[] = [
    "status = ?",
    "updated_at_ms = ?",
    "transitions_json = ?",
  ];
  const params: unknown[] = [
    to,
    now,
    appendTransitionJson(current.transitions_json, to, now),
  ];
  if (patch.leaseOwner !== undefined) {
    sets.push("lease_owner = ?");
    params.push(patch.leaseOwner);
  }
  if (patch.leaseExpiresAt !== undefined) {
    sets.push("lease_expires_at_ms = ?");
    params.push(patch.leaseExpiresAt);
  }
  if (patch.failureReason !== undefined) {
    sets.push("failure_reason = ?");
    params.push(patch.failureReason);
  }
  if (patch.interruptionKind !== undefined) {
    sets.push("interruption_kind = ?");
    params.push(patch.interruptionKind);
  }
  if (patch.nextAttemptAt !== undefined) {
    sets.push("next_attempt_at_ms = ?");
    params.push(patch.nextAttemptAt);
  }
  if (patch.acceptedAt !== undefined) {
    sets.push("accepted_at_ms = ?");
    params.push(patch.acceptedAt);
  }
  if (patch.acknowledgedAt !== undefined) {
    sets.push("acknowledged_at_ms = ?");
    params.push(patch.acknowledgedAt);
  }
  if (patch.completedAt !== undefined) {
    sets.push("completed_at_ms = ?");
    params.push(patch.completedAt);
  }
  if (patch.repliedAt !== undefined) {
    sets.push("replied_at_ms = ?");
    params.push(patch.repliedAt);
  }
  if (patch.repliedByMessageId !== undefined) {
    sets.push("replied_by_message_id = ?");
    params.push(patch.repliedByMessageId);
  }
  if (patch.settleReason !== undefined) {
    sets.push("settle_reason = ?");
    params.push(patch.settleReason);
  }
  if (patch.withdrawReason !== undefined) {
    sets.push("withdraw_reason = ?");
    params.push(patch.withdrawReason);
  }
  if (patch.expiresAt !== undefined) {
    sets.push("expires_at_ms = ?");
    params.push(patch.expiresAt);
  }
  if (patch.bumpAttempts) sets.push("attempts = attempts + 1");
  if (patch.refundAttempt) sets.push("attempts = MAX(attempts - 1, 0)");
  if (patch.clearBatchHead) sets.push("batch_head_id = NULL");
  if (patch.clearReservation) sets.push("reserved_at_ms = NULL");
  const placeholders = from.map(() => "?").join(", ");
  const claimed = patch.expectAttempts !== undefined ? " AND attempts = ?" : "";
  const sql = `UPDATE peer_prompts SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})${claimed}`;
  const result = db
    .prepare(sql)
    .run(
      ...(params as never[]),
      id,
      ...(from as never[]),
      ...(patch.expectAttempts !== undefined ? [patch.expectAttempts] : []),
    );
  if (result.changes === 0) return false;
  touchRequestRows(db, current, current.status === "held" || to === "held");
  if (patch.expiresAt !== undefined) noteDeadline(patch.expiresAt);
  return true;
}

/** Compare-and-set status transition; returns the updated record or undefined. */
function transition(
  id: string,
  from: PeerPromptStatus[],
  to: PeerPromptStatus,
  patch: TransitionPatch = {},
  now = Date.now(),
): PeerPromptRecord | undefined {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const ok = transitionInTxn(db, id, from, to, patch, now);
    db.exec("COMMIT");
    return ok ? map(getRow(id)!) : undefined;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * The automatic drain's barrier: a `held` opening prompt is the first thing its
 * child receives, so nothing queued after it is claimed until it starts (the
 * user's out-of-order {@link claimOne} still is).
 */
const BEFORE_HELD = ` AND NOT EXISTS (
  SELECT 1 FROM peer_prompts h
   WHERE h.recipient_session_id = peer_prompts.recipient_session_id
     AND h.status = 'held' AND h.queue_seq < peer_prompts.queue_seq)`;

/**
 * Atomically claim the oldest queued prompt for a recipient into `dispatching`
 * with a lease. Returns undefined when the queue is empty.
 */
function claimNext(
  recipientSessionId: string,
  leaseOwner: string,
  leaseMs: number,
  now = Date.now(),
): PeerPromptRecord | undefined {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare(
        `SELECT id FROM peer_prompts WHERE recipient_session_id = ? AND status = 'queued'${BEFORE_HELD} ORDER BY queue_seq LIMIT 1`,
      )
      .get(recipientSessionId) as { id: string } | undefined;
    if (!row) {
      db.exec("COMMIT");
      return undefined;
    }
    transitionInTxn(
      db,
      row.id,
      ["queued"],
      "dispatching",
      { leaseOwner, leaseExpiresAt: now + leaseMs, bumpAttempts: true },
      now,
    );
    db.exec("COMMIT");
    return map(getRow(row.id)!);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Claim a batch for a recipient: the oldest queued row plus every later queued
 * row (by queue_seq) from the SAME sender, whatever its conversation, bounded
 * by `maxCount` and `maxChars` of prompt text. Rows from other senders in
 * between are skipped, not a stop: they head the next batch. One sender's
 * messages therefore arrive together and in order, so a busy recipient reads
 * a whole backlog from its coordinator in one turn instead of one turn each
 * (Task-1442). A row past either bound ends the batch, so a sender's order
 * is never broken. All claimed rows move to `dispatching` under one lease.
 */
function claimBatch(
  recipientSessionId: string,
  leaseOwner: string,
  leaseMs: number,
  maxCount: number,
  maxChars: number,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT * FROM peer_prompts WHERE recipient_session_id = ? AND status = 'queued'${BEFORE_HELD} ORDER BY queue_seq`,
      )
      .all(recipientSessionId) as unknown as Row[];
    const batch: Row[] = [];
    let chars = 0;
    for (const row of rows) {
      if (batch.length === 0) {
        batch.push(row);
        chars += row.prompt.length;
        continue;
      }
      if (row.sender_session_id !== batch[0]!.sender_session_id) continue;
      if (batch.length >= maxCount) break;
      if (chars + row.prompt.length > maxChars) break;
      batch.push(row);
      chars += row.prompt.length;
    }
    for (const row of batch)
      transitionInTxn(
        db,
        row.id,
        ["queued"],
        "dispatching",
        { leaseOwner, leaseExpiresAt: now + leaseMs, bumpAttempts: true },
        now,
      );
    const claimed = batch.map((row) => map(getRow(row.id)!));
    db.exec("COMMIT");
    return claimed;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Put back a claimed row nothing was appended for. */
const releaseToQueue = (
  id: string,
  claim?: { attempts: number },
  now = Date.now(),
) =>
  transition(
    id,
    ["dispatching"],
    "queued",
    {
      leaseOwner: null,
      leaseExpiresAt: null,
      failureReason: null,
      clearBatchHead: true,
      clearReservation: true,
      ...(claim ? { expectAttempts: claim.attempts } : {}),
    },
    now,
  );
/**
 * Put back a claimed row nothing was sent for and nothing failed: a Stop
 * refused its turn at the run door (`automaticTurnHold.ts`), or the claim went
 * stale while the turn was prepared ({@link reserveAdmission}). Admission is
 * recorded only as the runtime appends the turn ({@link recordAdmission}), so
 * such a row is still `dispatching`: an admitted one reached the session and
 * is never put back. It returns to the queue as it was — no lease, no batch,
 * and the claim's attempt refunded.
 */
const returnHeldToQueue = (
  id: string,
  claim?: { attempts: number },
  now = Date.now(),
) =>
  transition(
    id,
    ["dispatching"],
    "queued",
    {
      leaseOwner: null,
      leaseExpiresAt: null,
      failureReason: null,
      refundAttempt: true,
      clearBatchHead: true,
      clearReservation: true,
      ...(claim ? { expectAttempts: claim.attempts } : {}),
    },
    now,
  );
const markAdmitted = (id: string, now = Date.now()) =>
  // A prior transient failure (busy-race, resume failure) may have left
  // `failure_reason` set from an earlier retryable_failed round; clear it on
  // successful admission so a card/history read never renders a stale
  // failure detail for a message that ultimately delivered fine. Kept
  // (deliberately NOT cleared) while queued/retrying — only admission itself
  // is the "this failure no longer applies" boundary.
  transition(
    id,
    ["dispatching"],
    "admitted",
    {
      acceptedAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      failureReason: null,
    },
    now,
  );
const markAcknowledged = (id: string, now = Date.now()) =>
  transition(id, ["admitted"], "acknowledged", { acknowledgedAt: now }, now);

/**
 * The gate a claimed batch passes right before its turn is appended — after
 * the last await, so nothing can change between this and the append. Every
 * member must still be held by THIS claim (`dispatching`, the claim's
 * `attempts`): a row the lease sweep put back, the user withdrew, or a newer
 * claim took fails the WHOLE batch, and nothing is sent. Passing clears the
 * lease, so no sweep can put a row back while its turn may be reading it; such
 * a row leaves `dispatching` only through its own delivery or boot recovery,
 * which reads the recipient's log. All or nothing, in one transaction.
 */
function reserveAdmission(
  claims: readonly { id: string; attempts: number }[],
  headId: string,
  now = Date.now(),
): boolean {
  if (claims.length === 0) return false;
  return inDbTransaction(() => {
    const db = getDb();
    for (const claim of claims) {
      const row = getRow(claim.id);
      if (row?.status !== "dispatching" || row.attempts !== claim.attempts)
        return false;
    }
    // Reserved, with the batch it would be delivered as: boot recovery reads
    // both when the log never got the entry.
    const reserve = db.prepare(
      "UPDATE peer_prompts SET lease_expires_at_ms = NULL, reserved_at_ms = ?, batch_head_id = ? WHERE id = ? AND status = 'dispatching' AND attempts = ?",
    );
    for (const claim of claims)
      reserve.run(now, headId, claim.id, claim.attempts);
    return true;
  });
}

/**
 * The runtime appended this claimed batch as ONE turn: record the batch, the
 * admission and the turn start for every row still held by THIS claim, in one
 * transaction. Called from the receipt's synchronous append, so admission
 * is never recorded for a turn that was refused before it reached the log.
 * The batch passed {@link reserveAdmission} just before, so every row is
 * still this claim's; one that is not is left alone. Returns the ids admitted.
 */
function recordAdmission(
  claims: readonly { id: string; attempts: number }[],
  headId: string,
  now = Date.now(),
): string[] {
  if (claims.length === 0) return [];
  return inDbTransaction(() => {
    const db = getDb();
    const setBatchHead = db.prepare(
      "UPDATE peer_prompts SET batch_head_id = ? WHERE id = ?",
    );
    const admitted: string[] = [];
    for (const claim of claims) {
      if (
        !transitionInTxn(
          db,
          claim.id,
          ["dispatching"],
          "admitted",
          {
            acceptedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            failureReason: null,
            nextAttemptAt: null,
            expectAttempts: claim.attempts,
          },
          now,
        )
      )
        continue;
      setBatchHead.run(headId, claim.id);
      transitionInTxn(
        db,
        claim.id,
        ["admitted"],
        "acknowledged",
        { acknowledgedAt: now },
        now,
      );
      admitted.push(claim.id);
    }
    return admitted;
  });
}

/**
 * Record which batch (by its head row's id) each of these rows was durably
 * admitted together as. Not a status transition (no audit entry) — a plain
 * durable fact recorded once at admission time so history projection can
 * later reconstruct the same recipient-side grouping the live delivery used,
 * even after the process restarts or the sender/recipient reconnects.
 */
function markDeliveryBatch(ids: string[], headId: string): void {
  if (ids.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    "UPDATE peer_prompts SET batch_head_id = ? WHERE id = ?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of ids) stmt.run(headId, id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
const markInterrupted = (
  id: string,
  reason: string,
  kind: PeerPromptInterruptionKind,
  now = Date.now(),
) =>
  transition(
    id,
    ["admitted", "acknowledged", "dispatching"],
    "interrupted",
    {
      failureReason: reason,
      interruptionKind: kind,
      leaseOwner: null,
      leaseExpiresAt: null,
    },
    now,
  );
/**
 * Interrupt delivered rows whose turn failed, as rows whose sender has already
 * been told: the caller records the notice that tells it in the same
 * transaction (`delegationFailureNotice.ts`), so the interruption notice must
 * not repeat it. A row already past `admitted`/`acknowledged` is left alone.
 */
function interruptAsTold(
  ids: readonly string[],
  reason: string,
  now = Date.now(),
): void {
  if (ids.length === 0) return;
  inDbTransaction(() => {
    const db = getDb();
    const told = db.prepare(
      "UPDATE peer_prompts SET sender_notified_at_ms = ? WHERE id = ?",
    );
    for (const id of ids)
      if (
        transitionInTxn(
          db,
          id,
          ["admitted", "acknowledged"],
          "interrupted",
          {
            failureReason: reason,
            interruptionKind: "failure",
            leaseOwner: null,
            leaseExpiresAt: null,
          },
          now,
        )
      )
        told.run(now, id);
  });
}
/**
 * Mark retryable with a scheduled due time; `sweepDueRetries` requeues it once
 * due. Only work that never reached the session: an admitted row is never
 * retried, whatever became of its turn.
 */
const markRetryable = (
  id: string,
  reason: string,
  backoffMs: number,
  now = Date.now(),
  claim?: { attempts: number },
) =>
  transition(
    id,
    ["dispatching", "queued"],
    "retryable_failed",
    {
      failureReason: reason,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: now + backoffMs,
      clearBatchHead: true,
      clearReservation: true,
      ...(claim ? { expectAttempts: claim.attempts } : {}),
    },
    now,
  );
/**
 * Give up on a delivery for good. `onFailed` runs inside the same transaction
 * once the row is `failed`, so a consequence it records (the sender's failure
 * notice) commits with the transition or not at all.
 */
function markFailed(
  id: string,
  reason: string,
  now = Date.now(),
  onFailed?: (failed: PeerPromptRecord) => void,
  claim?: { attempts: number },
): PeerPromptRecord | undefined {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const ok = transitionInTxn(
      db,
      id,
      ["queued", "dispatching", "retryable_failed"],
      "failed",
      {
        failureReason: reason,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(claim ? { expectAttempts: claim.attempts } : {}),
      },
      now,
    );
    const failed = ok ? map(getRow(id)!) : undefined;
    if (failed && onFailed) onFailed(failed);
    db.exec("COMMIT");
    return failed;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
const markExpired = (id: string, now = Date.now()) =>
  transition(id, ["awaiting_response"], "expired", {}, now);

/**
 * Atomically remove not-yet-dispatched work from one recipient's queue.
 *
 * `senderSessionId` narrows this to messages the caller sent. Omitting it is
 * reserved for a coordinator clearing its still-owned child's whole queue
 * before stopping that child. A `dispatching` row is deliberately excluded:
 * the drainer may already be admitting it to the recipient log, so claiming it
 * was cancelled would be false.
 */
function cancelPending(
  recipientSessionId: string,
  reason: string,
  senderSessionId?: string,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  const senderClause = senderSessionId ? " AND sender_session_id = ?" : "";
  const params = senderSessionId
    ? [recipientSessionId, senderSessionId]
    : [recipientSessionId];
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT id FROM peer_prompts
          WHERE recipient_session_id = ?${senderClause}
            AND status IN ('held', 'queued', 'retryable_failed')
          ORDER BY queue_seq`,
      )
      .all(...(params as never[])) as { id: string }[];
    const cancelled: PeerPromptRecord[] = [];
    for (const row of rows) {
      if (
        transitionInTxn(
          db,
          row.id,
          ["held", "queued", "retryable_failed"],
          "cancelled",
          {
            failureReason: reason,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
          },
          now,
        )
      )
        cancelled.push(map(getRow(row.id)!));
    }
    db.exec("COMMIT");
    return cancelled;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Claim ONE undelivered row out of FIFO order, for a delivery the user asked
 * for (a steer, or "send it now"). It takes no lease: a steer waits for the
 * running turn's next step to read it, and the lease sweep would requeue — and
 * so deliver twice — a row that turn may still take. Boot recovery reconciles
 * a stranded one like any other `dispatching` row.
 */
const claimOne = (
  id: string,
  leaseOwner: string,
  now = Date.now(),
  /** A held opening prompt's reply deadline, restarted as it starts. */
  expiresAt?: number | null,
) =>
  transition(
    id,
    ["held", "queued", "retryable_failed"],
    "dispatching",
    {
      leaseOwner,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      bumpAttempts: true,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
    now,
  );

/** Withdraw one row before dispatch; a `dispatching` one is already being delivered. */
const cancelOne = (id: string, reason: string, now = Date.now()) =>
  transition(
    id,
    ["held", "queued", "retryable_failed"],
    "cancelled",
    {
      failureReason: reason,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
    },
    now,
  );

/** A position in the peer FIFO, taken when a held spawn is admitted. */
const allocateQueueSeq = (): number => nextId("peer_prompt_seq");

/**
 * Start a held opening prompt: `held → queued`, restarting a request's reply
 * deadline. A compare-and-set, so an earlier withdrawal wins and this answers
 * undefined. Queuing is not delivery: the row stays cancellable until claimed.
 */
const promoteHeld = (id: string, expiresAt: number | null, now = Date.now()) =>
  transition(id, ["held"], "queued", { expiresAt }, now);

/**
 * Refuse a held opening prompt for good: `held → failed` with `reason`, and
 * `onRefused` (the spawner's notice) in the same transaction, so the refusal
 * and its notice commit together or not at all. Undefined when the row was no
 * longer held.
 */
function refuseHeld(
  id: string,
  reason: string,
  onRefused: (refused: PeerPromptRecord) => void,
  now = Date.now(),
): PeerPromptRecord | undefined {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const ok = transitionInTxn(
      db,
      id,
      ["held"],
      "failed",
      { failureReason: reason },
      now,
    );
    const refused = ok ? map(getRow(id)!) : undefined;
    if (refused) onRefused(refused);
    db.exec("COMMIT");
    return refused;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** One sender's held rows, oldest admission first. */
function heldFrom(senderSessionId: string): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE sender_session_id = ? AND status = 'held' ORDER BY queue_seq",
      )
      .all(senderSessionId) as unknown as Row[]
  ).map(map);
}

/** One waiting opening prompt, as the session list ranks it. */
export interface HeldQueueEntry {
  senderSessionId: string;
  recipientSessionId: string;
  queueSeq: number;
}

/**
 * Every held row's FIFO coordinates, grouped by sender and oldest admission
 * first: one read per list build. Pinned to the partial index, which is
 * already in this order; the planner would otherwise seek the status index
 * and sort.
 */
export const HELD_QUEUE_SQL =
  "SELECT sender_session_id, recipient_session_id, queue_seq FROM peer_prompts INDEXED BY peer_prompts_held_sender_idx WHERE status = 'held' ORDER BY sender_session_id, queue_seq";

function heldQueue(): HeldQueueEntry[] {
  return (
    getDb().prepare(HELD_QUEUE_SQL).all() as {
      sender_session_id: string;
      recipient_session_id: string;
      queue_seq: number;
    }[]
  ).map((r) => ({
    senderSessionId: r.sender_session_id,
    recipientSessionId: r.recipient_session_id,
    queueSeq: r.queue_seq,
  }));
}

/** Every sender with a held row, for the boot pass. */
function heldSenderIds(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT DISTINCT sender_session_id FROM peer_prompts WHERE status = 'held'",
      )
      .all() as { sender_session_id: string }[]
  ).map((r) => r.sender_session_id);
}

function cancelHeldWhere(
  where: string,
  params: string[],
  reason: string,
  now: number,
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT id FROM peer_prompts WHERE status = 'held' AND (${where}) ORDER BY queue_seq`,
      )
      .all(...params) as { id: string }[];
    const cancelled: PeerPromptRecord[] = [];
    for (const row of rows)
      if (
        transitionInTxn(
          db,
          row.id,
          ["held"],
          "cancelled",
          { failureReason: reason },
          now,
        )
      )
        cancelled.push(map(getRow(row.id)!));
    db.exec("COMMIT");
    return cancelled;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** A deleted session's held rows, whichever side it is on. */
const cancelHeldInvolving = (
  sessionId: string,
  reason: string,
  now = Date.now(),
) =>
  cancelHeldWhere(
    "sender_session_id = ? OR recipient_session_id = ?",
    [sessionId, sessionId],
    reason,
    now,
  );

/**
 * An archived session's incoming held row. Its outgoing ones stay: an
 * archived coordinator's children may still start, and restoring it is the
 * user's own way back.
 */
const cancelHeldTo = (
  recipientSessionId: string,
  reason: string,
  now = Date.now(),
) =>
  cancelHeldWhere(
    "recipient_session_id = ?",
    [recipientSessionId],
    reason,
    now,
  );

/** Admitted/acknowledged turn ended: completed, or awaiting_response if a reply is wanted. */
function markCompleted(
  id: string,
  now = Date.now(),
): PeerPromptRecord | undefined {
  const row = getRow(id);
  if (!row) return undefined;
  const to: PeerPromptStatus =
    row.response_requested === 1 ? "awaiting_response" : "completed";
  return transition(
    id,
    ["admitted", "acknowledged"],
    to,
    { completedAt: now },
    now,
  );
}

/**
 * The admitted turn was STOPPED on purpose — the user's Stop, a coordinator's
 * stand-down — before it finished. Not a completion, and not a failure: a row
 * that wanted a reply still owes one (`awaiting_response`, so a later answer
 * still correlates, an unanswered one still expires on its own deadline, and a
 * later real failure still routes to it), every other row is `interrupted`.
 * Both carry `interruptionKind: "stopped"`, which owes the sender no notice,
 * and no `failureReason`: nothing failed. A row already past its turn
 * (`replied` by an answer sent before the Stop) is left as it is.
 */
function markStopped(
  id: string,
  /**
   * A row never recorded as admitted that the stopped turn may still have
   * read (a steer the provider could not confirm it dropped): it moves from
   * `dispatching`, and only while this claim still holds it.
   */
  unconfirmedClaim?: { attempts: number },
  now = Date.now(),
): PeerPromptRecord | undefined {
  const row = getRow(id);
  if (!row) return undefined;
  const to: PeerPromptStatus =
    row.response_requested === 1 ? "awaiting_response" : "interrupted";
  return transition(
    id,
    unconfirmedClaim ? ["dispatching"] : ["admitted", "acknowledged"],
    to,
    {
      interruptionKind: "stopped",
      leaseOwner: null,
      leaseExpiresAt: null,
      ...(unconfirmedClaim
        ? { expectAttempts: unconfirmedClaim.attempts }
        : {}),
    },
    now,
  );
}

/**
 * Mark the original request replied and record the reply message id. A
 * stopped turn's `interruptionKind` stays as history; projections show it
 * only while the reply is still owed.
 */
function markReplied(
  originalId: string,
  replyMessageId: string,
  now = Date.now(),
): PeerPromptRecord | undefined {
  return transition(
    originalId,
    OPEN_REQUEST_STATUSES,
    "replied",
    { repliedAt: now, repliedByMessageId: replyMessageId },
    now,
  );
}

/**
 * The recipient closes requests addressed to it without answering in a
 * message: each moves to `settled` with `reason`. All or nothing, in one
 * transaction: a request that is not addressed to `recipientSessionId`, was
 * not a request, or is no longer open rolls every one back with
 * {@link PeerPromptRequestClosedError}.
 */
function markSettled(
  recipientSessionId: string,
  ids: readonly string[],
  reason: string,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const closed = ids.filter((id) => {
      const row = getRow(id);
      return (
        !row ||
        row.recipient_session_id !== recipientSessionId ||
        row.response_requested !== 1 ||
        !transitionInTxn(
          db,
          id,
          OPEN_REQUEST_STATUSES,
          "settled",
          { settleReason: reason },
          now,
        )
      );
    });
    if (closed.length > 0) throw new PeerPromptRequestClosedError(closed);
    db.exec("COMMIT");
    return ids.map((id) => map(getRow(id)!));
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Statuses a sender may still recall without its recipient reading it. */
const WITHDRAWABLE_UNDELIVERED: PeerPromptStatus[] = [
  "held",
  "queued",
  "retryable_failed",
];

/**
 * A `replied` request whose answer never reached its sender: the answer was
 * cancelled or failed for good before it was admitted. `replied` is written
 * when the answer is QUEUED, so such a request is still owed
 * ({@link OUTSTANDING_REPLIES_SQL}) and its sender may withdraw it. Both
 * answer statuses are closed, so the fact cannot change once true.
 */
const LOST_ANSWER_SQL = `EXISTS (
  SELECT 1 FROM peer_prompts a
   WHERE a.id = peer_prompts.replied_by_message_id
     AND a.status IN ('cancelled', 'failed') AND a.accepted_at_ms IS NULL)`;

function answerLost(row: Row): boolean {
  if (row.status !== "replied" || !row.replied_by_message_id) return false;
  const answer = getRow(row.replied_by_message_id);
  return (
    answer !== undefined &&
    (answer.status === "cancelled" || answer.status === "failed") &&
    answer.accepted_at_ms == null
  );
}

/**
 * The sender closes what it sent and no longer needs, all or nothing in one
 * transaction: a row not yet dispatched is `cancelled` (as the user's queue
 * withdraw does, the reason as its `failureReason`), a delivered request still
 * open — or `replied` by an answer that was lost before admission — is
 * `withdrawn` with `reason`. A row that is not the sender's, is being
 * dispatched, or is no longer open rolls every one back with
 * {@link PeerPromptRequestClosedError}.
 */
function withdrawFromSender(
  senderSessionId: string,
  ids: readonly string[],
  reason: string,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const closed = ids.filter((id) => {
      const row = getRow(id);
      if (!row || row.sender_session_id !== senderSessionId) return true;
      if (WITHDRAWABLE_UNDELIVERED.includes(row.status))
        return !transitionInTxn(
          db,
          id,
          WITHDRAWABLE_UNDELIVERED,
          "cancelled",
          {
            failureReason: `Withdrawn before delivery: ${reason}`,
            leaseOwner: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
          },
          now,
        );
      if (row.response_requested !== 1) return true;
      // Read in this transaction: the answer's closed status cannot change.
      const from: PeerPromptStatus[] = answerLost(row)
        ? ["replied"]
        : OPEN_REQUEST_STATUSES;
      return !transitionInTxn(
        db,
        id,
        from,
        "withdrawn",
        { withdrawReason: reason },
        now,
      );
    });
    if (closed.length > 0) throw new PeerPromptRequestClosedError(closed);
    db.exec("COMMIT");
    return ids.map((id) => map(getRow(id)!));
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * What a sender may still withdraw: its undelivered prompts (a `dispatching`
 * one included, so the caller can say it is being delivered), its delivered
 * requests still open and unexpired, and the unexpired ones whose answer was
 * lost before admission. Served by `peer_prompts_sender_idx`.
 */
function withdrawableFrom(
  senderSessionId: string,
  now = Date.now(),
): PeerPromptRecord[] {
  const open = OPEN_REQUEST_STATUSES.map(() => "?").join(", ");
  return (
    getDb()
      .prepare(
        `SELECT * FROM peer_prompts
          WHERE sender_session_id = ?
            AND (status IN ('held', 'queued', 'retryable_failed', 'dispatching')
              OR (response_requested = 1
                AND (expires_at_ms IS NULL OR expires_at_ms > ?)
                AND (status IN (${open})
                  OR (status = 'replied' AND ${LOST_ANSWER_SQL}))))
          ORDER BY queue_seq`,
      )
      .all(
        senderSessionId,
        now,
        ...(OPEN_REQUEST_STATUSES as never[]),
      ) as unknown as Row[]
  ).map(map);
}

/**
 * Whether the sender may still withdraw this row now: the same rule as
 * {@link withdrawableFrom}, minus a row being dispatched (refused until it
 * lands). Projected on the sender's card, so the UI never derives it from the
 * displayed state.
 */
function isWithdrawable(id: string, now = Date.now()): boolean {
  const row = getRow(id);
  if (!row) return false;
  if (WITHDRAWABLE_UNDELIVERED.includes(row.status)) return true;
  if (row.response_requested !== 1) return false;
  if (row.expires_at_ms !== null && row.expires_at_ms <= now) return false;
  return OPEN_REQUEST_STATUSES.includes(row.status) || answerLost(row);
}

/* ------------------------------- reads ----------------------------------- */

const getById = (id: string): PeerPromptRecord | undefined => {
  const row = getRow(id);
  return row ? map(row) : undefined;
};

/** Distinct recipient ids that currently have queued messages (for startup drain). */
function queuedRecipientIds(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT DISTINCT recipient_session_id FROM peer_prompts WHERE status = 'queued'",
      )
      .all() as { recipient_session_id: string }[]
  ).map((r) => r.recipient_session_id);
}

/**
 * Distinct recipient ids with peer prompts still on their way in: waiting for
 * a slot (`held`), queued, mid-delivery (`dispatching`), or waiting out a retry
 * backoff (`retryable_failed`). The session list's `queuedWork` — a reply still being
 * delivered is coming without a poke, so a quiet tree is not stalled on it.
 */
function pendingDeliveryRecipientIds(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT DISTINCT recipient_session_id FROM peer_prompts WHERE status IN ('held', 'queued', 'dispatching', 'retryable_failed')",
      )
      .all() as { recipient_session_id: string }[]
  ).map((r) => r.recipient_session_id);
}

const OWING_NOTICE_WHERE =
  "status = 'interrupted' AND interruption_kind IN ('restart', 'failure')" +
  " AND response_requested = 1 AND sender_notified_at_ms IS NULL";

/**
 * The rows that still owe their sender a "this never finished" notice: a reply
 * was requested, the delivered turn was interrupted (restart or provider
 * failure), and nobody has been told yet. Ordered oldest-first so one notice
 * reads as a timeline.
 */
function interruptedOwingSenderNotice(
  senderSessionId?: string,
): PeerPromptRecord[] {
  const rows = senderSessionId
    ? (getDb()
        .prepare(
          `SELECT * FROM peer_prompts WHERE ${OWING_NOTICE_WHERE} AND sender_session_id = ? ORDER BY created_at_ms`,
        )
        .all(senderSessionId) as unknown as Row[])
    : (getDb()
        .prepare(
          `SELECT * FROM peer_prompts WHERE ${OWING_NOTICE_WHERE} ORDER BY created_at_ms`,
        )
        .all() as unknown as Row[]);
  return rows.map(map);
}

/**
 * Rows addressed to a recipient that a failure there leaves unanswered: in its
 * current turn (`admitted`/`acknowledged`) or answered by no reply yet
 * (`awaiting_response`). Served by the recipient FIFO index.
 */
function openForRecipient(recipientSessionId: string): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM peer_prompts
          WHERE recipient_session_id = ?
            AND status IN ('admitted', 'acknowledged', 'awaiting_response')
          ORDER BY queue_seq`,
      )
      .all(recipientSessionId) as unknown as Row[]
  ).map(map);
}

/**
 * The open requests addressed to a session, oldest first: what it may answer
 * with `inReplyTo` or settle. Served by the recipient FIFO index.
 */
function openRequestsTo(
  recipientSessionId: string,
  now = Date.now(),
): PeerPromptRecord[] {
  const statuses = OPEN_REQUEST_STATUSES.map(() => "?").join(", ");
  return (
    getDb()
      .prepare(
        `SELECT * FROM peer_prompts
          WHERE recipient_session_id = ? AND status IN (${statuses})
            AND response_requested = 1
            AND (expires_at_ms IS NULL OR expires_at_ms > ?)
          ORDER BY queue_seq`,
      )
      .all(
        recipientSessionId,
        ...(OPEN_REQUEST_STATUSES as never[]),
        now,
      ) as unknown as Row[]
  ).map(map);
}

/**
 * An open request a reminder may name: still awaiting its answer, unexpired,
 * from a user session that is neither archived nor deleted. A stopped turn's
 * request stays remindable; only the session's current hold pauses it.
 */
const REMINDABLE_WHERE = `p.status = 'awaiting_response' AND p.response_requested = 1
    AND (p.expires_at_ms IS NULL OR p.expires_at_ms > ?)
    AND EXISTS (
      SELECT 1 FROM session_index s
       WHERE s.id = p.sender_session_id AND s.scope = 'user'
         AND s.archived_at_ms IS NULL AND s.deleted_at_ms IS NULL
    )`;

/**
 * The requests addressed to a session that are due an idle-edge reminder:
 * remindable and reminded fewer than `limit` times, oldest first. Served by
 * the recipient FIFO index.
 */
function dueReminderRequests(
  recipientSessionId: string,
  limit: number,
  now = Date.now(),
): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT p.* FROM peer_prompts p
          WHERE p.recipient_session_id = ? AND ${REMINDABLE_WHERE}
            AND p.reminder_count < ?
          ORDER BY p.queue_seq`,
      )
      .all(recipientSessionId, now, limit) as unknown as Row[]
  ).map(map);
}

/** One more reminder turn named each of these requests. One transaction. */
function markReminded(ids: readonly string[]): void {
  if (ids.length === 0) return;
  inDbTransaction(() => {
    const db = getDb();
    const stmt = db.prepare(
      "UPDATE peer_prompts SET reminder_count = reminder_count + 1 WHERE id = ?",
    );
    for (const id of ids) {
      stmt.run(id);
      const row = getRow(id);
      if (row) touchRequestRows(db, row, false);
    }
  });
}

/**
 * For every session, the requesters still waiting on it after their last
 * reminder (remindable requests reminded `limit` times or more), each with the
 * ids of those requests, newest first. Requesters newest first. One read for
 * the whole session list.
 */
function remindersExhaustedByRecipient(
  limit: number,
  now = Date.now(),
): Map<string, Map<string, string[]>> {
  const rows = getDb()
    .prepare(
      `SELECT p.id, p.recipient_session_id, p.sender_session_id
         FROM peer_prompts p
        WHERE ${REMINDABLE_WHERE} AND p.reminder_count >= ?
        ORDER BY p.recipient_session_id, p.queue_seq DESC`,
    )
    .all(now, limit) as {
    id: string;
    recipient_session_id: string;
    sender_session_id: string;
  }[];
  const byRecipient = new Map<string, Map<string, string[]>>();
  for (const row of rows) {
    let requesters = byRecipient.get(row.recipient_session_id);
    if (!requesters)
      byRecipient.set(row.recipient_session_id, (requesters = new Map()));
    const ids = requesters.get(row.sender_session_id);
    if (ids) ids.push(row.id);
    else requesters.set(row.sender_session_id, [row.id]);
  }
  return byRecipient;
}

/** The requests one message answered, oldest first (`peer_prompts_replied_by_idx`). */
function listRepliedBy(messageId: string): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE replied_by_message_id = ? ORDER BY queue_seq",
      )
      .all(messageId) as unknown as Row[]
  ).map(map);
}

/** The newest row exchanged between two sessions, in either direction. */
function latestBetween(
  aSessionId: string,
  bSessionId: string,
): PeerPromptRecord | undefined {
  const stmt = getDb().prepare(
    `SELECT * FROM peer_prompts
      WHERE recipient_session_id = ? AND sender_session_id = ?
      ORDER BY queue_seq DESC LIMIT 1`,
  );
  const rows = [
    stmt.get(aSessionId, bSessionId) as Row | undefined,
    stmt.get(bSessionId, aSessionId) as Row | undefined,
  ].filter((r): r is Row => r !== undefined);
  const newest = rows.reduce<Row | undefined>(
    (a, b) => (a === undefined || b.queue_seq > a.queue_seq ? b : a),
    undefined,
  );
  return newest ? map(newest) : undefined;
}

/** Every sender with at least one row owing a notice, so boot can reach cold ones. */
function senderIdsOwingNotice(): string[] {
  return (
    getDb()
      .prepare(
        `SELECT DISTINCT sender_session_id FROM peer_prompts WHERE ${OWING_NOTICE_WHERE}`,
      )
      .all() as { sender_session_id: string }[]
  ).map((r) => r.sender_session_id);
}

/**
 * Record that the sender has been told, exactly once and durably. Written only
 * after the notice turn is accepted, so a crash mid-notice re-notifies rather
 * than swallowing the only warning the sender was ever going to get.
 */
function markSenderNotified(ids: readonly string[], now = Date.now()): void {
  if (ids.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    "UPDATE peer_prompts SET sender_notified_at_ms = ? WHERE id = ? AND sender_notified_at_ms IS NULL",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of ids) stmt.run(now, id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function listPendingForRecipient(
  recipientSessionId: string,
): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE recipient_session_id = ? AND status = 'queued' ORDER BY queue_seq",
      )
      .all(recipientSessionId) as unknown as Row[]
  ).map(map);
}

/** Every row not delivered to the recipient yet, in delivery order: held, waiting, retrying, or being dispatched. */
function listUndeliveredForRecipient(
  recipientSessionId: string,
): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE recipient_session_id = ? AND status IN ('held', 'queued', 'retryable_failed', 'dispatching') ORDER BY queue_seq",
      )
      .all(recipientSessionId) as unknown as Row[]
  ).map(map);
}

/**
 * Statuses in which one sender's message to a recipient is a turn that has been
 * accepted but has not finished: waiting in the queue, being dispatched, or
 * running. `completed`/`awaiting_response` are post-turn bookkeeping, and
 * `retryable_failed` is not running now — its retry re-enters as `queued`.
 */
export const UNFINISHED_TURN_STATUSES: readonly PeerPromptStatus[] = [
  "queued",
  "dispatching",
  "admitted",
  "acknowledged",
];

/**
 * How many turns this sender has queued or running in that recipient right
 * now, for the direct concurrency cap ([Task-595](pa://task/595)): a freshly
 * created child's runtime does not read as `running` until its queued prompt
 * is actually picked up, and a budget that cannot see the queue would let a
 * second batch claim the same slots during that window.
 *
 * What cannot run yet is left out: a `held` row never counts, nor does a
 * `queued` one behind a held opening prompt (the drain claims nothing past
 * it). Dispatching, admitted and acknowledged rows always count: their turn is
 * under way.
 */
function activeTurnCount(
  senderSessionId: string,
  recipientSessionId: string,
): number {
  const placeholders = UNFINISHED_TURN_STATUSES.map(() => "?").join(", ");
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM peer_prompts
        WHERE sender_session_id = ? AND recipient_session_id = ?
          AND status IN (${placeholders})
          AND NOT (status = 'queued' AND EXISTS (
            SELECT 1 FROM peer_prompts h
             WHERE h.recipient_session_id = peer_prompts.recipient_session_id
               AND h.status = 'held' AND h.queue_seq < peer_prompts.queue_seq))`,
    )
    .get(senderSessionId, recipientSessionId, ...UNFINISHED_TURN_STATUSES) as {
    n: number;
  };
  return row?.n ?? 0;
}

/**
 * Replies this sender explicitly asked for and has not received or abandoned.
 *
 * This is the coordinator's durable "more peer work is still coming" fact.
 * It includes queued/running delivery and retryable failures as well as a turn
 * that finished and is awaiting its answer. Terminal rows hold no future reply.
 */
function outstandingResponseRequestCount(senderSessionId: string): number {
  const terminal = TERMINAL_STATUSES.map(() => "?").join(", ");
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM peer_prompts
       WHERE sender_session_id = ? AND response_requested = 1
         AND status NOT IN (${terminal})`,
    )
    .get(senderSessionId, ...TERMINAL_STATUSES) as { n: number };
  return row?.n ?? 0;
}

/** The read behind {@link outstandingRepliesBySender}; exported for its plan test. */
export const OUTSTANDING_REPLIES_SQL = `
  WITH owed AS (
    SELECT id, sender_session_id, recipient_session_id, chain_id, queue_seq
      FROM peer_prompts
     WHERE status = 'awaiting_response' AND response_requested = 1
       AND (expires_at_ms IS NULL OR expires_at_ms > ?)
    UNION ALL
    SELECT o.id, o.sender_session_id, o.recipient_session_id, o.chain_id,
           o.queue_seq
      FROM peer_prompts a
      CROSS JOIN peer_prompts o ON o.replied_by_message_id = a.id
     WHERE a.status IN ('cancelled', 'failed') AND a.accepted_at_ms IS NULL
       AND o.status = 'replied' AND o.response_requested = 1
       AND (o.expires_at_ms IS NULL OR o.expires_at_ms > ?)
  )
  SELECT o.id, o.sender_session_id, o.recipient_session_id
    FROM owed o
   WHERE NOT EXISTS (
           SELECT 1 FROM peer_prompts r
            WHERE r.recipient_session_id = o.sender_session_id
              AND r.sender_session_id = o.recipient_session_id
              AND r.queue_seq > o.queue_seq
              AND (r.accepted_at_ms IS NOT NULL OR r.status = 'interrupted')
         )
     AND NOT EXISTS (
           SELECT 1 FROM peer_prompts f
            CROSS JOIN peer_prompts r
            WHERE f.sender_session_id = o.recipient_session_id
              AND f.queue_seq > o.queue_seq
              AND (f.accepted_at_ms IS NOT NULL OR f.status = 'interrupted')
              AND r.recipient_session_id = o.sender_session_id
              AND r.sender_session_id = f.recipient_session_id
              AND r.chain_id = f.chain_id
              AND r.queue_seq > f.queue_seq
              AND (r.accepted_at_ms IS NOT NULL OR r.status = 'interrupted')
         )
   ORDER BY o.sender_session_id, o.recipient_session_id, o.queue_seq DESC`;

/**
 * For every sender, the peers that still OWE it a reply: a `responseRequested`
 * prompt whose turn ended without the answer (`awaiting_response`) — the
 * session list's "who still owes whom" fact, which a quiet tree reads as
 * stalled. One read, so the list rebuild pays it once, not per row.
 *
 * A request marked `replied` whose correlated reply never reached the
 * sender — cancelled or failed before admission — is still owed: `replied`
 * is written when the reply is QUEUED, not when it lands. It keeps the
 * request's own deadline: past `expires_at_ms` it owes nothing, as an
 * `awaiting_response` row would have expired — and an `awaiting_response`
 * row past its deadline owes nothing either, between its deadline and the
 * (daily) sweep that marks it expired. That half starts
 * from the few lost replies (`CROSS JOIN` keeps SQLite from driving it from
 * every replied row instead) and follows the back-link index.
 *
 * Two kinds of open row do NOT count:
 * - one still being delivered or retried (`queued` … `retryable_failed`):
 *   delivery is work in progress, not a stall;
 * - one effectively answered without being marked: a reply closes exactly
 *   one request by strict correlation, so a report forwarded through a third
 *   peer, or an answer after the sender re-asked, leaves the original row
 *   open. A LATER prompt that REACHED the sender (durably admitted, or
 *   recovered at boot as `interrupted` after reaching its log — a report
 *   cancelled or failed before delivery answers nothing) counts as the
 *   answer when it came from the owed peer, or from a session the owed peer
 *   handed the work to since the request (a delivered handoff), on that
 *   HANDOFF's chain. The handoff's chain, not the request's: a user prompt
 *   to the coordinator or the owed peer closes their chains, so the handoff
 *   and the report that follows it travel on a fresh one. And only from a
 *   session the owed peer sent to: peers spawned in one turn share a chain,
 *   and one reviewer's reply must not answer for the reviewer beside it that
 *   never talked to it.
 *
 * Each question is its own NOT EXISTS, each answered by index seeks: the
 * owed peer's own word by (recipient, sender, queue_seq) from
 * `0065_peer_prompt_reply_lookup.sql`, the forwarded one by the owed peer's
 * later sends (`peer_prompts_sender_idx`) and then (recipient, chain,
 * queue_seq) from 0065 — whose header overstates the gain, since the sender
 * and chain indexes already existed. The lost-reply half follows
 * `0066_peer_prompt_replied_by_index.sql`; `peerPromptStore.test.ts` pins the
 * plan.
 *
 * Not modelled: a forward whose report travels on a different chain than the
 * handoff that carried the work (the user prompted the forwarding peer in
 * between, closing its chains), a forward of two or more hops (owed peer → X
 * → Y → sender), and a sender that releases a peer with a plain message
 * ("stand down") — each stays owed until the user settles or archives that
 * peer, or the request expires (`RESPONSE_TTL_MS`, 30 days). The other way
 * round, any delivered message from the owed peer counts as a handoff: once it
 * asked a sibling something on their shared chain, the sibling's own report
 * clears it too — the same traffic as a real forward, so SQL cannot tell them
 * apart, and the tree reads as done though the owed peer never answered.
 */
function outstandingRepliesBySender(now = Date.now()): Map<string, string[]> {
  const bySender = new Map<string, string[]>();
  for (const [sender, owed] of outstandingReplyRequestsBySender(now))
    bySender.set(sender, [...owed.keys()]);
  return bySender;
}

/**
 * The same read with the requests themselves: for every sender, each peer
 * that owes it a reply and the ids of the requests it owes, newest first.
 * What lets the user close a request from the owed-reply indicator.
 */
function outstandingReplyRequestsBySender(
  now = Date.now(),
): Map<string, Map<string, string[]>> {
  const rows = getDb().prepare(OUTSTANDING_REPLIES_SQL).all(now, now) as {
    id: string;
    sender_session_id: string;
    recipient_session_id: string;
  }[];
  const bySender = new Map<string, Map<string, string[]>>();
  for (const row of rows) {
    let owed = bySender.get(row.sender_session_id);
    if (!owed) bySender.set(row.sender_session_id, (owed = new Map()));
    const ids = owed.get(row.recipient_session_id);
    if (ids) ids.push(row.id);
    else owed.set(row.recipient_session_id, [row.id]);
  }
  return bySender;
}

function listByConversation(conversationId: string): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE conversation_id = ? ORDER BY queue_seq",
      )
      .all(conversationId) as unknown as Row[]
  ).map(map);
}

function listByChain(chainId: string): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE chain_id = ? ORDER BY queue_seq",
      )
      .all(chainId) as unknown as Row[]
  ).map(map);
}

function listByParticipant(sessionId: string, limit = 50): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE sender_session_id = ? OR recipient_session_id = ? ORDER BY queue_seq DESC LIMIT ?",
      )
      .all(sessionId, sessionId, limit) as unknown as Row[]
  ).map(map);
}

/** One other session's peer prompts with a participant, counted. */
interface PeerPromptPeerCounts {
  peerSessionId: string;
  sent: number;
  received: number;
  /** The newest message between the two. */
  last: PeerPromptRecord;
  /** The newest message between the two that failed, if any. */
  lastFailure?: PeerPromptRecord;
}

/**
 * Every session a participant exchanged peer prompts with, counted — over the
 * whole table, not a recent window: one grouped scan, then the newest (and
 * newest failed) message per peer. Most recent peer first.
 */
function summarizeByParticipant(sessionId: string): PeerPromptPeerCounts[] {
  const db = getDb();
  const groups = db
    .prepare(
      `SELECT CASE WHEN sender_session_id = ? THEN recipient_session_id ELSE sender_session_id END AS peer,
              SUM(sender_session_id = ?) AS sent,
              SUM(recipient_session_id = ?) AS received,
              MAX(queue_seq) AS last_seq,
              MAX(CASE WHEN failure_reason IS NOT NULL THEN queue_seq END) AS failure_seq
         FROM peer_prompts
        WHERE sender_session_id = ? OR recipient_session_id = ?
        GROUP BY peer
        ORDER BY last_seq DESC`,
    )
    .all(sessionId, sessionId, sessionId, sessionId, sessionId) as Array<{
    peer: string;
    sent: number;
    received: number;
    last_seq: number;
    failure_seq: number | null;
  }>;
  const bySeq = db.prepare(
    `SELECT * FROM peer_prompts
      WHERE queue_seq = ?
        AND ((sender_session_id = ? AND recipient_session_id = ?)
          OR (sender_session_id = ? AND recipient_session_id = ?))
      LIMIT 1`,
  );
  const at = (peer: string, seq: number): PeerPromptRecord | undefined => {
    const row = bySeq.get(seq, sessionId, peer, peer, sessionId) as unknown as
      Row | undefined;
    return row ? map(row) : undefined;
  };
  return groups.flatMap((group) => {
    const last = at(group.peer, group.last_seq);
    if (!last) return [];
    const lastFailure =
      group.failure_seq === null
        ? undefined
        : at(group.peer, group.failure_seq);
    return [
      {
        peerSessionId: group.peer,
        sent: group.sent,
        received: group.received,
        last,
        ...(lastFailure ? { lastFailure } : {}),
      },
    ];
  });
}

/**
 * EVERY member of one delivered batch for this recipient, regardless of any
 * bounded/paginated window — used to compute a batch's aggregate card state
 * from its COMPLETE membership rather than whatever subset a history page or
 * broadcast happens to have in hand. Matches by `batch_head_id` (set on every
 * member including the head) OR `id` (so the head row still matches even if,
 * in a narrow crash window, its own `batch_head_id` has not yet been set).
 */
function listByBatchHead(
  recipientSessionId: string,
  headId: string,
): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM peer_prompts WHERE recipient_session_id = ? AND (batch_head_id = ? OR id = ?) ORDER BY queue_seq ASC",
      )
      .all(recipientSessionId, headId, headId) as unknown as Row[]
  ).map(map);
}

/**
 * Unreplied `responseRequested` messages FROM `fromSessionId` TO `toSessionId`
 * used by Task-90 auto-correlation. Newest first.
 */
function unrepliedRequestsBetween(
  fromSessionId: string,
  toSessionId: string,
): PeerPromptRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM peer_prompts
      WHERE sender_session_id = ? AND recipient_session_id = ? AND response_requested = 1
        AND status IN ('admitted','acknowledged','completed','awaiting_response')
      ORDER BY queue_seq DESC`,
      )
      .all(fromSessionId, toSessionId) as unknown as Row[]
  ).map(map);
}

/* --------------------------- recovery/retention -------------------------- */

/**
 * Read-only: every row currently leased (`dispatching`). The caller (Task 88
 * boot recovery) reconciles each against the recipient canonical log BEFORE
 * deciding its fate — see {@link applyRecoveryDecisions}, which is the only
 * function that actually moves these rows, so the decision and the write are
 * never split across two separate commits.
 */
function listDispatching(): PeerPromptRecord[] {
  return (
    getDb()
      .prepare("SELECT * FROM peer_prompts WHERE status = 'dispatching'")
      .all() as unknown as Row[]
  ).map(map);
}

export interface PeerPromptRecoveryDecision {
  id: string;
  toStatus: "queued" | "interrupted";
  /** Restore the durable batch grouping fact in the SAME transaction as the status write. */
  batchHeadId?: string;
}

/**
 * Apply a full boot-recovery plan for currently-`dispatching` rows in ONE
 * transaction: every row moves DIRECTLY from `dispatching` to its final
 * decided status (never through an intermediate `queued` commit for a row
 * that is decided `interrupted`), and any accompanying `batch_head_id`
 * restoration lands in the SAME transaction. A two-phase commit (`dispatching`
 * -> `queued` always, THEN separately maybe -> `interrupted`) would leave a
 * durably-committed "queued but already canonically admitted" state after a
 * crash between those two commits — a state neither this function nor
 * `recoverStrandedAdmitted` would ever re-scan on a later boot, and that
 * ordinary drain/retry logic could misinterpret as never having been
 * delivered. Returns the affected records so the caller can broadcast.
 */
function applyRecoveryDecisions(
  decisions: PeerPromptRecoveryDecision[],
  failureReason: string,
  kind: PeerPromptInterruptionKind,
  now = Date.now(),
): PeerPromptRecord[] {
  if (decisions.length === 0) return [];
  const db = getDb();
  const setBatchHead = db.prepare(
    "UPDATE peer_prompts SET batch_head_id = ? WHERE id = ?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    const applied: PeerPromptRecord[] = [];
    for (const d of decisions) {
      // A reserved row may have reached its provider: it is never put back
      // to be sent again, whatever the caller decided.
      if (d.toStatus === "queued" && getRow(d.id)?.reserved_at_ms != null)
        continue;
      if (d.batchHeadId) setBatchHead.run(d.batchHeadId, d.id);
      const patch: TransitionPatch =
        d.toStatus === "interrupted"
          ? {
              failureReason,
              interruptionKind: kind,
              leaseOwner: null,
              leaseExpiresAt: null,
            }
          : { leaseOwner: null, leaseExpiresAt: null };
      if (transitionInTxn(db, d.id, ["dispatching"], d.toStatus, patch, now))
        applied.push(map(getRow(d.id)!));
    }
    db.exec("COMMIT");
    return applied;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Boot recovery (Task 88): a row already `admitted`/`acknowledged` when the
 * process died was durably delivered to the recipient's canonical log, so
 * re-queuing it would re-inject a second visible prompt — the crash window
 * this closes is strictly AFTER admission and BEFORE run completion. Every
 * such row unconditionally becomes `interrupted` (never re-checked against
 * the log; admission is a fact recorded in `status`, not something to
 * re-derive), through the same audited `transitionInTxn` path as every other
 * lifecycle change.
 */
function recoverStrandedAdmitted(
  reason: string,
  kind: PeerPromptInterruptionKind,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        "SELECT id FROM peer_prompts WHERE status IN ('admitted', 'acknowledged')",
      )
      .all() as { id: string }[];
    const recovered: PeerPromptRecord[] = [];
    for (const r of rows) {
      if (
        transitionInTxn(
          db,
          r.id,
          ["admitted", "acknowledged"],
          "interrupted",
          {
            failureReason: reason,
            interruptionKind: kind,
            leaseOwner: null,
            leaseExpiresAt: null,
          },
          now,
        )
      ) {
        recovered.push(map(getRow(r.id)!));
      }
    }
    db.exec("COMMIT");
    return recovered;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Requeue every `retryable_failed` row whose backoff has elapsed, so the normal
 * FIFO claim/drain path picks it up again. This is the ONLY path back from
 * `retryable_failed`; without it those rows are a permanent dead end.
 */
function requeueDueRetries(now = Date.now()): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        "SELECT * FROM peer_prompts WHERE status = 'retryable_failed' AND next_attempt_at_ms IS NOT NULL AND next_attempt_at_ms <= ?",
      )
      .all(now) as unknown as Row[];
    const requeued: PeerPromptRecord[] = [];
    for (const r of rows) {
      if (
        transitionInTxn(
          db,
          r.id,
          ["retryable_failed"],
          "queued",
          { leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null },
          now,
        )
      ) {
        requeued.push(map(getRow(r.id)!));
      }
    }
    db.exec("COMMIT");
    return requeued;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Requeue only leases that have expired (periodic sweep). */
function requeueExpiredLeases(now = Date.now()): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        "SELECT id FROM peer_prompts WHERE status = 'dispatching' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms < ?",
      )
      .all(now) as { id: string }[];
    const requeued: PeerPromptRecord[] = [];
    for (const r of rows) {
      if (
        transitionInTxn(
          db,
          r.id,
          ["dispatching"],
          "queued",
          { leaseOwner: null, leaseExpiresAt: null },
          now,
        )
      ) {
        requeued.push(map(getRow(r.id)!));
      }
    }
    db.exec("COMMIT");
    return requeued;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Expire unresolved response expectations older than the cutoff (Task 89). Returns the affected records so callers can broadcast. */
function expireUnresolved(
  cutoffMs: number,
  now = Date.now(),
): PeerPromptRecord[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        "SELECT id FROM peer_prompts WHERE status = 'awaiting_response' AND expires_at_ms IS NOT NULL AND expires_at_ms < ?",
      )
      .all(cutoffMs) as { id: string }[];
    const expired: PeerPromptRecord[] = [];
    for (const r of rows) {
      if (
        transitionInTxn(db, r.id, ["awaiting_response"], "expired", {}, now)
      ) {
        expired.push(map(getRow(r.id)!));
      }
    }
    db.exec("COMMIT");
    return expired;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Prune terminal rows last updated before the cutoff. */
function pruneTerminal(cutoffMs: number): number {
  const placeholders = TERMINAL_STATUSES.map(() => "?").join(", ");
  const where = `status IN (${placeholders}) AND updated_at_ms < ?`;
  const params = [...TERMINAL_STATUSES, cutoffMs] as never[];
  return inDbTransaction(() => {
    const db = getDb();
    // Read before the delete: a pruned row can be the lost reply that kept a
    // request owed, or the later message that answered one, so the
    // participants of both stop reading it.
    const rows = db
      .prepare(
        `SELECT id, sender_session_id, recipient_session_id FROM peer_prompts WHERE ${where}`,
      )
      .all(...params) as Pick<
      Row,
      "id" | "sender_session_id" | "recipient_session_id"
    >[];
    // Reuse the transition fan-out BEFORE deletion: both lost replies and
    // requesters waiting on a pruned handoff's sender depend on these rows.
    for (const row of rows) touchRequestRows(db, row, false);
    const pruned = Number(
      db.prepare(`DELETE FROM peer_prompts WHERE ${where}`).run(...params)
        .changes,
    );
    return pruned;
  });
}

export const peerPromptStore = {
  // chains
  createChain,
  getChain,
  reserveHop,
  addParticipant,
  participantsOf,
  chainsForSession,
  closeChainsForSession,
  // writes / transitions
  enqueue,
  enqueueRouted,
  recordHopRefusal,
  hopRefusalsBySender,
  transition,
  claimNext,
  claimBatch,
  claimOne,
  releaseToQueue,
  returnHeldToQueue,
  markAdmitted,
  markAcknowledged,
  markDeliveryBatch,
  markCompleted,
  markStopped,
  reserveAdmission,
  recordAdmission,
  markReplied,
  markSettled,
  withdrawFromSender,
  withdrawableFrom,
  isWithdrawable,
  markInterrupted,
  interruptAsTold,
  markRetryable,
  markFailed,
  markExpired,
  cancelPending,
  cancelOne,
  allocateQueueSeq,
  promoteHeld,
  refuseHeld,
  cancelHeldInvolving,
  cancelHeldTo,
  markSenderNotified,
  markReminded,
  // reads
  getById,
  queuedRecipientIds,
  pendingDeliveryRecipientIds,
  interruptedOwingSenderNotice,
  openForRecipient,
  openRequestsTo,
  dueReminderRequests,
  remindersExhaustedByRecipient,
  listRepliedBy,
  latestBetween,
  senderIdsOwingNotice,
  listPendingForRecipient,
  listUndeliveredForRecipient,
  heldFrom,
  heldQueue,
  heldSenderIds,
  activeTurnCount,
  outstandingResponseRequestCount,
  outstandingRepliesBySender,
  outstandingReplyRequestsBySender,
  listByConversation,
  listByChain,
  listByParticipant,
  summarizeByParticipant,
  listByBatchHead,
  unrepliedRequestsBetween,
  // recovery / retention
  listDispatching,
  applyRecoveryDecisions,
  recoverStrandedAdmitted,
  requeueExpiredLeases,
  requeueDueRetries,
  expireUnresolved,
  pruneTerminal,
};
