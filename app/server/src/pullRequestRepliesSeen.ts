/**
 * Which replies to you you have READ, per pull request and account
 * (`docs/pull-requests.md#replies-to-you`).
 *
 * "Read" is stored against the provider HEAD you saw the replies beside and
 * the exact reply ids — never a time. A reply id not in the record, or a head
 * other than the recorded one, is unread again. Nothing here reads a clock to
 * decide what is read; `at` only orders records for the size bound.
 *
 * A sibling of the follow store (`pullRequestFollows.ts`), not a field of it:
 * the follow file's format and its migration rules stay untouched, and a
 * damaged or newer read-state file can never take follows down with it. It is
 * user state, so it is handled the same way: a missing file is empty; an
 * unreadable one is read-only and retried; a damaged one is copied aside
 * before its readable records are rewritten (read-only if the copy fails); a
 * newer format is left untouched and read-only. Never a crash, never a wipe.
 *
 * Records end when the follow of that pull request is RETIRED (confirmed merged
 * or closed) and by the size bound: at most {@link MAX_RECORDS} records of at
 * most {@link MAX_IDS} ids each, the least recently marked dropped first.
 */
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  PullRequestInventoryItem,
  PullRequestReplyPart,
} from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import { errorText } from "./errors.ts";
import type {
  ReadReplyPart,
  ReadViewerReplies,
} from "./githubViewerReplies.ts";
import { createPrivateJsonFile, readTextIfPresent } from "./privateJsonFile.ts";
import {
  followKey,
  viewerFor,
  type FollowViewer,
  type PullRequestFollowIdentity,
} from "./pullRequestFollows.ts";

const SEEN_PATH = join(DATA_DIR, "pull-requests", "replies-seen.json");
const STORE_VERSION = 1;
const seenFile = createPrivateJsonFile(SEEN_PATH, "pull request read replies", {
  privateDirectory: "create",
});

/** Records kept; the least recently marked go first. */
const MAX_RECORDS = 500;
/**
 * Ids kept per record; the earliest marked go first. Above what one read can
 * find on a pull request (30 threads × 20 comments + 30 comments), so marking
 * everything found on a head — listed and unlisted — always fits.
 */
const MAX_IDS = 700;
/** Longest reply id accepted (GitHub node ids are ~30 characters). */
export const MAX_REPLY_ID_LENGTH = 200;

const GIT_OID = /^[0-9a-f]{40}$/;

/** One account's read replies on one pull request. */
export interface RepliesSeenRecord extends PullRequestFollowIdentity {
  /** Lowercased provider login. */
  account: string;
  /** Lowercased 40-hex head the replies were read beside. */
  headSha: string;
  ids: string[];
  /** When last marked: orders records for the size bound only. */
  at: number;
}

interface SeenState {
  records: Map<string, RepliesSeenRecord>;
  /** Why the file may not be written; memory still serves this process. */
  readOnly?: string;
}

let memory: SeenState | undefined;

function recordKey(
  identity: PullRequestFollowIdentity,
  account: string,
): string {
  return JSON.stringify([followKey(identity), account]);
}

/* --------------------------------- reading -------------------------------- */

function load(): SeenState {
  if (memory) return memory;
  let text: string | undefined;
  try {
    text = readTextIfPresent(SEEN_PATH);
  } catch (err) {
    // Unreadable is not absent: not cached, so the next use tries again.
    console.warn(
      "[pull-requests] read replies unreadable; marking read is off:",
      errorText(err),
    );
    return { records: new Map(), readOnly: "unreadable" };
  }
  if (text === undefined) return (memory = { records: new Map() });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return (memory = quarantined({ records: new Map() }, "not JSON"));
  }
  const value =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const version = value?.["version"];
  if (typeof version === "number" && version > STORE_VERSION) {
    console.warn(
      `[pull-requests] read replies are format ${version}, newer than ${STORE_VERSION}; marking read is off.`,
    );
    return (memory = { records: new Map(), readOnly: "newer-format" });
  }
  if (!value || version !== STORE_VERSION || !Array.isArray(value["seen"]))
    return (memory = quarantined({ records: new Map() }, "unknown format"));
  const state: SeenState = { records: new Map() };
  let dropped = 0;
  for (const raw of value["seen"]) {
    const record = normalizeRecord(raw);
    if (record) state.records.set(recordKey(record, record.account), record);
    else dropped += 1;
  }
  if (dropped > 0)
    return (memory = quarantined(state, `${dropped} unreadable entries`));
  return (memory = state);
}

/** Copy the damaged bytes aside, then keep what was readable. */
function quarantined(state: SeenState, why: string): SeenState {
  const aside = `${SEEN_PATH}.corrupt-${Date.now()}`;
  try {
    copyFileSync(SEEN_PATH, aside);
    console.warn(
      `[pull-requests] read replies were damaged (${why}); kept a copy at ${aside}.`,
    );
    persist(state);
    return state;
  } catch (err) {
    console.warn(
      `[pull-requests] read replies were damaged (${why}) and could not be copied aside; marking read is off:`,
      errorText(err),
    );
    return { ...state, readOnly: "unpreserved-corrupt-file" };
  }
}

function normalizeRecord(value: unknown): RepliesSeenRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const { projectId, provider, repositoryKey, number, account, headSha, at } =
    raw;
  if (typeof projectId !== "string" || !projectId) return undefined;
  if (provider !== "github" && provider !== "forgejo") return undefined;
  if (typeof repositoryKey !== "string" || !repositoryKey.includes("/"))
    return undefined;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0)
    return undefined;
  if (typeof account !== "string" || !account) return undefined;
  if (typeof headSha !== "string" || !GIT_OID.test(headSha)) return undefined;
  if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
  if (!Array.isArray(raw["ids"])) return undefined;
  const ids = raw["ids"].filter(
    (id): id is string =>
      typeof id === "string" &&
      id.length > 0 &&
      id.length <= MAX_REPLY_ID_LENGTH,
  );
  if (ids.length !== raw["ids"].length) return undefined;
  return {
    projectId,
    provider,
    repositoryKey: repositoryKey.toLowerCase(),
    number,
    account: account.toLowerCase(),
    headSha,
    ids: [...new Set(ids)].slice(-MAX_IDS),
    at,
  };
}

/* --------------------------------- writing -------------------------------- */

/** Write `records`; `false` when the store is read-only or the write failed. */
function persist(state: SeenState, records = state.records): boolean {
  if (state.readOnly) return false;
  try {
    seenFile.write({ version: STORE_VERSION, seen: [...records.values()] });
    return true;
  } catch (err) {
    console.warn(
      "[pull-requests] failed to persist read replies:",
      errorText(err),
    );
    return false;
  }
}

/* ----------------------------------- API ---------------------------------- */

/**
 * Mark `ids` read for `viewer` beside `headSha`. On the recorded head the ids
 * join the record; on another head they REPLACE it, since every reply is
 * unread again on a new head. `false` = nothing recorded: no proven account
 * (`viewer` null, or a provider without accounts), a read-only store, or a
 * failed write — memory changes only once the file holds the change, so what
 * this process serves never claims a mark the next start would not.
 */
export function markRepliesSeen(
  identity: PullRequestFollowIdentity,
  viewer: FollowViewer,
  headSha: string,
  ids: string[],
  now = Date.now(),
): boolean {
  if (typeof viewer !== "string" || !viewer) return false;
  const head = headSha.toLowerCase();
  if (!GIT_OID.test(head)) return false;
  const state = load();
  if (state.readOnly) return false;
  const account = viewer.toLowerCase();
  const key = recordKey(identity, account);
  const records = new Map(state.records);
  const kept = records.get(key);
  const fresh = new Set(ids);
  // Marked again counts as marked now: the size bound drops the oldest marks.
  const base =
    kept && kept.headSha === head
      ? kept.ids.filter((id) => !fresh.has(id))
      : [];
  records.delete(key);
  records.set(key, {
    projectId: identity.projectId,
    provider: identity.provider,
    repositoryKey: identity.repositoryKey.toLowerCase(),
    number: identity.number,
    account,
    headSha: head,
    ids: [...new Set([...base, ...ids])].slice(-MAX_IDS),
    at: now,
  });
  if (records.size > MAX_RECORDS) {
    const oldest = [...records.entries()]
      .sort(([, a], [, b]) => a.at - b.at)
      .slice(0, records.size - MAX_RECORDS);
    for (const [drop] of oldest) records.delete(drop);
  }
  if (!persist(state, records)) return false;
  state.records = records;
  return true;
}

/**
 * The follows of these pull requests were retired (confirmed merged or
 * closed): their read state goes too, every account's.
 */
export function forgetRepliesSeen(
  identities: PullRequestFollowIdentity[],
): void {
  if (!identities.length) return;
  const ended = new Set(identities.map(followKey));
  const state = load();
  let changed = false;
  for (const [key, record] of state.records)
    if (ended.has(followKey(record))) {
      state.records.delete(key);
      changed = true;
    }
  if (changed) persist(state);
}

/** Is this reply read, by `record`, on the pull request's head `headSha`? */
function replySeen(
  record: Pick<RepliesSeenRecord, "headSha" | "ids"> | undefined,
  headSha: string,
  id: string,
): boolean {
  if (!record) return false;
  return record.headSha === headSha.toLowerCase() && record.ids.includes(id);
}

/**
 * The replies found over the cap on `item`, by id, for the account `viewer`
 * on the head `headSha` — what "Mark as read" on the detail page marks beside
 * the listed ids it names. Empty unless the stored evidence was read for that
 * account and the pull request still stands on that head: never another
 * head's or another account's ids.
 */
export function unlistedReplyIds(
  item: PullRequestInventoryItem | undefined,
  viewer: FollowViewer,
  headSha: string,
): string[] {
  const evidence = item?.viewerReplies as ReadViewerReplies | undefined;
  if (
    !evidence ||
    typeof viewer !== "string" ||
    evidence.login.toLowerCase() !== viewer.toLowerCase() ||
    item?.headSha?.toLowerCase() !== headSha.toLowerCase()
  )
    return [];
  return [
    ...(evidence.threads.unlistedIds ?? []),
    ...(evidence.comments.unlistedIds ?? []),
  ];
}

/**
 * Serve reply evidence only to the account it was read for, and say which
 * replies that account has read. Evidence naming another login, or served
 * while no login is proven (`loginFor` → null) or on a provider without
 * accounts, is dropped to unknown — the binding `bindGithubViewerReviews`
 * applies to your reviews. So is evidence on an item whose head is unknown:
 * "read" is stored against a head, so nothing could be shown as read, and
 * replies you already read would be served as unread. Items that need no
 * change keep their identity.
 *
 * The replies found over the cap travel as ids on the snapshot only: `count`
 * is served as the listed ones plus the unlisted ones NOT read on this head,
 * and the ids are stripped. A reply you read that newer ones pushed off the
 * list therefore stops counting as new.
 */
export function bindViewerReplies(
  items: PullRequestInventoryItem[],
  loginFor: (owner: string, repo: string) => string | null,
): PullRequestInventoryItem[] {
  if (!items.some((item) => item.viewerReplies)) return items;
  const { records } = load();
  return items.map((item) => {
    // The snapshot's evidence, with the unlisted ids the wire never carries.
    const evidence = item.viewerReplies as ReadViewerReplies | undefined;
    if (!evidence) return item;
    const viewer = viewerFor(item.provider, item.repositoryKey, loginFor);
    const headSha = item.headSha;
    if (
      typeof viewer !== "string" ||
      evidence.login.toLowerCase() !== viewer ||
      !headSha
    ) {
      const { viewerReplies: _dropped, ...rest } = item;
      return rest;
    }
    const record = records.get(recordKey(item, viewer));
    const mark = (stored: ReadReplyPart): PullRequestReplyPart => {
      const { unlistedIds, ...part } = stored;
      const unread = (unlistedIds ?? []).filter(
        (id) => !replySeen(record, headSha, id),
      ).length;
      return {
        ...part,
        replies: part.replies.map((reply) => {
          const { seen: _stored, ...rest } = reply;
          return replySeen(record, headSha, reply.id)
            ? { ...rest, seen: true as const }
            : rest;
        }),
        count: part.replies.length + unread,
      };
    };
    return {
      ...item,
      viewerReplies: {
        ...evidence,
        threads: mark(evidence.threads),
        comments: mark(evidence.comments),
      },
    };
  });
}

/** Test seam: forget memory and remove the file. */
export function resetRepliesSeenForTests(): void {
  memory = undefined;
  rmSync(SEEN_PATH, { force: true });
}

/** Test seam: forget memory so the next read loads the file again. */
export function unloadRepliesSeenForTests(): void {
  memory = undefined;
}

/** Test seam: the file's path, for corrupt and versioned fixtures. */
export function repliesSeenPathForTests(): string {
  return SEEN_PATH;
}

/** Test seam: every record, every account's. */
export function listRepliesSeenForTests(): RepliesSeenRecord[] {
  return [...load().records.values()];
}
