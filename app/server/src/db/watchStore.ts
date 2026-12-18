import { randomUUID } from "node:crypto";
import {
  watchHasPendingMatch,
  type GithubCiOutcome,
  type GithubCiWatchSource,
  type GithubPullRequestWatchSource,
  type JiraWatchSource,
  type SlackThreadWatchSource,
  type WatchDetail,
  type WatchHistoryEntry,
  type WatchMatchBatch,
  type WatchSummary,
} from "@assistant/shared/watches";
import type { StateDigestEntry } from "@assistant/shared";
import {
  compareSlackWatchTs,
  slackWatchTsAtMs,
  type SlackWatchBinding,
} from "../slackWatchContract.ts";
import { withChangeSet, type StateTopicWrites } from "./changeSet.ts";
import { getDb } from "./index.ts";

export const WATCH_INTERVAL_MS = 3 * 60_000;

export interface JiraWatchCursor {
  createdAtMs: number;
  // Missing only for a wall-clock starting point; excludes that millisecond.
  commentId?: string;
}

type SlackWatchCursor = { ts: string };
/** The last pull request state a GitHub Watch proved; merged is final. */
export type GithubWatchCursor = { prState: "open" | "closed" | "merged" };
/**
 * The last CI outcome a GitHub CI Watch proved, and the exact commit it was
 * seen at: the observation, never the pull request's head now.
 */
export type GithubCiWatchCursor = { sha: string; outcome: GithubCiOutcome };
export type WatchCursor =
  JiraWatchCursor | SlackWatchCursor | GithubWatchCursor | GithubCiWatchCursor;
type DefinitionSettings = Pick<
  WatchSummary,
  "name" | "frequency" | "expiresAtMs"
> & {
  reaction: { kind: "promptSession"; prompt: string };
};

export type JiraWatchDefinition = DefinitionSettings & {
  source: JiraWatchSource;
  authority: { mode: "local" | "gateway"; accountId: string };
};

export type SlackWatchDefinition = DefinitionSettings & {
  source: SlackThreadWatchSource;
  authority: SlackWatchBinding;
};

/**
 * The route and numeric account proven at creation, and the pull request's
 * GitHub node ID: private, never in a summary, detail or approval card.
 */
export type GithubWatchDefinition = DefinitionSettings & {
  source: GithubPullRequestWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
};

type GithubWatchAuthority = {
  route: "local-pat" | "gateway-app" | "gateway-pat";
  accountId: number;
  login: string;
};

/**
 * Like {@link GithubWatchDefinition}, plus GitHub's numeric repository ID
 * proven at creation. Only a Watch following a pull request pins its node
 * ID; a pinned commit has no pull request. Private, like the rest.
 */
export type GithubCiWatchDefinition = DefinitionSettings & {
  source: GithubCiWatchSource;
  authority: GithubWatchAuthority;
  repositoryId: number;
  pullRequestNodeId?: string;
};

export type WatchDefinition =
  | JiraWatchDefinition
  | SlackWatchDefinition
  | GithubWatchDefinition
  | GithubCiWatchDefinition;

type Progress = Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery" | "endedBy"
> & {
  cursor: WatchCursor;
  failures?: number;
  deliveryRetryAtMs?: number;
  /** Last use of a Slack read opportunity by this match, not its retry deadline. */
  slackDeliveryUsedAtMs?: number;
  /** Keep this timed-out backlog separate until it completes a check. */
  scanIndependently?: true;
  /** Slack retry planning only, never evidence of coverage or a continuation. */
  slackRetryThrough?: string;
};

export interface WatchRecord {
  id: string;
  sessionId: string;
  state: WatchSummary["state"];
  /** The `watches` topic revision; every write moves it, so it is also the CAS. */
  revision: number;
  generation: number;
  /** User edits of the definition. */
  version: number;
  nextCheckAtMs: number;
  definition: WatchDefinition;
  progress: Progress;
}

export type JiraWatchRecord = WatchRecord & {
  definition: JiraWatchDefinition;
  progress: Progress & { cursor: JiraWatchCursor };
};

export type SlackWatchRecord = WatchRecord & {
  definition: SlackWatchDefinition;
  progress: Progress & { cursor: SlackWatchCursor };
};

export type GithubWatchRecord = WatchRecord & {
  definition: GithubWatchDefinition;
  progress: Progress & { cursor: GithubWatchCursor };
};

export type GithubCiWatchRecord = WatchRecord & {
  definition: GithubCiWatchDefinition;
  progress: Progress & { cursor: GithubCiWatchCursor };
};

export function isJiraWatch(row: WatchRecord): row is JiraWatchRecord {
  return (
    row.definition.source.kind === "jiraComment" &&
    "createdAtMs" in row.progress.cursor
  );
}

export function isSlackWatch(row: WatchRecord): row is SlackWatchRecord {
  return (
    row.definition.source.kind === "slackThreadReply" &&
    "ts" in row.progress.cursor
  );
}

export function isGithubWatch(row: WatchRecord): row is GithubWatchRecord {
  return (
    row.definition.source.kind === "githubPullRequestState" &&
    "prState" in row.progress.cursor
  );
}

export function isGithubCiWatch(row: WatchRecord): row is GithubCiWatchRecord {
  return (
    row.definition.source.kind === "githubCi" &&
    "outcome" in row.progress.cursor
  );
}

/** Either kind of GitHub Watch: both poll, hold and deliver on one arm. */
export function isGithubSourceWatch(
  row: WatchRecord,
): row is GithubWatchRecord | GithubCiWatchRecord {
  return isGithubWatch(row) || isGithubCiWatch(row);
}

interface Row {
  id: string;
  session_id: string;
  state: WatchRecord["state"];
  revision: number;
  generation: number;
  version: number;
  next_check_at_ms: number;
  definition_json: string;
  progress_json: string;
}

const MAX_WATCHES = 200;
const MAX_PER_SESSION = 20;
const MAX_HISTORY = 20;
const TOMBSTONE_MS = 30 * 24 * 60 * 60_000;
const LIVE = "deleted_at_ms IS NULL";

/** The `watches` topic's revisions, stamped only through a change set. */
const watchTopicWrites: StateTopicWrites = {
  topic: "watches",
  sequence: "watch_revision",
  stamp: (ids, revision) => {
    const update = getDb().prepare(
      "UPDATE session_watches SET revision = ? WHERE id = ?",
    );
    for (const id of ids) update.run(revision, id);
  },
};

/** One write transaction whose touched Watches reach the topic after commit. */
function write<T>(fn: (touched: Set<string>) => T): T {
  return withChangeSet((changes) => {
    const touched = new Set<string>();
    const value = fn(touched);
    changes.touch(watchTopicWrites, [...touched]);
    return value;
  });
}

export class WatchCapacityError extends Error {}

function record(row: Row): WatchRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    revision: row.revision,
    generation: row.generation,
    version: row.version,
    nextCheckAtMs: row.next_check_at_ms,
    definition: JSON.parse(row.definition_json) as WatchDefinition,
    progress: JSON.parse(row.progress_json) as Progress,
  };
}

function get(id: string): WatchRecord | undefined {
  const row = getDb()
    .prepare(`SELECT * FROM session_watches WHERE id = ? AND ${LIVE}`)
    .get(id) as Row | undefined;
  return row && record(row);
}

function forSession(sessionId: string): WatchRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM session_watches WHERE session_id = ? AND ${LIVE} ORDER BY rowid`,
    )
    .all(sessionId) as unknown as Row[];
  return rows.map(record);
}

function all(): WatchRecord[] {
  return (
    getDb()
      .prepare(`SELECT * FROM session_watches WHERE ${LIVE} ORDER BY rowid`)
      .all() as unknown as Row[]
  ).map(record);
}

function due(now: number): WatchRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM session_watches WHERE state = 'active' AND ${LIVE} AND next_check_at_ms <= ? ORDER BY next_check_at_ms, rowid`,
      )
      .all(now) as unknown as Row[]
  )
    .map(record)
    .filter((row) => !hasPending(row));
}

function insert(
  sessionId: string,
  definition: WatchDefinition,
  cursor: WatchCursor,
  now: number,
  initial: { nextCheckAtMs: number; progress: Progress } = {
    nextCheckAtMs: now,
    progress: { cursor },
  },
): string {
  return write((touched) => {
    const db = getDb();
    const { total, own } = db
      .prepare(
        `SELECT count(*) AS total, count(CASE WHEN session_id = ? THEN 1 END) AS own FROM session_watches WHERE ${LIVE}`,
      )
      .get(sessionId) as { total: number; own: number };
    if (total >= MAX_WATCHES || own >= MAX_PER_SESSION)
      throw new WatchCapacityError(
        "Watch limit reached. Remove an existing Watch first.",
      );
    const id = randomUUID();
    db.prepare(
      "INSERT INTO session_watches(id, session_id, state, next_check_at_ms, definition_json, progress_json) VALUES (?, ?, 'active', ?, ?, ?)",
    ).run(
      id,
      sessionId,
      initial.nextCheckAtMs,
      JSON.stringify(definition),
      JSON.stringify(initial.progress),
    );
    recordHistory(id, initial.progress);
    touched.add(id);
    return id;
  });
}

function create(
  sessionId: string,
  definition: JiraWatchDefinition,
  cursor: JiraWatchCursor,
  now: number,
): string {
  return insert(sessionId, definition, cursor, now);
}

/** Internal only: the caller must prove the root and live binding at admission. */
function createSlack(
  sessionId: string,
  definition: SlackWatchDefinition,
  requestedAtMs: number,
  now: number,
): string {
  const { threadTs, start } = definition.source;
  const clock = slackWatchTsAtMs(requestedAtMs);
  const ts =
    start.kind === "afterRoot" || compareSlackWatchTs(clock, threadTs) < 0
      ? threadTs
      : clock;
  return insert(sessionId, definition, { ts }, now);
}

/**
 * Internal only: the caller proved the account, the pull request and its
 * state (or the commit's CI outcome) at admission. The baseline is that
 * observation, checked again after one interval; a match owed at creation
 * is pending in the same transaction.
 */
function createGithub(
  sessionId: string,
  definition: GithubWatchDefinition | GithubCiWatchDefinition,
  cursor: GithubWatchCursor | GithubCiWatchCursor,
  now: number,
  nextCheckAtMs: number,
  match?: WatchMatchBatch,
): string {
  return insert(sessionId, definition, cursor, now, {
    nextCheckAtMs,
    progress: {
      cursor,
      lastCheckedAtMs: now,
      ...(match
        ? { lastMatch: match, delivery: { state: "pending", atMs: now } }
        : {}),
    },
  });
}

/** Keep the batch's newest outcome as its history entry, newest 20 kept. */
function recordHistory(id: string, progress: Progress): void {
  const batch = progress.lastMatch;
  if (!batch) return;
  const entry: WatchHistoryEntry = {
    ...batch,
    ...(progress.delivery ? { delivery: progress.delivery } : {}),
  };
  const db = getDb();
  db.prepare(
    `INSERT INTO session_watch_history(watch_id, batch_id, matched_at_ms, entry_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(watch_id, batch_id) DO UPDATE SET entry_json = excluded.entry_json`,
  ).run(id, batch.id, batch.matchedAtMs, JSON.stringify(entry));
  db.prepare(
    `DELETE FROM session_watch_history WHERE watch_id = ? AND batch_id NOT IN (
       SELECT batch_id FROM session_watch_history WHERE watch_id = ?
       ORDER BY matched_at_ms DESC, rowid DESC LIMIT ?)`,
  ).run(id, id, MAX_HISTORY);
}

/**
 * A compare-and-swap of state and progress: a check, delivery or toggle that
 * crossed another write (pause/resume, an edit, expiry or removal) fails.
 */
function save(before: WatchRecord, after: WatchRecord): boolean {
  return write((touched) => {
    const saved =
      getDb()
        .prepare(
          `UPDATE session_watches SET state = ?, generation = ?, next_check_at_ms = ?, progress_json = ? WHERE id = ? AND revision = ? AND ${LIVE}`,
        )
        .run(
          after.state,
          after.generation,
          after.nextCheckAtMs,
          JSON.stringify(after.progress),
          before.id,
          before.revision,
        ).changes === 1;
    if (saved) {
      recordHistory(before.id, after.progress);
      touched.add(before.id);
    }
    return saved;
  });
}

/**
 * A user edit of the definition, by the same compare-and-swap. It moves the
 * generation too, so a delivery read in flight starts again from the edit.
 */
function saveDefinition(
  before: WatchRecord,
  definition: WatchDefinition,
): boolean {
  return write((touched) => {
    const saved =
      getDb()
        .prepare(
          `UPDATE session_watches SET definition_json = ?, version = version + 1, generation = generation + 1 WHERE id = ? AND revision = ? AND ${LIVE}`,
        )
        .run(JSON.stringify(definition), before.id, before.revision).changes ===
      1;
    if (saved) touched.add(before.id);
    return saved;
  });
}

/** Leave tombstones that carry no definition, cursor or history. */
function tombstone(ids: readonly string[], touched: Set<string>): void {
  const db = getDb();
  const mark = db.prepare(
    `UPDATE session_watches SET deleted_at_ms = ?, definition_json = '{}', progress_json = '{}', generation = generation + 1 WHERE id = ? AND ${LIVE}`,
  );
  const history = db.prepare(
    "DELETE FROM session_watch_history WHERE watch_id = ?",
  );
  const now = Date.now();
  for (const id of ids) {
    if (mark.run(now, id).changes === 1) touched.add(id);
    history.run(id);
  }
}

function remove(id: string, sessionId: string): boolean {
  return write((touched) => {
    const row = get(id);
    if (!row || row.sessionId !== sessionId) return false;
    tombstone([id], touched);
    return true;
  });
}

function removeForSession(sessionId: string): void {
  write((touched) =>
    tombstone(
      forSession(sessionId).map((row) => row.id),
      touched,
    ),
  );
}

/** Drop tombstones a client could no longer be holding. */
function purgeTombstones(now: number): void {
  getDb()
    .prepare(
      "DELETE FROM session_watches WHERE deleted_at_ms IS NOT NULL AND deleted_at_ms <= ?",
    )
    .run(now - TOMBSTONE_MS);
}

export function watchExpired(row: WatchRecord, now: number): boolean {
  return (
    row.definition.expiresAtMs !== undefined &&
    row.definition.expiresAtMs <= now
  );
}

/** Clock-aware state, without the poller's transactional expiry write. */
export function effectiveWatchState(
  row: WatchRecord,
  now: number,
): WatchRecord["state"] {
  return (row.state === "active" || row.state === "paused") &&
    watchExpired(row, now)
    ? "expired"
    : row.state;
}

export function hasPending(row: WatchRecord): boolean {
  return watchHasPendingMatch(row.progress);
}

function summaryOf({
  id,
  sessionId,
  state,
  definition,
  progress,
}: WatchRecord): WatchSummary {
  const source = definition.source;
  return {
    id,
    sessionId,
    state,
    name: definition.name,
    source:
      source.kind === "jiraComment"
        ? {
            kind: source.kind,
            site: source.site,
            issueKey: source.issueKey,
            issueId: source.issueId,
          }
        : source.kind === "slackThreadReply"
          ? {
              kind: source.kind,
              channelId: source.channelId,
              threadTs: source.threadTs,
            }
          : source.kind === "githubCi"
            ? source.number !== undefined
              ? { kind: source.kind, repo: source.repo, number: source.number }
              : { kind: source.kind, repo: source.repo, sha: source.sha }
            : { kind: source.kind, repo: source.repo, number: source.number },
    frequency: definition.frequency,
    ...(definition.expiresAtMs === undefined
      ? {}
      : { expiresAtMs: definition.expiresAtMs }),
    ...(progress.lastCheckedAtMs === undefined
      ? {}
      : { lastCheckedAtMs: progress.lastCheckedAtMs }),
    ...(progress.checkError ? { checkError: progress.checkError } : {}),
    ...(progress.lastMatch ? { lastMatch: progress.lastMatch } : {}),
    ...(progress.delivery ? { delivery: progress.delivery } : {}),
    ...(progress.endedBy ? { endedBy: progress.endedBy } : {}),
  };
}

function summary(id: string): WatchSummary | undefined {
  const row = get(id);
  return row && summaryOf(row);
}

function list(): WatchSummary[] {
  return all().map(summaryOf);
}

/** The prompt, filters and bounded history of one live Watch. */
function detail(id: string): WatchDetail | null {
  const row = get(id);
  if (!row) return null;
  const history = (
    getDb()
      .prepare(
        "SELECT entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY matched_at_ms DESC, rowid DESC",
      )
      .all(id) as Array<{ entry_json: string }>
  ).map((entry) => JSON.parse(entry.entry_json) as WatchHistoryEntry);
  const { name, frequency, expiresAtMs, source, reaction } = row.definition;
  return {
    id,
    version: row.version,
    name,
    frequency,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    source,
    prompt: reaction.prompt,
    history,
  };
}

/** `{revision, live}` for exactly these ids, tombstones included (not live). */
function revisionsFor(
  ids: readonly string[],
): Map<string, { revision: number; live: boolean }> {
  const read = getDb().prepare(
    "SELECT revision, deleted_at_ms FROM session_watches WHERE id = ?",
  );
  const out = new Map<string, { revision: number; live: boolean }>();
  for (const id of ids) {
    const row = read.get(id) as
      { revision: number; deleted_at_ms: number | null } | undefined;
    if (row)
      out.set(id, { revision: row.revision, live: row.deleted_at_ms === null });
  }
  return out;
}

function digest(): StateDigestEntry[] {
  return getDb()
    .prepare(
      `SELECT id, revision FROM session_watches WHERE ${LIVE} ORDER BY id`,
    )
    .all() as unknown as StateDigestEntry[];
}

export const watchStore = {
  get,
  all,
  due,
  forSession,
  create,
  createSlack,
  createGithub,
  save,
  saveDefinition,
  remove,
  removeForSession,
  purgeTombstones,
  summary,
  list,
  detail,
  revisionsFor,
  digest,
};
