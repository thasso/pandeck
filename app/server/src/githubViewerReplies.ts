/**
 * Replies to the authenticated user on one GitHub pull request they review
 * (`docs/pull-requests.md#replies-to-you`): comments by others in review
 * threads the viewer took part in, newer than the viewer's last comment there,
 * and top-level comments by others newer than the viewer's latest review or
 * comment.
 *
 * Read by a TARGETED query (`gitHosting.ts`, `readViewerReplies`) for the pull
 * requests the viewer reviews only — never for every node of the open list,
 * which the Project page reads too and which mostly holds pull requests the
 * viewer never touched.
 *
 * Honesty: a reply proves presence. "None" needs every page that matters to be
 * complete; a truncated page, an answer without a node list or an unknown
 * review cursor leaves the part UNKNOWN (`incomplete`), never empty-and-proven.
 * `updatedAt` is never read: it moves for reasons that are not replies.
 *
 * Comments by a GitHub App or other bot account (`author.__typename: Bot`)
 * never count: CI, coverage and preview bots post after every push, and none
 * of that is somebody answering you.
 */
import {
  PULL_REQUEST_REPLY_LIMIT,
  type PullRequestReply,
  type PullRequestReplyPart,
  type PullRequestViewerReplies,
} from "@assistant/shared";

/**
 * A part as the inventory SNAPSHOT keeps it: the wire part plus the ids found
 * over the cap. Those ids never reach a client — `bindViewerReplies` counts
 * the ones you have not read into `count` and strips them — so a reply you
 * already read stops counting once newer ones push it off the list.
 */
export interface ReadReplyPart extends PullRequestReplyPart {
  /** The found replies not listed (the oldest), oldest first. */
  unlistedIds?: string[];
}

/** Reply evidence as read and stored: both parts keep their unlisted ids. */
export interface ReadViewerReplies extends PullRequestViewerReplies {
  threads: ReadReplyPart;
  comments: ReadReplyPart;
}

/** Review threads read per pull request, newest last. */
const REPLY_THREADS = 30;
/** Comments read per thread, newest last. */
const REPLY_THREAD_COMMENTS = 20;
/** Top-level comments read per pull request, newest last. */
const REPLY_COMMENTS = 30;

/**
 * The selection the parser reads. About 30 × 20 + 30 nodes per pull request:
 * ten pull requests per query stay near 6,000 nodes and a few points.
 */
export const GITHUB_VIEWER_REPLY_FIELDS = `reviewThreads(last: ${REPLY_THREADS}) {
  totalCount
  nodes { comments(last: ${REPLY_THREAD_COMMENTS}) { totalCount nodes { id state author { __typename login } createdAt url } } }
}
comments(last: ${REPLY_COMMENTS}) { totalCount nodes { id author { __typename login } createdAt url } }`;

export interface GithubReplyCommentNode {
  id?: string;
  /** Review comments only: `PENDING` is a draft its author alone sees. */
  state?: string;
  author?: { __typename?: string; login?: string } | null;
  createdAt?: string;
  url?: string;
}

interface GithubReplyCommentConnection {
  totalCount?: number;
  nodes?: Array<GithubReplyCommentNode | null>;
}

export interface GithubViewerReplyFields {
  reviewThreads?: {
    totalCount?: number;
    nodes?: Array<{ comments?: GithubReplyCommentConnection } | null>;
  } | null;
  comments?: GithubReplyCommentConnection | null;
}

type Incomplete = NonNullable<PullRequestReplyPart["incomplete"]>;

interface ReadComment {
  id: string;
  author: string | undefined;
  /** Written by a bot account: never a reply to you. */
  bot: boolean;
  at: number;
  url: string;
}

/** A comment the parser can use, or `null` (then the part is unreadable). */
function commentOf(node: GithubReplyCommentNode): ReadComment | null {
  const at = node.createdAt ? Date.parse(node.createdAt) : NaN;
  if (!node.id || !node.url || !Number.isFinite(at)) return null;
  return {
    id: node.id,
    author: node.author?.login,
    bot: node.author?.__typename === "Bot",
    at,
    url: node.url,
  };
}

function worse(
  a: Incomplete | undefined,
  b: Incomplete | undefined,
): Incomplete | undefined {
  if (a === "unreadable" || b === "unreadable") return "unreadable";
  return a ?? b;
}

/** The comments of one connection, oldest first; `null` without a node list. */
function commentsOf(
  connection: GithubReplyCommentConnection | null | undefined,
): { comments: ReadComment[]; complete: boolean; unreadable: boolean } | null {
  if (!connection || !Array.isArray(connection.nodes)) return null;
  const comments: ReadComment[] = [];
  let unreadable = false;
  for (const node of connection.nodes) {
    if (!node) {
      unreadable = true;
      continue;
    }
    // A pending draft comment is not said yet — by you or anyone.
    if (node.state === "PENDING") continue;
    const comment = commentOf(node);
    if (comment) comments.push(comment);
    else unreadable = true;
  }
  comments.sort((a, b) => a.at - b.at);
  const total = connection.totalCount;
  return {
    comments,
    complete: typeof total === "number" && total <= connection.nodes.length,
    unreadable,
  };
}

/**
 * One part: the NEWEST {@link PULL_REQUEST_REPLY_LIMIT} replies, listed oldest
 * first, and the count of all found. Keeping the newest means a reply that
 * arrives after the list was read and marked is listed too; the unlisted
 * remainder is the oldest, kept by id (`unlistedIds`) so serving can tell the
 * ones you read from the ones you did not.
 */
function partOf(
  found: ReadComment[],
  incomplete: Incomplete | undefined,
): ReadReplyPart {
  const sorted = found
    .filter((comment) => !comment.bot)
    .sort((a, b) => a.at - b.at);
  const capped = sorted.length > PULL_REQUEST_REPLY_LIMIT;
  const replies: PullRequestReply[] = sorted
    .slice(-PULL_REQUEST_REPLY_LIMIT)
    .map((comment) => ({
      id: comment.id,
      ...(comment.author ? { author: comment.author } : {}),
      at: comment.at,
      url: comment.url,
    }));
  const unlisted = sorted
    .slice(0, Math.max(0, sorted.length - PULL_REQUEST_REPLY_LIMIT))
    .map((comment) => comment.id);
  const why = worse(incomplete, capped ? "truncated" : undefined);
  return {
    replies,
    count: sorted.length,
    ...(unlisted.length ? { unlistedIds: unlisted } : {}),
    ...(why ? { incomplete: why } : {}),
  };
}

/**
 * Replies to `login` on one pull request, or `undefined` when nothing can be
 * said (no login). `reviewedAt` is the viewer's latest SUBMITTED review time
 * from the open list (`viewerReview.latest`): `null` = proven none, `undefined`
 * = unknown — which leaves top-level comments unknown, since a later review of
 * yours could already answer them.
 */
export function githubViewerReplies(
  pull: GithubViewerReplyFields,
  login: string | null | undefined,
  reviewedAt: number | null | undefined,
): ReadViewerReplies | undefined {
  if (!login) return undefined;
  const me = login.toLowerCase();
  const mine = (comment: ReadComment): boolean =>
    comment.author?.toLowerCase() === me;

  // Review threads: the replies after YOUR last comment in each thread.
  const threadReplies: ReadComment[] = [];
  let threadsIncomplete: Incomplete | undefined;
  let lastSaid = Number.NEGATIVE_INFINITY;
  // The latest time a comment of yours could hide in thread data this read
  // did not see. Top-level comments up to it are not proven replies: your
  // unseen comment may already answer them.
  let unseenSaid = Number.NEGATIVE_INFINITY;
  const threads = pull.reviewThreads;
  if (!threads || !Array.isArray(threads.nodes)) {
    threadsIncomplete = "unreadable";
    unseenSaid = Number.POSITIVE_INFINITY;
  } else {
    if (
      typeof threads.totalCount !== "number" ||
      threads.totalCount > threads.nodes.length
    ) {
      // Older threads were not read: one of yours may hold replies, and your
      // newest comment of all, at any time.
      threadsIncomplete = "truncated";
      unseenSaid = Number.POSITIVE_INFINITY;
    }
    for (const thread of threads.nodes) {
      const read = commentsOf(thread?.comments);
      if (!read) {
        threadsIncomplete = "unreadable";
        unseenSaid = Number.POSITIVE_INFINITY;
        continue;
      }
      if (read.unreadable) {
        threadsIncomplete = "unreadable";
        unseenSaid = Number.POSITIVE_INFINITY;
      }
      let last = -1;
      read.comments.forEach((comment, index) => {
        if (mine(comment)) last = index;
      });
      if (last >= 0) {
        lastSaid = Math.max(lastSaid, read.comments[last]!.at);
        // Everything after your LAST comment is someone else's.
        threadReplies.push(...read.comments.slice(last + 1));
      } else if (!read.complete) {
        // Not you in the newest comments, but the thread is longer: you may
        // have spoken earlier, and then everything shown answers you.
        threadsIncomplete = worse(threadsIncomplete, "truncated");
        // Earlier = before the oldest comment read here.
        unseenSaid = Math.max(
          unseenSaid,
          read.comments[0]?.at ?? Number.POSITIVE_INFINITY,
        );
      }
    }
  }

  // Top-level comments: by others, after your latest review or comment.
  const read = commentsOf(pull.comments);
  let commentReplies: ReadComment[] = [];
  let commentsIncomplete: Incomplete | undefined;
  if (!read) commentsIncomplete = "unreadable";
  else if (reviewedAt === undefined) commentsIncomplete = "unreadable";
  else {
    if (read.unreadable) commentsIncomplete = "unreadable";
    for (const comment of read.comments)
      if (mine(comment)) lastSaid = Math.max(lastSaid, comment.at);
    const since = Math.max(lastSaid, reviewedAt ?? Number.NEGATIVE_INFINITY);
    const oldest = read.comments[0];
    // The window reaches back past your cursor, or holds everything.
    const reachesCursor =
      read.complete ||
      (oldest !== undefined && Number.isFinite(since) && oldest.at <= since);
    if (!Number.isFinite(since)) {
      // You never spoke here — as far as this read can tell. Nothing is a
      // reply to you; a longer history could still hold your comment.
      if (!read.complete)
        commentsIncomplete = worse(commentsIncomplete, "truncated");
    } else {
      // `since` is at or after every comment of yours, so none is listed.
      commentReplies = read.comments.filter((comment) => comment.at > since);
      if (!reachesCursor)
        commentsIncomplete = worse(commentsIncomplete, "truncated");
    }
    if (unseenSaid > since) {
      // A comment of yours may hide in thread data not read, later than the
      // cursor: only what follows every such place is proven a reply, and
      // whether the rest answers you is unknown.
      commentReplies = commentReplies.filter(
        (comment) => comment.at > unseenSaid,
      );
      commentsIncomplete = worse(commentsIncomplete, "truncated");
    }
  }

  return {
    login,
    threads: partOf(threadReplies, threadsIncomplete),
    comments: partOf(commentReplies, commentsIncomplete),
  };
}
