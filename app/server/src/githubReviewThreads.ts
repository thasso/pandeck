/**
 * A GitHub pull request's inline review threads (Task-1449): the GraphQL
 * document that reads them, the bounds, and the parse into the threads the
 * conversation read (`gitHosting.ts`) and the `github_get_pull_request` read
 * core (`githubRead.ts`) both answer.
 *
 * Import-free on purpose: the gateway edge's tools reach it through the read
 * core, and their closure is closed (`workerBoundary.test.ts`). The thread and
 * comment shapes are declared here structurally; they match
 * `PullRequestReviewThread` and `PullRequestConversationComment` in
 * `@assistant/shared`, which the edge may not import.
 */

/** The last threads read per pull request. */
export const CONVERSATION_THREADS = 50;
/** The first comments read per thread. */
export const THREAD_COMMENTS = 20;
/** One body's characters; a longer one is cut with a note. */
const CONVERSATION_BODY_CHARS = 20_000;
const DIFF_HUNK_CHARS = 600;

export function boundedBody(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  return text.length > CONVERSATION_BODY_CHARS
    ? `${text.slice(0, CONVERSATION_BODY_CHARS)}\n\n_… cut here; the rest is on the provider._`
    : text;
}

export function parsedTime(raw: string | null | undefined): {
  createdAt?: number;
} {
  const parsed = raw ? Date.parse(raw) || undefined : undefined;
  return parsed !== undefined ? { createdAt: parsed } : {};
}

export function boundedHunk(raw: unknown): { diffHunk?: string } {
  return typeof raw === "string" && raw
    ? { diffHunk: raw.slice(-DIFF_HUNK_CHARS) }
    : {};
}

/** One comment as GitHub's GraphQL API answers it. */
export interface GithubConversationComment {
  databaseId?: number | null;
  author?: { login?: string } | null;
  body?: string | null;
  createdAt?: string | null;
  url?: string | null;
}

/** A pull request's `reviewThreads` connection, as the documents read it. */
export interface GithubReviewThreadConnection {
  totalCount?: number;
  nodes?: Array<{
    id?: string;
    isResolved?: boolean;
    isOutdated?: boolean;
    path?: string | null;
    line?: number | null;
    originalLine?: number | null;
    comments?: {
      totalCount?: number;
      nodes?: Array<
        | (GithubConversationComment & {
            diffHunk?: string | null;
          })
        | null
      >;
    };
  } | null>;
}

/** One comment of a thread or the timeline. */
export interface ReviewThreadComment {
  id: string;
  author?: string;
  body: string;
  createdAt?: number;
  url?: string;
}

/** One inline review thread. */
export interface ReviewThread {
  id: string;
  path: string;
  line?: number;
  resolved?: boolean;
  outdated?: boolean;
  diffHunk?: string;
  url?: string;
  comments: ReviewThreadComment[];
  truncated?: boolean;
}

/** The threads-only conversation read. */
export const GITHUB_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${CONVERSATION_THREADS}) { totalCount nodes { id isResolved isOutdated path line originalLine comments(first: ${THREAD_COMMENTS}) { totalCount nodes { databaseId author { login } body createdAt url diffHunk } } } }
    }
  }
}`;

export function githubCommentOf(
  node: GithubConversationComment,
  createdAt?: string | null,
): ReviewThreadComment {
  return {
    id: String(node.databaseId ?? ""),
    ...(node.author?.login ? { author: node.author.login } : {}),
    body: boundedBody(node.body),
    ...parsedTime(createdAt ?? node.createdAt),
    ...(node.url ? { url: node.url } : {}),
  };
}

/**
 * The threads of a `reviewThreads` connection, skipping a node without an
 * id, and GitHub's total when it reports more than were read.
 */
export function githubReviewThreadsOf(
  connection: GithubReviewThreadConnection | undefined,
): { threads: ReviewThread[]; threadsTotal?: number } {
  const threads: ReviewThread[] = [];
  for (const node of connection?.nodes ?? []) {
    if (!node?.id) continue;
    const comments = (node.comments?.nodes ?? []).filter(
      (comment): comment is NonNullable<typeof comment> => comment !== null,
    );
    const line = node.line ?? node.originalLine ?? undefined;
    threads.push({
      id: node.id,
      path: node.path ?? "",
      ...(line ? { line } : {}),
      ...(typeof node.isResolved === "boolean"
        ? { resolved: node.isResolved }
        : {}),
      ...(node.isOutdated ? { outdated: true } : {}),
      ...boundedHunk(comments[0]?.diffHunk),
      ...(comments[0]?.url ? { url: comments[0].url } : {}),
      comments: comments.map((comment) => githubCommentOf(comment)),
      ...((node.comments?.totalCount ?? 0) > comments.length
        ? { truncated: true }
        : {}),
    });
  }
  const threadsTotal = connection?.totalCount ?? threads.length;
  return {
    threads,
    ...(threadsTotal > threads.length ? { threadsTotal } : {}),
  };
}
