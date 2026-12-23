/**
 * Replies to you on a GitHub pull request you review: which comments count as
 * replies, and when the read proves "none" versus leaving it unknown. Run:
 *   pnpm --filter @assistant/server test src/githubViewerReplies.test.ts
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  githubViewerReplies,
  type GithubReplyCommentNode,
  type GithubViewerReplyFields,
} from "./githubViewerReplies.ts";

const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();

function comment(
  id: string,
  login: string | null,
  minute: number,
  extra: Partial<GithubReplyCommentNode> = {},
): GithubReplyCommentNode {
  return {
    id,
    author: login ? { login } : null,
    createdAt: at(minute),
    url: `https://github.com/acme/app/pull/7#discussion_${id}`,
    ...extra,
  };
}

function thread(...nodes: GithubReplyCommentNode[]) {
  return { comments: { totalCount: nodes.length, nodes } };
}

function pull(
  threads: Array<ReturnType<typeof thread>>,
  comments: GithubReplyCommentNode[] = [],
): GithubViewerReplyFields {
  return {
    reviewThreads: { totalCount: threads.length, nodes: threads },
    comments: { totalCount: comments.length, nodes: comments },
  };
}

const reviewedAt = Date.parse(at(5));

test("a reply after your comment in your thread is found, with its deep link", () => {
  const replies = githubViewerReplies(
    pull([thread(comment("c1", "Me", 5), comment("c2", "alex", 9))]),
    "me",
    reviewedAt,
  );
  assert.deepEqual(replies?.threads, {
    replies: [
      {
        id: "c2",
        author: "alex",
        at: Date.parse(at(9)),
        url: "https://github.com/acme/app/pull/7#discussion_c2",
      },
    ],
    count: 1,
  });
  assert.equal(replies?.login, "me");
});

test("your own later comment is not a reply, and answers what came before it", () => {
  const replies = githubViewerReplies(
    pull([
      thread(
        comment("c1", "me", 5),
        comment("c2", "alex", 6),
        comment("c3", "me", 7),
      ),
    ]),
    "me",
    reviewedAt,
  );
  assert.deepEqual(replies?.threads, { replies: [], count: 0 });
});

test("a reply older than your last comment in the thread is ignored", () => {
  const replies = githubViewerReplies(
    pull([
      thread(
        comment("c0", "alex", 1),
        comment("c1", "me", 5),
        comment("c2", "sam", 8),
      ),
    ]),
    "me",
    reviewedAt,
  );
  assert.deepEqual(
    replies?.threads.replies.map((reply) => reply.id),
    ["c2"],
  );
});

test("threads you never took part in are not yours", () => {
  const replies = githubViewerReplies(
    pull([thread(comment("c1", "alex", 5), comment("c2", "sam", 9))]),
    "me",
    reviewedAt,
  );
  assert.deepEqual(replies?.threads, { replies: [], count: 0 });
});

test("a pending draft comment neither replies nor counts as yours", () => {
  const replies = githubViewerReplies(
    pull([
      thread(
        comment("c1", "me", 5),
        comment("c2", "alex", 6),
        comment("c3", "me", 7, { state: "PENDING" }),
      ),
    ]),
    "me",
    reviewedAt,
  );
  assert.deepEqual(
    replies?.threads.replies.map((reply) => reply.id),
    ["c2"],
  );
});

test("a truncated thread without you in view is unknown, not none", () => {
  const replies = githubViewerReplies(
    {
      reviewThreads: {
        totalCount: 1,
        nodes: [
          {
            comments: {
              totalCount: 25,
              nodes: [comment("c9", "alex", 9)],
            },
          },
        ],
      },
      comments: { totalCount: 0, nodes: [] },
    },
    "me",
    reviewedAt,
  );
  assert.deepEqual(replies?.threads, {
    replies: [],
    count: 0,
    incomplete: "truncated",
  });
});

test("older threads left unread make the threads part unknown", () => {
  const replies = githubViewerReplies(
    {
      reviewThreads: {
        totalCount: 40,
        nodes: [thread(comment("c1", "me", 5))],
      },
      comments: { totalCount: 0, nodes: [] },
    },
    "me",
    reviewedAt,
  );
  assert.equal(replies?.threads.incomplete, "truncated");
  assert.equal(replies?.threads.replies.length, 0);
});

test("an answer without node lists is unreadable, never none", () => {
  const replies = githubViewerReplies({}, "me", reviewedAt);
  assert.equal(replies?.threads.incomplete, "unreadable");
  assert.equal(replies?.comments.incomplete, "unreadable");
});

test("no login means no evidence at all", () => {
  assert.equal(githubViewerReplies(pull([]), null, reviewedAt), undefined);
  assert.equal(githubViewerReplies(pull([]), "", reviewedAt), undefined);
});

test("new top-level comments by others after your review are their own kind", () => {
  const replies = githubViewerReplies(
    pull(
      [],
      [
        comment("i1", "alex", 2),
        comment("i2", "alex", 8, {
          url: "https://github.com/acme/app/pull/7#issuecomment-2",
        }),
        comment("i3", "me", 9),
        comment("i4", "sam", 12),
      ],
    ),
    "me",
    reviewedAt,
  );
  // i1 predates your review; i2 predates your own comment i3; i4 is new.
  assert.deepEqual(
    replies?.comments.replies.map((reply) => reply.id),
    ["i4"],
  );
  assert.equal(replies?.comments.incomplete, undefined);
  assert.deepEqual(replies?.threads, { replies: [], count: 0 });
});

test("an unknown review time leaves top-level comments unknown", () => {
  const replies = githubViewerReplies(
    pull([], [comment("i4", "sam", 12)]),
    "me",
    undefined,
  );
  assert.deepEqual(replies?.comments, {
    replies: [],
    count: 0,
    incomplete: "unreadable",
  });
});

test("a comment window that does not reach back to your cursor is truncated", () => {
  const replies = githubViewerReplies(
    {
      reviewThreads: { totalCount: 0, nodes: [] },
      comments: { totalCount: 90, nodes: [comment("i9", "sam", 30)] },
    },
    "me",
    reviewedAt,
  );
  // The reply is proven; whether there are more is not.
  assert.deepEqual(
    replies?.comments.replies.map((reply) => reply.id),
    ["i9"],
  );
  assert.equal(replies?.comments.incomplete, "truncated");
});

test("with no review and no comment of yours, nothing is a reply to you", () => {
  const replies = githubViewerReplies(
    pull([], [comment("i1", "alex", 2)]),
    "me",
    null,
  );
  assert.deepEqual(replies?.comments, { replies: [], count: 0 });
});

test("over the cap the NEWEST replies are listed, oldest first, and the rest counted", () => {
  // Four threads of yours, fifteen replies after you in each: sixty found.
  const threads = [0, 1, 2, 3].map((t) =>
    thread(
      comment(`me${t}`, "me", 0),
      ...Array.from({ length: 15 }, (_, n) =>
        comment(`t${t}r${n}`, "alex", 1 + n * 4 + t),
      ),
    ),
  );
  const replies = githubViewerReplies(pull(threads), "me", reviewedAt);
  const listed = replies?.threads.replies ?? [];
  assert.equal(replies?.threads.count, 60);
  assert.equal(replies?.threads.incomplete, "truncated");
  assert.equal(listed.length, 50);
  const times = listed.map((reply) => reply.at);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b),
  );
  // The ten oldest (minutes 1..10) are the ones left out.
  assert.equal(listed[0]?.at, Date.parse(at(11)));
  assert.equal(listed.at(-1)?.at, Date.parse(at(60)));
});

test("older threads left unread leave top-level comments unknown too", () => {
  // 31 threads, the oldest unread: it may hold your newest comment, which
  // would already answer i2.
  const replies = githubViewerReplies(
    {
      reviewThreads: {
        totalCount: 31,
        nodes: [thread(comment("c1", "alex", 1))],
      },
      comments: { totalCount: 1, nodes: [comment("i2", "sam", 8)] },
    },
    "me",
    Date.parse(at(1)),
  );
  assert.deepEqual(replies?.comments, {
    replies: [],
    count: 0,
    incomplete: "truncated",
  });
});

test("a long thread without you bounds the top-level cursor by its oldest comment read", () => {
  // Your comment there, if any, is older than minute 20: a comment after it
  // is a reply whatever that thread holds; one before it is unknown.
  const replies = githubViewerReplies(
    {
      reviewThreads: {
        totalCount: 1,
        nodes: [
          {
            comments: {
              totalCount: 25,
              nodes: [comment("c20", "alex", 20), comment("c21", "alex", 21)],
            },
          },
        ],
      },
      comments: {
        totalCount: 2,
        nodes: [comment("i12", "sam", 12), comment("i30", "sam", 30)],
      },
    },
    "me",
    reviewedAt,
  );
  assert.deepEqual(
    replies?.comments.replies.map((reply) => reply.id),
    ["i30"],
  );
  assert.equal(replies?.comments.incomplete, "truncated");
});

test("bot comments are neither replies nor new comments", () => {
  const bot = { __typename: "Bot", login: "github-actions" };
  const replies = githubViewerReplies(
    pull(
      [
        thread(
          comment("c1", "me", 5),
          comment("c2", null, 6, { author: bot }),
          comment("c3", "alex", 7, {
            author: { __typename: "User", login: "alex" },
          }),
        ),
      ],
      [
        comment("i1", null, 8, { author: { ...bot, login: "netlify" } }),
        comment("i2", "sam", 9),
      ],
    ),
    "me",
    reviewedAt,
  );
  assert.deepEqual(
    replies?.threads.replies.map((reply) => reply.id),
    ["c3"],
  );
  assert.equal(replies?.threads.count, 1);
  assert.deepEqual(
    replies?.comments.replies.map((reply) => reply.id),
    ["i2"],
  );
  assert.equal(replies?.comments.count, 1);
});
