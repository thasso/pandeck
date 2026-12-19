/**
 * The durable half of the one-click review start (`docs/pull-requests.md`,
 * "Start review", Storage). One row per pull request identity and head; every
 * write is one change set, so each touched job reaches the
 * `pullRequestReviewJobs` topic as an event after commit and never as a list.
 *
 * Transitions are compare-and-set on the state a step expects to find: a step
 * that lost its job to a restart recovery or a retry writes nothing.
 */
import { randomUUID } from "node:crypto";
import type {
  AgentType,
  GitHostingProviderKind,
  Harness,
  StateDigestEntry,
  ThinkingLevel,
} from "@assistant/shared";
import type {
  PullRequestReviewJob,
  PullRequestReviewJobState,
} from "@assistant/shared/pullRequestReviewJobs";
import { withChangeSet, type StateTopicWrites } from "./changeSet.ts";
import { getDb } from "./index.ts";

/**
 * The version of `detail_json`'s shape. A row of another version is not read
 * as this one: it is reported unreadable and left for a migration.
 */
export const REVIEW_JOB_FORMAT_VERSION = 1;

/** Settled jobs older than this are dropped at boot. */
export const REVIEW_JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** The most jobs kept; the oldest settled ones go first. */
const MAX_JOBS = 200;

/**
 * The runtime a job was created with, pinned in `selection_json`: the saved
 * review defaults as they stood at the press. Every retry, resume and restart
 * recovery runs on THIS, never on the defaults as they stand later, so the
 * engine (and with it whose id a session takes) cannot change under a job
 * that already reserved an id or attempted a creation.
 */
export interface ReviewJobSelection {
  harness: Harness;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  credentialProfileId?: string;
  agentType: AgentType;
  /** An agent definition; empty for a plain session. */
  agent: string;
  /** The prompt template; empty for the built-in one. */
  promptTemplate: string;
}

/** Version 1 of `detail_json`. */
interface ReviewJobDetailV1 {
  title: string;
  /** The pull request's web URL, named in the review prompt. */
  url: string;
  /** The engine the session was attempted on, once an attempt began. */
  harness?: Harness;
  reason?: string;
  retryable: boolean;
  worktreeId?: string;
  /** The prompt reached the session's log: the job is done. */
  promptAppended?: boolean;
  /**
   * The Task the session was started with, derived once before creation, so
   * a resumed session gets the same link and context a fresh one would.
   */
  attachTaskId?: string;
  /**
   * The pinned runtime can no longer run (its engine is off, its account is
   * gone). Not retryable; Start review starts the job over on the current
   * defaults, which is safe because nothing was created.
   */
  runtimeUnusable?: boolean;
  /**
   * `session_id` names a session that exists (its engine said so). Without
   * it the column holds only the id reserved for a creation that has not
   * reported back, which the wire never shows.
   */
  sessionExists?: boolean;
}

/**
 * A job as the server holds it: the wire summary plus its start markers.
 * `sessionId` is a session that EXISTS; it alone reaches the wire.
 */
export interface ReviewJobRecord extends PullRequestReviewJob {
  /**
   * The id reserved before creation for an engine that takes ours (Claude),
   * until the engine reports the session exists. Server-only: a retry creates
   * under it again, so it can never become a second session.
   */
  reservedSessionId?: string;
  /**
   * When the engine was asked to create the session. With neither id beside
   * it, an engine that mints its own id may have created a session this job
   * never learned of.
   */
  sessionAttemptedAt?: number;
  promptAppended: boolean;
  url: string;
  harness?: Harness;
  /** The runtime pinned at creation ({@link ReviewJobSelection}). */
  selection: ReviewJobSelection;
  attachTaskId?: string;
  runtimeUnusable: boolean;
}

interface Row {
  id: string;
  project_id: string;
  provider: string;
  repository_key: string;
  number: number;
  head_sha: string;
  state: PullRequestReviewJobState;
  revision: number;
  format_version: number;
  session_id: string | null;
  session_attempted_at_ms: number | null;
  selection_json: string;
  created_at_ms: number;
  updated_at_ms: number;
  detail_json: string;
}

const writes: StateTopicWrites = {
  topic: "pullRequestReviewJobs",
  sequence: "pull_request_review_job_revision",
  stamp: (ids, revision) => {
    const update = getDb().prepare(
      "UPDATE pull_request_review_jobs SET revision = ? WHERE id = ?",
    );
    for (const id of ids) update.run(revision, id);
  },
};

function recordOf(row: Row): ReviewJobRecord | undefined {
  if (row.format_version !== REVIEW_JOB_FORMAT_VERSION) {
    console.warn(
      `[review-jobs] job ${row.id} has format version ${row.format_version}, not ${REVIEW_JOB_FORMAT_VERSION}; it is not read.`,
    );
    return undefined;
  }
  const detail = JSON.parse(row.detail_json) as ReviewJobDetailV1;
  return {
    id: row.id,
    projectId: row.project_id,
    provider: row.provider as GitHostingProviderKind,
    repositoryKey: row.repository_key,
    number: row.number,
    headSha: row.head_sha,
    title: detail.title,
    state: row.state,
    ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
    retryable: detail.retryable,
    ...(row.session_id !== null
      ? detail.sessionExists === true
        ? { sessionId: row.session_id }
        : { reservedSessionId: row.session_id }
      : {}),
    ...(detail.worktreeId !== undefined
      ? { worktreeId: detail.worktreeId }
      : {}),
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
    ...(row.session_attempted_at_ms !== null
      ? { sessionAttemptedAt: row.session_attempted_at_ms }
      : {}),
    promptAppended: detail.promptAppended === true,
    url: detail.url,
    ...(detail.harness !== undefined ? { harness: detail.harness } : {}),
    selection: JSON.parse(row.selection_json) as ReviewJobSelection,
    ...(detail.attachTaskId !== undefined
      ? { attachTaskId: detail.attachTaskId }
      : {}),
    runtimeUnusable: detail.runtimeUnusable === true,
  };
}

/** The wire projection: the start markers stay on the server. */
function summaryOf(record: ReviewJobRecord): PullRequestReviewJob {
  const {
    reservedSessionId: _reserved,
    sessionAttemptedAt: _attempted,
    promptAppended: _appended,
    url: _url,
    harness: _harness,
    selection: _selection,
    attachTaskId: _task,
    runtimeUnusable: _unusable,
    ...summary
  } = record;
  return summary;
}

function readRow(id: string): Row | undefined {
  return getDb()
    .prepare("SELECT * FROM pull_request_review_jobs WHERE id = ?")
    .get(id) as Row | undefined;
}

function get(id: string): ReviewJobRecord | undefined {
  const row = readRow(id);
  return row && recordOf(row);
}

function all(): ReviewJobRecord[] {
  return (
    getDb()
      .prepare(
        "SELECT * FROM pull_request_review_jobs ORDER BY created_at_ms DESC, id",
      )
      .all() as unknown as Row[]
  ).flatMap((row) => {
    const record = recordOf(row);
    return record ? [record] : [];
  });
}

/** The job for this pull request and head, whatever its state. */
function forHead(input: {
  projectId: string;
  provider: GitHostingProviderKind;
  repositoryKey: string;
  number: number;
  headSha: string;
}): ReviewJobRecord | undefined {
  const row = getDb()
    .prepare(
      `SELECT * FROM pull_request_review_jobs
        WHERE project_id = ? AND provider = ? AND repository_key = ?
          AND number = ? AND head_sha = ?`,
    )
    .get(
      input.projectId,
      input.provider,
      input.repositoryKey,
      input.number,
      input.headSha,
    ) as Row | undefined;
  return row && recordOf(row);
}

/**
 * The job for this pull request and head: the existing one (a second press,
 * deduplicated), or a new `queued` job. One transaction, so two presses
 * racing each other find one row.
 */
function findOrCreate(input: {
  projectId: string;
  provider: GitHostingProviderKind;
  repositoryKey: string;
  number: number;
  headSha: string;
  title: string;
  url: string;
  selection: ReviewJobSelection;
  now: number;
}): { job: ReviewJobRecord; created: boolean } {
  return withChangeSet((changes) => {
    const existing = forHead(input);
    if (existing) return { job: existing, created: false };
    const id = randomUUID();
    const detail: ReviewJobDetailV1 = {
      title: input.title,
      url: input.url,
      retryable: true,
    };
    getDb()
      .prepare(
        `INSERT INTO pull_request_review_jobs (
          id, project_id, provider, repository_key, number, head_sha, state,
          format_version, selection_json, created_at_ms, updated_at_ms,
          detail_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.provider,
        input.repositoryKey,
        input.number,
        input.headSha,
        REVIEW_JOB_FORMAT_VERSION,
        JSON.stringify(input.selection),
        input.now,
        input.now,
        JSON.stringify(detail),
      );
    changes.touch(writes, [id]);
    return { job: get(id)!, created: true };
  });
}

/** What a transition may change. `null` clears a field. */
export interface ReviewJobPatch {
  state?: PullRequestReviewJobState;
  reason?: string | null;
  retryable?: boolean;
  worktreeId?: string;
  /**
   * The id of a session that exists. `null` forgets the job's id (existing
   * or reserved) once it provably holds no session, with its attempt marker.
   */
  sessionId?: string | null;
  /** Reserve our own id for a creation (an engine that takes it). */
  reserveSessionId?: string;
  sessionAttemptedAt?: number;
  harness?: Harness;
  promptAppended?: boolean;
  /** The Task derived for the session; `null` forgets it. */
  attachTaskId?: string | null;
  runtimeUnusable?: boolean;
  /**
   * Pin another runtime: only Start review's restart of a job that provably
   * created nothing, together with `sessionId: null`.
   */
  selection?: ReviewJobSelection;
}

/**
 * Apply `patch` iff the job is in one of `from`. Returns the job as written,
 * or undefined when it was not in a state this step expected (it lost the job
 * to a retry, a recovery or another step) — then nothing is written.
 *
 * A session id, once written, is never replaced: a second one would be the
 * second session this record exists to prevent.
 */
function transition(
  id: string,
  from: readonly PullRequestReviewJobState[],
  patch: ReviewJobPatch,
  now = Date.now(),
): ReviewJobRecord | undefined {
  return withChangeSet((changes) => {
    const row = readRow(id);
    if (!row || !from.includes(row.state)) return undefined;
    const record = recordOf(row);
    if (!record) return undefined;
    const named = record.sessionId ?? record.reservedSessionId;
    for (const next of [patch.sessionId, patch.reserveSessionId])
      if (typeof next === "string" && named !== undefined && next !== named)
        throw new Error(`Review job ${id} already names session ${named}.`);
    const detail: ReviewJobDetailV1 = {
      title: record.title,
      url: record.url,
      retryable: patch.retryable ?? record.retryable,
    };
    const forget = patch.sessionId === null;
    const harness = forget ? patch.harness : (record.harness ?? patch.harness);
    if (harness !== undefined) detail.harness = harness;
    const reason =
      patch.reason === null ? undefined : (patch.reason ?? record.reason);
    if (reason !== undefined) detail.reason = reason;
    const worktreeId = patch.worktreeId ?? record.worktreeId;
    if (worktreeId !== undefined) detail.worktreeId = worktreeId;
    if (patch.promptAppended ?? record.promptAppended)
      detail.promptAppended = true;
    const attachTaskId =
      patch.attachTaskId === null
        ? undefined
        : (patch.attachTaskId ?? record.attachTaskId);
    if (attachTaskId !== undefined) detail.attachTaskId = attachTaskId;
    if (patch.runtimeUnusable ?? record.runtimeUnusable)
      detail.runtimeUnusable = true;
    if (patch.selection && !forget)
      throw new Error(
        `Review job ${id} may pin another runtime only while forgetting its session.`,
      );
    if (
      !forget &&
      (typeof patch.sessionId === "string" || record.sessionId !== undefined)
    )
      detail.sessionExists = true;
    getDb()
      .prepare(
        `UPDATE pull_request_review_jobs
            SET state = ?, session_id = ?, session_attempted_at_ms = ?,
                selection_json = ?, updated_at_ms = ?, detail_json = ?
          WHERE id = ?`,
      )
      .run(
        patch.state ?? row.state,
        forget
          ? null
          : (patch.sessionId ?? patch.reserveSessionId ?? row.session_id),
        forget
          ? (patch.sessionAttemptedAt ?? null)
          : (row.session_attempted_at_ms ?? patch.sessionAttemptedAt ?? null),
        patch.selection ? JSON.stringify(patch.selection) : row.selection_json,
        now,
        JSON.stringify(detail),
        id,
      );
    changes.touch(writes, [id]);
    return get(id);
  });
}

/**
 * Boot housekeeping, before any client subscribes: drop settled jobs past
 * retention and the oldest settled ones beyond the cap. A deleted row emits no
 * event, which is why this runs only while nobody holds the topic.
 */
function pruneAtBoot(now = Date.now()): number {
  const db = getDb();
  const settled = "state IN ('started', 'refused', 'failed')";
  let removed = Number(
    db
      .prepare(
        `DELETE FROM pull_request_review_jobs WHERE ${settled} AND updated_at_ms < ?`,
      )
      .run(now - REVIEW_JOB_RETENTION_MS).changes,
  );
  removed += Number(
    db
      .prepare(
        `DELETE FROM pull_request_review_jobs WHERE id IN (
           SELECT id FROM pull_request_review_jobs WHERE ${settled}
            ORDER BY updated_at_ms DESC LIMIT -1 OFFSET ?)`,
      )
      .run(MAX_JOBS).changes,
  );
  return removed;
}

function revisionsFor(
  ids: readonly string[],
): Map<string, { revision: number; live: boolean }> {
  const read = getDb().prepare(
    "SELECT revision FROM pull_request_review_jobs WHERE id = ?",
  );
  const out = new Map<string, { revision: number; live: boolean }>();
  for (const id of ids) {
    const row = read.get(id) as { revision: number } | undefined;
    if (row) out.set(id, { revision: row.revision, live: true });
  }
  return out;
}

function summary(id: string): PullRequestReviewJob | undefined {
  const record = get(id);
  return record && summaryOf(record);
}

function list(): PullRequestReviewJob[] {
  return all().map(summaryOf);
}

function digest(): StateDigestEntry[] {
  return getDb()
    .prepare("SELECT id, revision FROM pull_request_review_jobs ORDER BY id")
    .all() as unknown as StateDigestEntry[];
}

export const pullRequestReviewJobStore = {
  get,
  all,
  forHead,
  findOrCreate,
  transition,
  pruneAtBoot,
  revisionsFor,
  summary,
  list,
  digest,
};
