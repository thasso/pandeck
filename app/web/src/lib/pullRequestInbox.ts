/**
 * Pure shaping for the Pull Requests browser (no React, no fetches): which
 * group a pull request belongs to, how a group is ordered, what the search box
 * matches, and the vocabulary a row and the detail page state CI, review and
 * mergeability in.
 *
 * It exists for the same reason `worktreeInbox.ts` did before it: the
 * interesting rules here are invisible when they are wrong. A row that quietly
 * claims CI passed, a conflict rendered from a provider that has not finished
 * computing one, or a list that reshuffles under the reader because its order
 * was never total, all render perfectly.
 *
 * ONE contract runs through all of it, the same one the wire states: an ABSENT
 * field means UNKNOWN, never a negative answer. `unknown` is a value here, and
 * no branch below may collapse it into "fine".
 */
import type {
  GitHostingProviderKind,
  PullRequestInventoryItem,
  PullRequestReply,
  PullRequestReplyPart,
  PullRequestViewerReview,
  PullRequestViewerReviewEntry,
  SessionListItem,
  TaskSummary,
  WorktreeRecord,
} from "@assistant/shared";
import {
  pullRequestReviewJobInFlight,
  type PullRequestReviewJob,
  type PullRequestReviewJobState,
} from "@assistant/shared/pullRequestReviewJobs";
import type { LoadState } from "./loadState.ts";
import {
  failed,
  idle,
  loading,
  ready,
  refreshing,
  dataOf,
} from "./loadState.ts";

/**
 * The turn groups, in the order they are rendered: whose move it is.
 *
 * `your-turn` leads because somebody is blocked on you; `cleanup` trails
 * because the work is over and only a checkout is left. `other` holds what is
 * NOT counted as yours — team-only requests, drafts, and pull requests whose
 * state is not known (an incomplete read, a last-known follow) — so it is
 * collapsed and quieter, and unknown never reads as done. The ids are stable:
 * they key the sections' headings and the tests.
 */
export type PullRequestGroupId =
  "your-turn" | "their-turn" | "waiting-on-ci" | "done" | "other" | "cleanup";

export interface PullRequestGroupMeta {
  id: PullRequestGroupId;
  title: string;
  /** What the group is, for its empty/assistive wording. */
  description: string;
}

/**
 * Why a pull request is listed — the FILTER vocabulary, no longer the grouping.
 * The ids are the ones stored in browser prefs (`pullRequestShownReasons`)
 * since the list was grouped by them, so a saved filter keeps its meaning.
 */
export type PullRequestReasonFilterId =
  | "needs-review"
  | "following"
  | "yours"
  | "assigned"
  | "team-review"
  | "cleanup";

/** Every reason filter, in panel order. */
export const PULL_REQUEST_REASON_IDS: readonly PullRequestReasonFilterId[] = [
  "needs-review",
  "following",
  "yours",
  "assigned",
  "team-review",
  "cleanup",
];

/** The reason filters' labels, in panel order. */
export const PULL_REQUEST_REASON_FILTERS: readonly {
  id: PullRequestReasonFilterId;
  title: string;
}[] = [
  { id: "needs-review", title: "Review requested" },
  { id: "following", title: "Following" },
  { id: "yours", title: "Yours" },
  { id: "assigned", title: "Assigned to you" },
  { id: "team-review", title: "Team requests" },
  { id: "cleanup", title: "Cleanup" },
];

/** How the list is grouped: by whose turn it is, by project, by when. */
export type PullRequestGroupBy = "turn" | "project" | "date";

export function normalizePullRequestGroupBy(
  value: unknown,
): PullRequestGroupBy {
  if (value === "project" || value === "date") return value;
  // The former "Flat" view was already ordered by date; the former "reason"
  // grouping is the turn grouping now.
  return value === "none" ? "date" : "turn";
}

/** Date bands, newest first; `unknown` (no `updatedAt`) sorts last. */
const DATE_BANDS = [
  { id: "today", title: "Today" },
  { id: "yesterday", title: "Yesterday" },
  { id: "week", title: "This week" },
  { id: "month", title: "This month" },
  { id: "older", title: "Older" },
  { id: "unknown", title: "Date unknown" },
] as const;

type DateBand = (typeof DATE_BANDS)[number]["id"];

/** Which band an update time falls in, against local midnight of `now`. */
function dateBandOf(updatedAt: number | undefined, now: number): DateBand {
  if (updatedAt === undefined) return "unknown";
  const day = 86_400_000;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  if (updatedAt >= today) return "today";
  if (updatedAt >= today - day) return "yesterday";
  if (updatedAt >= today - 6 * day) return "week";
  if (updatedAt >= today - 29 * day) return "month";
  return "older";
}

/** The list's browser-local view: grouping and filters (`Prefs`). */
export interface PullRequestListView {
  groupBy: PullRequestGroupBy;
  /** The one project shown; null = all. */
  projectId: string | null;
  /**
   * Reasons shown: a row stays when ANY of its reasons is shown. All of them
   * = no filter.
   */
  reasons: readonly PullRequestReasonFilterId[];
  hideDrafts: boolean;
}

export const DEFAULT_PULL_REQUEST_VIEW: PullRequestListView = {
  groupBy: "turn",
  projectId: null,
  reasons: PULL_REQUEST_REASON_IDS,
  hideDrafts: false,
};

/**
 * The stored reason filter, read back: `shown` as saved now, else `legacy`, a
 * filter saved before `following` existed (under another key). A legacy
 * filter that showed every reason then shows every reason now — followed pull
 * requests must not vanish from a list the user never narrowed. The legacy key
 * is never written back, so this migration runs once and a later choice to
 * hide Following stays.
 */
export function normalizePullRequestShownReasons(
  shown: unknown,
  legacy?: unknown,
): PullRequestReasonFilterId[] {
  const known = (value: unknown[]) =>
    PULL_REQUEST_REASON_IDS.filter((id) => value.includes(id));
  if (Array.isArray(shown)) return known(shown);
  if (!Array.isArray(legacy)) return [...PULL_REQUEST_REASON_IDS];
  const kept = known(legacy);
  const before = PULL_REQUEST_REASON_IDS.filter((id) => id !== "following");
  return before.every((id) => kept.includes(id))
    ? [...PULL_REQUEST_REASON_IDS]
    : kept;
}

/** Whether the reason filter leaves anything out. */
export function reasonFilterActive(
  reasons: readonly PullRequestReasonFilterId[],
): boolean {
  return PULL_REQUEST_REASON_IDS.some((id) => !reasons.includes(id));
}

/** How many filters narrow the list — the filter button's badge. */
export function pullRequestFilterCount(view: PullRequestListView): number {
  return (
    (view.projectId !== null ? 1 : 0) +
    (reasonFilterActive(view.reasons) ? 1 : 0) +
    (view.hideDrafts ? 1 : 0)
  );
}

export const PULL_REQUEST_GROUPS: readonly PullRequestGroupMeta[] = [
  {
    id: "your-turn",
    title: "Your turn",
    description:
      "Waiting on you: a review asked of you, a reply to you, a head changed since your review, or your own pull request needs action",
  },
  {
    id: "their-turn",
    title: "Their turn",
    description:
      "Waiting on someone else: the author after your review, or reviewers on yours",
  },
  {
    id: "waiting-on-ci",
    title: "Waiting on CI",
    description: "Yours, with only running checks in the way",
  },
  {
    id: "done",
    title: "Done for now",
    description: "You approved this head and nothing changed since",
  },
  {
    id: "other",
    title: "Other",
    description:
      "Team requests, drafts and pull requests whose state is not known — not counted as yours",
  },
  {
    id: "cleanup",
    title: "Needs cleanup",
    description: "Finished upstream, still checked out locally",
  },
];

/**
 * Every reason filter this pull request matches. A terminal pull request is
 * listed for its checkout alone. An open one with none of the reasons the
 * server selects on comes from an older snapshot, which listed it as yours.
 */
export function pullRequestReasonFilters(
  item: PullRequestInventoryItem,
): PullRequestReasonFilterId[] {
  if (item.state !== "open") return ["cleanup"];
  const reasons: PullRequestReasonFilterId[] = [];
  if (item.reviewRequested) reasons.push("needs-review");
  if (item.followed) reasons.push("following");
  if (item.mine) reasons.push("yours");
  if (item.assignedToMe) reasons.push("assigned");
  if (item.teamReviewRequests?.length) reasons.push("team-review");
  return reasons.length > 0 ? reasons : ["yours"];
}

/* -------------------------------- whose turn ------------------------------- */

export type PullRequestTurnKind =
  // your turn
  | "first-request"
  | "re-requested"
  | "requested"
  | "head-changed"
  | "dismissed"
  | "assigned"
  | "address-feedback"
  | "fix-ci"
  | "resolve-conflicts"
  | "replied"
  | "commented"
  // their turn
  | "you-requested-changes"
  | "you-commented"
  | "awaiting-review"
  // waiting on CI
  | "ci-running"
  // done for now
  | "approved"
  // other
  | "team"
  | "draft"
  | "stale"
  | "unknown-review"
  | "unknown-head"
  | "no-longer-requested"
  // cleanup
  | "terminal";

/**
 * Whose move a pull request is, and the ONE line that says why. The row, the
 * group it lands in and the detail page all read this, so they cannot
 * disagree.
 */
export interface PullRequestTurn {
  group: PullRequestGroupId;
  kind: PullRequestTurnKind;
  /** The explanatory line: "Head changed since you requested changes". */
  line: string;
  /**
   * An actionable blocker the line does not already say ("CI failed",
   * "Conflicts", or both) — kept visible on the row as one compact chip.
   */
  blocker?: string;
  /**
   * The row's one real action: start (or reopen) your review, or open the
   * first unseen reply (`reply` says which, and which ids that marks seen).
   */
  action?: PullRequestTurnAction;
  /** For `view-reply`/`view-comment`: where to go and what it marks read. */
  reply?: PullRequestTurnReply;
}

type PullRequestTurnAction = "review" | "view-reply" | "view-comment";

interface PullRequestTurnReply {
  /**
   * The provider link of the FIRST listed unseen reply (oldest); the pull
   * request's own page when every unseen one is unlisted.
   */
  url: string;
  /**
   * Exactly the LISTED unseen ids this turn is about — what its action marks
   * seen. Empty when every unseen one is unlisted: the action then only opens
   * the pull request ("Open on GitHub"); the detail page marks those.
   */
  ids: string[];
}

/** The verdict phrase after "since you …". */
const VERDICT_PHRASE: Record<PullRequestViewerReviewEntry["verdict"], string> =
  {
    "changes-requested": "requested changes",
    approved: "approved",
    commented: "commented",
    dismissed: "reviewed",
  };

/**
 * Same head as a review's commit: `true`/`false` only when the PROVIDER proved
 * both SHAs, else `undefined` — never guessed, and never "new commits": a
 * changed head may be a rewrite.
 */
function onHead(
  item: PullRequestInventoryItem,
  sha: string | undefined,
): boolean | undefined {
  if (!sha || !item.headSha) return undefined;
  return sha.toLowerCase() === item.headSha.toLowerCase();
}

function blockerOf(
  item: PullRequestInventoryItem,
  said: { ci?: boolean; conflicts?: boolean } = {},
): string | undefined {
  const parts: string[] = [];
  if (!said.ci && (item.ci?.state === "failure" || item.ci?.state === "error"))
    parts.push("CI failed");
  if (!said.conflicts && item.mergeable === false) parts.push("Conflicts");
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function turn(
  group: PullRequestGroupId,
  kind: PullRequestTurnKind,
  line: string,
  item: PullRequestInventoryItem,
  extra: {
    action?: PullRequestTurnAction;
    reply?: PullRequestTurnReply;
    said?: { ci?: boolean; conflicts?: boolean };
  } = {},
): PullRequestTurn {
  const blocker = blockerOf(item, extra.said);
  return {
    group,
    kind,
    line,
    ...(blocker ? { blocker } : {}),
    ...(extra.action ? { action: extra.action } : {}),
    ...(extra.reply ? { reply: extra.reply } : {}),
  };
}

/** The served replies the viewer has not marked read, oldest first. */
function unseenOf(part: PullRequestReplyPart | undefined): PullRequestReply[] {
  return part ? part.replies.filter((reply) => !reply.seen) : [];
}

/**
 * Replies the server found but did not list (over the cap) and you have not
 * read on this head: the server counts only those into `count`.
 */
function unlistedOf(part: PullRequestReplyPart | undefined): number {
  return part ? Math.max(0, part.count - part.replies.length) : 0;
}

/**
 * Your turn because somebody answered you (`docs/pull-requests.md#replies-to-you`):
 * an UNSEEN reply in a review thread you took part in, else an unseen
 * top-level comment after your latest review or comment. Unseen means listed
 * and not marked read, or found over the cap, not listed and not read on
 * this head (`count` above the list) — those are proven present, so they keep
 * the turn rather than fall through to done. An incomplete part
 * with nothing unseen is unknown, and seen or unknown evidence claims
 * nothing: the row falls through to the review rules. Reply evidence only
 * ever ADDS this turn; its absence never takes done away.
 */
function replyTurn(item: PullRequestInventoryItem): PullRequestTurn | null {
  const evidence = item.viewerReplies;
  if (!evidence) return null;
  const threads = unseenOf(evidence.threads);
  const threadTotal = threads.length + unlistedOf(evidence.threads);
  const replied = threadTotal > 0;
  const shown = replied ? threads : unseenOf(evidence.comments);
  const total = replied
    ? threadTotal
    : shown.length + unlistedOf(evidence.comments);
  if (total === 0) return null;
  const first = shown[0];
  const who = first ? (first.author ?? "Someone") : "Others";
  const more = total > 1 || !first ? ` · ${total} new` : "";
  return turn(
    "your-turn",
    replied ? "replied" : "commented",
    replied
      ? `${who} replied to your review${more}`
      : `${who} commented${more}`,
    item,
    {
      action: replied ? "view-reply" : "view-comment",
      reply: {
        url: first?.url ?? item.url,
        ids: shown.map((reply) => reply.id),
      },
    },
  );
}

/** One unseen reply as the detail page lists it. */
export interface PullRequestUnseenReply extends PullRequestReply {
  /** `thread`: in a review thread of yours; `comment`: a top-level comment. */
  kind: "thread" | "comment";
}

/**
 * Every listed unseen reply to the viewer, thread replies first, then
 * top-level comments, each oldest first — the detail page's list and what its
 * "Mark as read" marks. `unlisted` counts the unread replies found over the cap
 * and not listed: read on the provider, marked by "Mark as read" too, server
 * side. `incomplete` says
 * the read was partial, so more may exist.
 */
export function pullRequestUnseenReplies(item: PullRequestInventoryItem): {
  replies: PullRequestUnseenReply[];
  unlisted: number;
  incomplete: boolean;
} {
  const evidence = item.viewerReplies;
  if (!evidence) return { replies: [], unlisted: 0, incomplete: false };
  return {
    replies: [
      ...unseenOf(evidence.threads).map((reply) => ({
        ...reply,
        kind: "thread" as const,
      })),
      ...unseenOf(evidence.comments).map((reply) => ({
        ...reply,
        kind: "comment" as const,
      })),
    ],
    unlisted: unlistedOf(evidence.threads) + unlistedOf(evidence.comments),
    incomplete: Boolean(
      evidence.threads.incomplete || evidence.comments.incomplete,
    ),
  };
}

/**
 * Whose turn it is on ONE pull request — the classifier for the groups, the
 * row's line and the detail page.
 *
 * Only what the wire proves counts:
 *  - A direct request with no review of yours is a first request. On GitHub a
 *    submitted review CLEARS your request, so a request beside a proven review
 *    from the same read is a re-request. Elsewhere a request may outlive your
 *    review, so it alone proves nothing and your review decides.
 *  - "Head changed" needs the provider's SHA for both your review and the head.
 *    Your approval counts as done only on THIS head.
 *  - Unknown evidence (a provider without it, an incomplete read, a last-known
 *    follow) lands in `other`, never in a personal group — and never in done.
 */
export function pullRequestTurn(
  item: PullRequestInventoryItem,
  now = Date.now(),
): PullRequestTurn {
  if (item.state !== "open")
    return {
      group: "cleanup",
      kind: "terminal",
      line: `${item.state === "merged" ? "Merged" : "Closed"} · a local worktree still holds it`,
    };
  if (item.stale) {
    const { stale: _stale, ...lastKnown } = item;
    const fresh = pullRequestTurn(lastKnown, now);
    const age = formatAge(Math.max(0, now - item.stale.observedAt));
    return {
      group: "other",
      kind: "stale",
      line: `Last known ${age} · ${fresh.line}`,
    };
  }
  if (item.draft) return turn("other", "draft", "Draft", item);
  if (item.mine) return ownTurn(item);
  return reviewerTurn(item);
}

function ownTurn(item: PullRequestInventoryItem): PullRequestTurn {
  // Only a COUNTED thread is feedback; an absent count stays unknown and
  // decides nothing.
  const threads = item.review?.unresolvedThreads ?? 0;
  if (item.review?.changesRequested || threads > 0)
    return turn(
      "your-turn",
      "address-feedback",
      threads > 0
        ? `Address feedback · ${threads} unresolved thread${threads === 1 ? "" : "s"}`
        : "Address feedback",
      item,
    );
  if (item.ci?.state === "failure" || item.ci?.state === "error")
    return turn("your-turn", "fix-ci", "Fix CI", item, { said: { ci: true } });
  if (item.mergeable === false)
    return turn("your-turn", "resolve-conflicts", "Resolve conflicts", item, {
      said: { conflicts: true },
    });
  if (!item.review)
    return turn("other", "unknown-review", "Review state unknown", item);
  if (item.ci?.state === "pending")
    return turn("waiting-on-ci", "ci-running", "CI running", item);
  return turn("their-turn", "awaiting-review", "Waiting for review", item);
}

function reviewerTurn(item: PullRequestInventoryItem): PullRequestTurn {
  const evidence = item.viewerReview;
  const latest = evidence?.latest;
  const review = { action: "review" as const };
  if (item.reviewRequested) {
    if (latest === null)
      return turn(
        "your-turn",
        "first-request",
        "Review requested",
        item,
        review,
      );
    if (latest === undefined)
      return turn("your-turn", "requested", "Review requested", item, review);
    if (item.provider === "github")
      return turn(
        "your-turn",
        "re-requested",
        "Review requested again",
        item,
        review,
      );
    // A request that may simply have outlived your review: it decides.
  }
  // An explicit request outranks a reply (its Review is the bigger ask); a
  // reply outranks everything else, "head changed" included.
  const replied = replyTurn(item);
  if (replied) return replied;
  if (latest) return reviewedTurn(item, latest, evidence?.standing);
  const team = Boolean(item.teamReviewRequests?.length);
  if (latest === null) {
    if (item.assignedToMe)
      return turn(
        "your-turn",
        "assigned",
        "Assigned to you · not reviewed yet",
        item,
        review,
      );
    if (team) return teamTurn(item);
    return turn(
      "other",
      "no-longer-requested",
      "Your review is no longer requested",
      item,
    );
  }
  if (team && !item.assignedToMe) return teamTurn(item);
  return turn(
    "other",
    "unknown-review",
    item.assignedToMe
      ? "Assigned to you · your review unknown"
      : "Your review unknown",
    item,
  );
}

function teamTurn(item: PullRequestInventoryItem): PullRequestTurn {
  const teams = (item.teamReviewRequests ?? []).map((team) => `@${team}`);
  return turn("other", "team", `Team review · ${teams.join(", ")}`, item);
}

function reviewedTurn(
  item: PullRequestInventoryItem,
  latest: PullRequestViewerReviewEntry,
  standing: PullRequestViewerReview["standing"],
): PullRequestTurn {
  const review = { action: "review" as const };
  const author = item.author ?? "the author";
  // A known opinionated latest review IS the standing one (A1 fills it so).
  const decision =
    standing ?? (latest.verdict !== "commented" ? latest : standing);
  if (decision?.verdict === "dismissed")
    return turn(
      "your-turn",
      "dismissed",
      "Your review was dismissed",
      item,
      review,
    );
  const seen = onHead(item, latest.commitSha);
  if (decision?.verdict === "changes-requested") {
    if (seen === false)
      return turn(
        "your-turn",
        "head-changed",
        "Head changed since you requested changes",
        item,
        review,
      );
    if (seen === true)
      return turn(
        "their-turn",
        "you-requested-changes",
        `You requested changes · waiting for ${author}`,
        item,
      );
    return turn(
      "other",
      "unknown-head",
      "You requested changes · head unknown",
      item,
    );
  }
  if (decision?.verdict === "approved") {
    const approvedHere = onHead(item, decision.commitSha);
    if (approvedHere === false)
      return turn(
        "your-turn",
        "head-changed",
        "Head changed since you approved",
        item,
        review,
      );
    if (approvedHere === true)
      return turn(
        "done",
        "approved",
        item.ci?.state === "pending"
          ? "You approved · CI running"
          : "You approved",
        item,
      );
    return turn("other", "unknown-head", "You approved · head unknown", item);
  }
  // Only a comment of yours is known.
  if (seen === false)
    return turn(
      "your-turn",
      "head-changed",
      `Head changed since you ${VERDICT_PHRASE[latest.verdict]}`,
      item,
      review,
    );
  if (decision === null && seen === true)
    return turn(
      "their-turn",
      "you-commented",
      `You commented · waiting for ${author}`,
      item,
    );
  return turn(
    "other",
    decision === null ? "unknown-head" : "unknown-review",
    decision === null
      ? "You commented · head unknown"
      : "You commented · your decision unknown",
    item,
  );
}

/**
 * The row's ONE action, by what decided it: the turn (`reply` on a reply turn,
 * `review`, else `open`), or the user's own Start review job (`open-session`,
 * `retry`).
 */
type PullRequestRowAction =
  | { kind: "reply"; reply: PullRequestTurnReply }
  | { kind: "review" }
  | { kind: "open" }
  | { kind: "open-session"; sessionId: string }
  | { kind: "retry"; jobId: string };

/** The line's tone: the turn's own, or the job's where one speaks. */
export type PullRequestRowTone = "turn" | "progress" | "success" | "failure";

/**
 * What a list row shows: the group and blocker are always the turn's; the
 * line and the action are the turn's unless a Start review job for the
 * CURRENT head speaks (`docs/pull-requests.md`, "Inbox rows").
 */
export interface PullRequestRowView {
  turn: PullRequestTurn;
  /** The ONE line. */
  line: string;
  /** The line's full text, for its tooltip: a failure's whole reason. */
  title: string;
  tone: PullRequestRowTone;
  /** A job in flight: the line leads with the busy icon. */
  busy: boolean;
  action: PullRequestRowAction;
}

const IN_FLIGHT_LINE: Partial<Record<PullRequestReviewJobState, string>> = {
  queued: "Review queued",
  preparing: "Preparing review checkout",
  starting: "Starting review session",
};

/** A reason's first sentence, without its full stop: the line truncates the rest. */
function shortReason(reason: string | undefined): string | undefined {
  const first = reason
    ?.trim()
    .split(/(?<=[.!?])\s+/)[0]
    ?.replace(/\.$/, "");
  return first || undefined;
}

/**
 * One row of the inbox, from its pull request and that pull request's newest
 * Start review job. A job never moves a row between groups and never hides the
 * blocker; for the current head it replaces the line and the action, a reply
 * turn's included (the job is the newer, local, actionable state; the detail
 * page still lists the replies, and the group stays the turn's):
 *  - in flight: its stage, busy, and Open (the detail page shows progress);
 *  - started: "Review session started", and Open review opens that session;
 *  - refused or failed: "Review failed · reason", and Retry where the server
 *    says a retry may help, else the turn's own action.
 * A job for an older head is history and says nothing here. Neither does any
 * job on a terminal (cleanup) row: a merged or closed pull request's next step
 * is the cleanup, and its detail page still shows the job. A stale row DOES
 * let a job speak: the job is fresh local state, not provider data.
 */
export function pullRequestRow(
  item: PullRequestInventoryItem,
  job?: PullRequestReviewJob,
  now = Date.now(),
): PullRequestRowView {
  const turn = pullRequestTurn(item, now);
  const own: PullRequestRowAction = turn.reply
    ? { kind: "reply", reply: turn.reply }
    : turn.action === "review"
      ? { kind: "review" }
      : { kind: "open" };
  const base: PullRequestRowView = {
    turn,
    line: turn.line,
    title: turn.line,
    tone: "turn",
    busy: false,
    action: own,
  };
  if (
    !job ||
    turn.kind === "terminal" ||
    !item.headSha ||
    job.headSha !== item.headSha.toLowerCase()
  )
    return base;
  if (pullRequestReviewJobInFlight(job.state)) {
    const line = IN_FLIGHT_LINE[job.state] ?? "Review queued";
    return {
      ...base,
      line,
      title: line,
      tone: "progress",
      busy: true,
      action: { kind: "open" },
    };
  }
  if (job.state === "started") {
    const line = "Review session started";
    return {
      ...base,
      line,
      title: line,
      tone: "success",
      // `started` always names its session; without one there is nothing
      // to open but the page.
      action: job.sessionId
        ? { kind: "open-session", sessionId: job.sessionId }
        : { kind: "open" },
    };
  }
  const reason = shortReason(job.reason);
  return {
    ...base,
    line: reason ? `Review failed · ${reason}` : "Review failed",
    title: job.reason ? `Review failed · ${job.reason}` : "Review failed",
    tone: "failure",
    action: job.retryable ? { kind: "retry", jobId: job.id } : own,
  };
}

/** Which turn group a pull request belongs to (`pullRequestTurn`). */
export function classifyPullRequest(
  item: PullRequestInventoryItem,
): PullRequestGroupId {
  return pullRequestTurn(item).group;
}

type PullRequestReasonKind =
  | "review-requested"
  | "author"
  | "assignee"
  | "team-review"
  | "following"
  | "local-worktree";

export interface PullRequestReason {
  kind: PullRequestReasonKind;
  /** The sentence, for the page. */
  label: string;
}

/**
 * EVERY reason this pull request is in your list, strongest first — the
 * answer to "why am I seeing this?", which the detail page states. The list
 * groups by whose turn it is instead (`pullRequestTurn`) and filters by
 * reason (`pullRequestReasonFilters`).
 *
 * Only what the wire states is claimed. A merged or closed pull request has
 * left the open list, so it can no longer say whose it was (`mine` is false
 * there by contract) — its reason is the checkout, and that is all it says.
 */
export function pullRequestReasons(
  item: PullRequestInventoryItem,
): PullRequestReason[] {
  if (item.state !== "open")
    return item.worktreeId
      ? [
          {
            kind: "local-worktree",
            label: `A local worktree still holds ${item.headBranch}`,
          },
        ]
      : [];
  const reasons: PullRequestReason[] = [];
  if (item.reviewRequested)
    reasons.push({
      kind: "review-requested",
      label: "Your review was requested",
    });
  if (item.mine)
    reasons.push({
      kind: "author",
      label: "You opened it",
    });
  if (item.assignedToMe)
    reasons.push({
      kind: "assignee",
      label: "You are assigned",
    });
  const teams = item.teamReviewRequests ?? [];
  if (teams.length > 0)
    reasons.push({
      kind: "team-review",
      label: `Review requested from ${teams.length === 1 ? "your team" : "your teams"} ${teams.map((team) => `@${team}`).join(", ")}`,
    });
  // The follow is a reason only where nothing else is: a pull request still
  // asked of you does not need a second badge saying you follow it.
  if (item.followed && reasons.length === 0)
    reasons.push({
      kind: "following",
      label: item.followed.reasons.includes("reviewed")
        ? "You reviewed it — followed until it is merged or closed"
        : "You were asked to review it — followed until it is merged or closed",
    });
  return reasons;
}

/**
 * The item shows LAST-KNOWN facts (`item.stale`): how old they are and why,
 * for the page's sentence (the row says it through `pullRequestTurn`).
 * `undefined` = fresh.
 */
export function pullRequestStaleState(
  item: PullRequestInventoryItem,
  now = Date.now(),
): { label: string } | undefined {
  const stale = item.stale;
  if (!stale) return undefined;
  const age = formatAge(Math.max(0, now - stale.observedAt));
  const why =
    stale.reason === "skipped"
      ? "it was not re-read this time"
      : stale.reason === "unavailable"
        ? "its repository's provider is not available"
        : "the provider could not be re-read";
  return {
    label: `Last known ${age} ago — ${why}. Shown from what was last seen; it is not known to be closed.`,
  };
}

function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The row's identity: project, provider, repository and number — the SAME four
 * components the route addresses one by (`pullRequestPath`), so a row, its URL
 * and the page it opens cannot name different pull requests.
 *
 * A number alone names nothing — every repository has a #1 — and one project
 * can hold two repositories, since a spawned worktree may publish to a
 * `pushurl` repository its main checkout does not list (`docs/pull-requests.md`).
 * This is also the React key and the `data-list-row-id`, so a restore cannot
 * drift onto another repository's row.
 */
export function pullRequestRowId(item: PullRequestInventoryItem): string {
  return `${item.projectId}#${item.provider}#${item.repositoryKey}#${item.number}`;
}

/** What the route addresses, and what a row hands back when it is opened. */
export function pullRequestTargetOf(
  item: PullRequestInventoryItem,
): PullRequestTarget {
  return {
    projectId: item.projectId,
    provider: item.provider,
    repositoryKey: item.repositoryKey,
    number: item.number,
  };
}

/**
 * Whether this item IS that target. ALL FOUR components, always. Each one rules
 * out a collision the others do not: two projects, two providers (`owner/repo`
 * is only unique within one), two repositories of one project (a `pushurl`
 * fork), and two numbers. Matching on a subset selects, highlights and opens
 * more than one pull request as if it were one.
 *
 * It is exactly `pullRequestRowId(item) === rowIdOf(target)`, written out so
 * the comparison cannot be read as string-formatting luck.
 */
export function isPullRequestTarget(
  item: PullRequestInventoryItem,
  target: PullRequestTarget | null | undefined,
): boolean {
  return (
    target !== null &&
    target !== undefined &&
    item.projectId === target.projectId &&
    item.provider === target.provider &&
    item.repositoryKey === target.repositoryKey &&
    item.number === target.number
  );
}

/**
 * Ordering inside a group: most recently updated first.
 *
 * `updatedAt` is optional on the wire, and an unknown timestamp must not win
 * the top of the list, so it reads as 0 — oldest. The tie-break is the row id,
 * which makes the order TOTAL: `updatedAt` has second granularity on both
 * providers, so ties are ordinary rather than exotic, and a comparator that
 * left them unresolved would let the list reshuffle on a poll that changed
 * nothing.
 */
export function comparePullRequests(
  a: PullRequestInventoryItem,
  b: PullRequestInventoryItem,
): number {
  const updated = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  if (updated !== 0) return updated;
  const left = pullRequestRowId(a);
  const right = pullRequestRowId(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface PullRequestInboxOptions {
  view?: PullRequestListView;
  /** The clock the date bands are cut against. */
  now?: number;
  /** Resolved project labels, for project group headings and their order. */
  projectLabels?: Record<string, string>;
}

/** Whether the view's filters keep this pull request. */
export function matchesPullRequestView(
  item: PullRequestInventoryItem,
  view: PullRequestListView,
): boolean {
  if (view.projectId !== null && item.projectId !== view.projectId)
    return false;
  if (view.hideDrafts && item.draft) return false;
  return pullRequestReasonFilters(item).some((id) => view.reasons.includes(id));
}

interface PullRequestGroup {
  /** Stable: a turn id, `project:<id>`, or `date:<band>`. */
  id: string;
  title: string;
  description: string;
  /** Has a disclosure heading. */
  collapsible: boolean;
  /** Where a collapsible group starts; `other` starts closed. */
  defaultOpen: boolean;
  /** Draws its heading in the attention tone. */
  emphasis: boolean;
  /** Set on a project group: its heading is the project's. */
  projectId?: string;
  items: PullRequestInventoryItem[];
}

export interface PullRequestInboxView {
  /** Only the groups that have rows, in render order. */
  groups: PullRequestGroup[];
  /** Nothing passed the filters — an empty state only once the source answered. */
  empty: boolean;
  /** Rows across every group, for a count. */
  total: number;
}

export function buildPullRequestInbox(
  items: readonly PullRequestInventoryItem[],
  options: PullRequestInboxOptions = {},
): PullRequestInboxView {
  const view = options.view ?? DEFAULT_PULL_REQUEST_VIEW;
  const shown = items.filter((item) => matchesPullRequestView(item, view));
  const groups: PullRequestGroup[] = [];
  if (view.groupBy === "turn") {
    const byTurn = new Map<PullRequestGroupId, PullRequestInventoryItem[]>();
    for (const item of shown) {
      const id = classifyPullRequest(item);
      const rows = byTurn.get(id) ?? [];
      rows.push(item);
      byTurn.set(id, rows);
    }
    for (const meta of PULL_REQUEST_GROUPS) {
      const rows = byTurn.get(meta.id);
      if (!rows?.length) continue;
      groups.push({
        ...meta,
        collapsible: true,
        // What is not counted as yours starts closed: team requests can be
        // every pull request of a repository (a CODEOWNERS rule).
        defaultOpen: meta.id !== "other",
        emphasis: meta.id === "your-turn",
        items: rows.sort(comparePullRequests),
      });
    }
  } else if (view.groupBy === "project") {
    const byProject = new Map<string, PullRequestInventoryItem[]>();
    for (const item of shown) {
      const rows = byProject.get(item.projectId) ?? [];
      rows.push(item);
      byProject.set(item.projectId, rows);
    }
    const label = (id: string) => options.projectLabels?.[id] ?? id;
    for (const [projectId, rows] of [...byProject].sort(([a], [b]) =>
      label(a).localeCompare(label(b)),
    ))
      groups.push({
        id: `project:${projectId}`,
        title: label(projectId),
        description: `Pull requests in ${label(projectId)}`,
        collapsible: true,
        defaultOpen: true,
        emphasis: false,
        projectId,
        items: rows.sort(comparePullRequests),
      });
  } else {
    const now = options.now ?? Date.now();
    const byBand = new Map<DateBand, PullRequestInventoryItem[]>();
    for (const item of shown) {
      const band = dateBandOf(item.updatedAt, now);
      const rows = byBand.get(band) ?? [];
      rows.push(item);
      byBand.set(band, rows);
    }
    for (const band of DATE_BANDS) {
      const rows = byBand.get(band.id);
      if (!rows?.length) continue;
      groups.push({
        id: `date:${band.id}`,
        title: band.title,
        description: `Updated ${band.title.toLowerCase()}`,
        collapsible: true,
        defaultOpen: true,
        emphasis: false,
        items: rows.sort(comparePullRequests),
      });
    }
  }
  return { groups, empty: shown.length === 0, total: shown.length };
}

/* -------------------------------- vocabulary ------------------------------- */

/**
 * CI as a row states it. `unknown` is a real value: the provider was not
 * reached, or this is a terminal pull request whose checks are no longer the
 * question. `none` is the opposite — an answer that this head has no checks at
 * all — and the two must never render alike.
 */
export type PullRequestCiTone =
  "success" | "failure" | "pending" | "error" | "none" | "unknown";

export interface PullRequestGlyphState<T extends string> {
  tone: T;
  /** The words, which are also the accessible name behind the glyph. */
  label: string;
}

export function pullRequestCiState(
  item: PullRequestInventoryItem,
): PullRequestGlyphState<PullRequestCiTone> {
  if (!item.ci)
    return item.state === "open"
      ? { tone: "unknown", label: "CI unknown" }
      : { tone: "none", label: "No checks" };
  const total = item.ci.total;
  const suffix =
    total > 0 ? ` (${total} ${total === 1 ? "check" : "checks"})` : "";
  switch (item.ci.state) {
    case "success":
      return { tone: "success", label: `CI passed${suffix}` };
    case "failure":
      return { tone: "failure", label: `CI failed${suffix}` };
    case "pending":
      return { tone: "pending", label: `CI running${suffix}` };
    case "error":
      return { tone: "error", label: `CI errored${suffix}` };
  }
}

/**
 * Review as a row states it. `unresolved` is only reachable when the provider
 * actually counted threads: `unresolvedThreads` is optional precisely because
 * REST cannot always tell, and reporting 0 there would read as "all resolved".
 */
export type PullRequestReviewTone =
  "changes-requested" | "unresolved" | "clear" | "requested" | "unknown";

export function pullRequestReviewState(
  item: PullRequestInventoryItem,
): PullRequestGlyphState<PullRequestReviewTone> {
  if (item.state !== "open") return { tone: "unknown", label: "Review closed" };
  if (!item.review)
    return item.reviewRequested
      ? { tone: "requested", label: "Your review was requested" }
      : { tone: "unknown", label: "Review unknown" };
  if (item.review.changesRequested)
    return { tone: "changes-requested", label: "Changes requested" };
  const threads = item.review.unresolvedThreads;
  if (threads !== undefined && threads > 0)
    return {
      tone: "unresolved",
      label: `${threads} unresolved ${threads === 1 ? "thread" : "threads"}`,
    };
  if (item.reviewRequested)
    return { tone: "requested", label: "Your review was requested" };
  return { tone: "clear", label: "No review objections" };
}

/**
 * YOUR review, apart from the aggregate above. `none` is proven by the
 * provider; `unknown` covers an item without such evidence (`evidence:
 * false`: not read for it, or bound to another account) and a read that could
 * not prove it.
 */
export type PullRequestViewerReviewTone =
  | "changes-requested"
  | "approved"
  | "commented"
  | "dismissed"
  | "none"
  | "unknown";

export interface PullRequestViewerReviewState extends PullRequestGlyphState<PullRequestViewerReviewTone> {
  /** The provider sent viewer evidence at all; false = it offers none. */
  evidence: boolean;
  /** The review `label` describes, for its date and commit. */
  entry?: PullRequestViewerReviewEntry;
  /** A later comment-only review after the standing decision. */
  laterComment?: PullRequestViewerReviewEntry;
  /**
   * Your standing decision (approve / request changes / dismissed, or proven
   * none) is known. A known latest COMMENT alone does not make it known: a
   * change request may still stand behind it.
   */
  standingKnown: boolean;
  /**
   * Set when a comment is known but the standing decision is not: the
   * qualifier to state beside "You commented", with the reason.
   */
  standingUnknown?: string;
  /**
   * Your latest review's provider-proven commit is not the current head.
   * Never set when either SHA is unknown; whether commits were ADDED (rather
   * than the branch rewritten) is not known, so it is only "changed".
   */
  headChanged: boolean;
}

const VIEWER_UNKNOWN_REASON: Record<
  NonNullable<PullRequestViewerReview["incomplete"]>,
  string
> = {
  truncated: "the provider listed too many reviewers to find yours",
  "pending-draft": "a pending review draft of yours hides what you submitted",
  unreadable: "the provider's answer did not prove it",
};

/**
 * Your own review state for a row and the detail page. The STANDING decision
 * (approve / request changes) leads, so a comment after a change request still
 * reads "You requested changes"; then the latest review; absent evidence is
 * unknown, never "not reviewed".
 */
export function pullRequestViewerReviewState(
  item: PullRequestInventoryItem,
): PullRequestViewerReviewState {
  const evidence = item.viewerReview;
  if (!evidence)
    return {
      tone: "unknown",
      label: "Your review unknown",
      evidence: false,
      headChanged: false,
      standingKnown: false,
    };
  const { latest, standing } = evidence;
  // Never reviewed at all proves no standing decision either.
  const standingKnown = standing !== undefined || latest === null;
  const reviewed = latest?.commitSha;
  const headChanged =
    reviewed !== undefined &&
    item.headSha !== undefined &&
    reviewed.toLowerCase() !== item.headSha.toLowerCase();
  const base = { evidence: true, headChanged, standingKnown };
  const laterComment =
    latest?.verdict === "commented" &&
    standing &&
    latest.submittedAt > standing.submittedAt
      ? { laterComment: latest }
      : {};
  if (standing?.verdict === "changes-requested")
    return {
      ...base,
      tone: "changes-requested",
      label: "You requested changes",
      entry: standing,
      ...laterComment,
    };
  if (standing?.verdict === "approved")
    return {
      ...base,
      tone: "approved",
      label: "You approved",
      entry: standing,
      ...laterComment,
    };
  if (latest?.verdict === "commented")
    return {
      ...base,
      tone: "commented",
      label: "You commented",
      entry: latest,
      ...(standingKnown
        ? {}
        : {
            standingUnknown: `whether you still request changes or approve is unknown (${VIEWER_UNKNOWN_REASON[evidence.incomplete ?? "unreadable"]})`,
          }),
    };
  if (latest?.verdict === "dismissed" || standing?.verdict === "dismissed")
    return {
      ...base,
      tone: "dismissed",
      label: "Your review was dismissed",
      entry: latest?.verdict === "dismissed" ? latest : standing!,
    };
  if (latest === null)
    return { ...base, tone: "none", label: "You have not reviewed it" };
  return {
    ...base,
    tone: "unknown",
    label: `Your review unknown — ${VIEWER_UNKNOWN_REASON[evidence.incomplete ?? "unreadable"]}`,
  };
}

/**
 * Whose objection an aggregate "changes requested" can be said to be, from
 * your own review: `including-you` when your change request stands (others
 * may have one too), `others` only when your standing decision is KNOWN not
 * to be one, else `unknown` — never guessed from a later comment or from a
 * read that could not find your verdict.
 */
export function pullRequestChangesRequestedBy(
  viewer: PullRequestViewerReviewState,
): "including-you" | "others" | "unknown" {
  if (viewer.tone === "changes-requested") return "including-you";
  return viewer.standingKnown ? "others" : "unknown";
}

/**
 * Mergeability, three-valued plus "not applicable".
 *
 * `mergeable: null` is the provider saying it has not finished computing —
 * GitHub answers it literally right after a push, and the Forgejo seam maps a
 * draft's `false` onto it — so it means ASK AGAIN and may never be rendered as
 * a conflict. Absent means the field was not read at all.
 */
export type PullRequestMergeabilityTone =
  "mergeable" | "conflicts" | "checking" | "unknown" | "not-applicable";

export function pullRequestMergeability(
  item: PullRequestInventoryItem,
): PullRequestGlyphState<PullRequestMergeabilityTone> {
  if (item.state === "merged")
    return { tone: "not-applicable", label: "Merged" };
  if (item.state === "closed")
    return { tone: "not-applicable", label: "Closed without merging" };
  if (item.mergeable === undefined)
    return { tone: "unknown", label: "Mergeability unknown" };
  if (item.mergeable === null)
    return { tone: "checking", label: "The provider is still checking" };
  return item.mergeable
    ? { tone: "mergeable", label: "No conflicts with the base branch" }
    : { tone: "conflicts", label: "Conflicts with the base branch" };
}

/**
 * Why this pull request cannot be merged from here, or `undefined` when it can
 * be offered. The reason is TEXT, because it is rendered as text under the
 * control it disables: a tooltip on a disabled button reaches neither a
 * keyboard nor a phone.
 *
 * Only answers that are KNOWN block. `mergeable: null` is the provider still
 * checking and `undefined` is not read at all — neither is a conflict, and the
 * provider remains the authority on whether a merge is allowed, so nothing else
 * is pre-judged here. Unknown capabilities are the one place absence blocks,
 * and in the fail-closed direction: no method may be offered when the set that
 * would be offered from could not be read.
 */
export function pullRequestMergeBlockedReason(
  item: PullRequestInventoryItem,
): string | undefined {
  if (item.state !== "open") return undefined;
  if (item.draft)
    return `#${item.number} is a draft. Mark it ready for review before merging.`;
  if (item.mergeable === false)
    return `#${item.number} conflicts with ${item.baseBranch}. Merging is not offered until the branch is updated.`;
  const methods = item.capabilities?.mergeMethods;
  if (!methods)
    return `The merge methods this repository allows could not be read${
      item.capabilities?.unknownReason
        ? ` (${item.capabilities.unknownReason})`
        : ""
    }, so no merge is offered.`;
  if (methods.length === 0)
    return "This repository allows no merge method for pull requests.";
  return undefined;
}

/** The state pill: open/draft/merged/closed, in the row's own words. */
export type PullRequestStateTone = "open" | "draft" | "merged" | "closed";

export function pullRequestStateLabel(
  item: PullRequestInventoryItem,
): PullRequestGlyphState<PullRequestStateTone> {
  if (item.state === "merged") return { tone: "merged", label: "Merged" };
  if (item.state === "closed") return { tone: "closed", label: "Closed" };
  return item.draft
    ? { tone: "draft", label: "Draft" }
    : { tone: "open", label: "Open" };
}

/** The hosting provider as a product name, for "Open on GitHub". */
export function hostingProviderLabel(provider: GitHostingProviderKind): string {
  return provider === "github" ? "GitHub" : "Forgejo";
}

/* ------------------------------ the detail read ----------------------------- */

/**
 * What the route addresses — the SAME four components the server's join key is
 * made of (`pullRequestIdentity.ts`), because a client that addresses on fewer
 * addresses more than one pull request.
 */
export interface PullRequestTarget {
  projectId: string;
  provider: GitHostingProviderKind;
  /** `owner/repo`, lowercased — `PullRequestInventoryItem.repositoryKey`. */
  repositoryKey: string;
  number: number;
}

/**
 * The detail page's own state, derived from the ONE inventory the app polls
 * (`hooks/usePullRequestInventory.ts`) — the detail route never fetches for
 * itself.
 *
 * This is where the loading model is decided rather than remembered
 * (`app/web/docs/loading-states.md`):
 *
 *  - no target → `idle`, there is nothing to show;
 *  - the inventory has not answered → `loading`, NEVER "no such pull request".
 *    That is R1: an unanswered source may not claim a thing is missing;
 *  - the inventory answered and does not hold it → `ready(null)`, which the
 *    page renders as the authoritative "gone" state;
 *  - a poll for the same inventory is running → `refreshing` with the item, so
 *    the page never blanks (R2);
 *  - a failed poll keeps the last item and carries the error beside it.
 *
 * R3 — a different pull request gets a placeholder — falls out of the target
 * being part of this derivation AND of the page being keyed by it: what cannot
 * happen is the previous pull request's body under the new number.
 */
export function pullRequestDetailState(
  inventory: LoadState<PullRequestInventoryItem[]>,
  target: PullRequestTarget | null,
): LoadState<PullRequestInventoryItem | null> {
  if (!target) return idle();
  const items = dataOf(inventory);
  if (items === undefined)
    return inventory.status === "error" ? failed(inventory.error) : loading();
  const found = items.find((item) => isPullRequestTarget(item, target)) ?? null;
  if (inventory.status === "error") return failed(inventory.error, found);
  return inventory.status === "refreshing" ? refreshing(found) : ready(found);
}

/* --------------------------- the local join sources ------------------------- */

/**
 * One list a join id is resolved against, with what is known about its
 * CURRENCY. The ids come from the inventory and are authoritative; these lists
 * are not, and the difference is what the detail page has to render.
 */
export interface JoinSource<T> {
  /** `null` until this list has ever answered. */
  rows: readonly T[] | null;
  /**
   * An authoritative answer arrived for the CURRENT connection episode. Only a
   * fresh list may be quoted as evidence that an id is not in it.
   */
  fresh: boolean;
  /** The last refresh of it FAILED; `rows` is what was retained. */
  error?: string | undefined;
}

/** What one join id resolves to, which is three answers rather than two. */
export type JoinRowState<T> =
  /** Found. Rendered even from a stale list — retained data stays readable. */
  | { kind: "resolved"; id: string; row: T }
  /**
   * Not found, and the list cannot be quoted against it: it has never
   * answered, or its current answer is stale or failed. The row is RESERVED,
   * because a newly linked object is exactly what a list that has not caught
   * up is missing.
   */
  | { kind: "pending"; id: string }
  /**
   * Not found in a FRESH list. That is real: an archived session or Task is
   * not in these lists and never will be, so nothing is coming for this row
   * and a placeholder would spin forever.
   */
  | { kind: "absent"; id: string };

/**
 * Resolve join ids against their list.
 *
 * The rule the whole thing turns on: MISSING IS NOT ABSENT unless the list is
 * fresh. Treating any gap as absence makes a refresh — or a reconnect, or one
 * failed read — announce that a pull request has no Task, at the moment the
 * Task was just linked to it.
 */
export function resolveJoinRows<T>(
  ids: readonly string[],
  source: JoinSource<T>,
  identify: (row: T) => string,
): JoinRowState<T>[] {
  const byId = new Map((source.rows ?? []).map((row) => [identify(row), row]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (row !== undefined) return { kind: "resolved", id, row };
    return source.rows !== null && source.fresh
      ? { kind: "absent", id }
      : { kind: "pending", id };
  });
}

/** The three lists the inventory's join ids are resolved against. */
export interface PullRequestJoinSources {
  worktrees: JoinSource<WorktreeRecord>;
  sessions: JoinSource<SessionListItem>;
  tasks: JoinSource<TaskSummary>;
}

/**
 * The slice of app state those sources are read from — structurally a subset of
 * `UIState`, so the caller passes its state straight in.
 */
export interface PullRequestJoinState {
  worktrees: WorktreeRecord[] | null;
  worktreesFresh: boolean;
  worktreeListError: string | null;
  taskList: { items: TaskSummary[] } | null;
  taskListFresh: boolean;
  taskListError: string | null;
  sessions: SessionListItem[];
  sessionListFresh: boolean;
}

/**
 * Map app state onto the join sources, in ONE place.
 *
 * It is a function rather than three prop expressions because the failure it
 * prevents is a one-character edit: an `?? []` or a dropped `fresh` reads as
 * tidying up and silently turns "we do not know yet" into "there are none".
 *
 * Every source states its own CURRENT-EPISODE freshness, `sessionListFresh`
 * included. That flag exists because the derivation that looks like it would
 * do — `connected && hydrationSource === "live"` — is wrong in the one window
 * that matters: `hydrationSource` is historical and survives a disconnect, and
 * the status reducer turns `connected` back on immediately for a
 * previously-live shell, BEFORE the new episode's `ready` replaces the session
 * list. A session linked in the meantime would then be reported as
 * authoritatively absent from rows belonging to the previous episode.
 *
 * Archived sessions are loaded on demand and legitimately absent even from a
 * fresh list, which is precisely what the `absent` answer is for.
 */
export function pullRequestJoinSources(
  state: PullRequestJoinState,
): PullRequestJoinSources {
  return {
    worktrees: {
      rows: state.worktrees,
      fresh: state.worktreesFresh,
      ...(state.worktreeListError ? { error: state.worktreeListError } : {}),
    },
    sessions: { rows: state.sessions, fresh: state.sessionListFresh },
    tasks: {
      rows: state.taskList?.items ?? null,
      fresh: state.taskListFresh,
      ...(state.taskListError ? { error: state.taskListError } : {}),
    },
  };
}

/**
 * The sessions a pull request is joined to: the inventory's ids plus every
 * session the LIVE list places in its checkout. The inventory is a snapshot the
 * server rebuilds on its provider cadence, so a session started in the checkout
 * a moment ago is not in it yet; the session rows carry `worktreeId` and arrive
 * by subscription, so that half of the join is made here, where it is current.
 */
export function pullRequestSessionIds(
  item: { worktreeId?: string | undefined; sessionIds: string[] },
  sessions: readonly SessionListItem[] | null,
): string[] {
  const { worktreeId } = item;
  if (!worktreeId || !sessions) return item.sessionIds;
  const ids = new Set(item.sessionIds);
  for (const session of sessions)
    if (session.worktreeId === worktreeId) ids.add(session.id);
  return ids.size === item.sessionIds.length ? item.sessionIds : [...ids];
}

/** One row of a pull request's session tree. */
export interface PullRequestSessionTreeRow {
  session: SessionListItem;
  /** 1 = a tree's root, as `SessionInboxCard.depth` counts. */
  depth: number;
  /** The pull request names this session itself (its join ids). */
  linked: boolean;
}

/**
 * The sessions a pull request is joined to, each shown in its WHOLE spawn
 * tree: from the session at the top of its `spawnedBySessionId` chain down
 * through every peer at every depth, so the coordinator that started the work
 * and the peers beside the linked one are visible too. Trees are ordered by
 * their latest activity, siblings likewise, newest first. Archived sessions
 * are out, as everywhere a session list is shown; a spawn cycle is walked
 * once. Only sessions the list HOLDS can appear — the join ids that resolve
 * nothing are the caller's to state.
 */
export function pullRequestSessionTree(
  sessions: readonly SessionListItem[],
  linkedIds: readonly string[],
): PullRequestSessionTreeRow[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, SessionListItem[]>();
  for (const session of sessions) {
    const parent = session.spawnedBySessionId;
    if (session.archived || !parent || parent === session.id) continue;
    const list = children.get(parent) ?? [];
    list.push(session);
    children.set(parent, list);
  }
  const linked = new Set(linkedIds);
  const rootOf = (session: SessionListItem): SessionListItem => {
    const seen = new Set<string>([session.id]);
    let current = session;
    for (;;) {
      const parent = current.spawnedBySessionId
        ? byId.get(current.spawnedBySessionId)
        : undefined;
      if (!parent || parent.archived || seen.has(parent.id)) return current;
      seen.add(parent.id);
      current = parent;
    }
  };
  // The latest activity anywhere in a subtree, so a tree whose peer just
  // moved sorts above one that went quiet.
  const latest = new Map<string, number>();
  const latestOf = (session: SessionListItem, seen: Set<string>): number => {
    const known = latest.get(session.id);
    if (known !== undefined) return known;
    seen.add(session.id);
    let value = session.updatedAt;
    for (const child of children.get(session.id) ?? [])
      if (!seen.has(child.id)) value = Math.max(value, latestOf(child, seen));
    latest.set(session.id, value);
    return value;
  };
  const roots = new Map<string, SessionListItem>();
  for (const id of linkedIds) {
    const session = byId.get(id);
    if (!session || session.archived) continue;
    const root = rootOf(session);
    roots.set(root.id, root);
  }
  const byActivity = (a: SessionListItem, b: SessionListItem) =>
    latestOf(b, new Set()) - latestOf(a, new Set());
  const rows: PullRequestSessionTreeRow[] = [];
  const walked = new Set<string>();
  const walk = (session: SessionListItem, depth: number) => {
    if (walked.has(session.id)) return;
    walked.add(session.id);
    rows.push({ session, depth, linked: linked.has(session.id) });
    for (const child of [...(children.get(session.id) ?? [])].sort(byActivity))
      walk(child, depth + 1);
  };
  for (const root of [...roots.values()].sort(byActivity)) walk(root, 1);
  return rows;
}
