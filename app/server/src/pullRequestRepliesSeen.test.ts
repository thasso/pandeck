/**
 * The read-replies store: read state is the head and the reply ids, never a
 * time; the file survives restarts, damage and a newer format; retired follows
 * take their read state with them; and every answer binds replies to the
 * account proven now. Runs against the test DATA_DIR. Run:
 *   pnpm --filter @assistant/server test src/pullRequestRepliesSeen.test.ts
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { afterEach, test } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestReply,
} from "@assistant/shared";
import type { PullRequestFollowIdentity } from "./pullRequestFollows.ts";
import {
  githubViewerReplies,
  type GithubViewerReplyFields,
} from "./githubViewerReplies.ts";
import {
  bindViewerReplies,
  forgetRepliesSeen,
  listRepliesSeenForTests,
  markRepliesSeen,
  repliesSeenPathForTests,
  resetRepliesSeenForTests,
  unlistedReplyIds,
  unloadRepliesSeenForTests,
} from "./pullRequestRepliesSeen.ts";

const path = repliesSeenPathForTests();
const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);

function identity(number = 7): PullRequestFollowIdentity {
  return {
    projectId: "p",
    provider: "github",
    repositoryKey: "acme/app",
    number,
  };
}

function reply(id: string): PullRequestReply {
  return { id, author: "alex", at: 1, url: `https://github.com/x#${id}` };
}

function item(
  ids: string[],
  overrides: Partial<PullRequestInventoryItem> = {},
): PullRequestInventoryItem {
  return {
    projectId: "p",
    provider: "github",
    repositoryKey: "acme/app",
    repoWebUrl: "https://github.com/acme/app",
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    title: "Pull 7",
    headBranch: "feature",
    baseBranch: "main",
    mine: false,
    reviewRequested: false,
    state: "open",
    headSha: HEAD,
    viewerReplies: {
      login: "Me",
      threads: { replies: ids.map(reply), count: ids.length },
      comments: { replies: [], count: 0 },
    },
    sessionIds: [],
    taskIds: [],
    ...overrides,
  };
}

const me = () => "me";

function seenIds(served: PullRequestInventoryItem[]): string[] {
  return (served[0]?.viewerReplies?.threads.replies ?? [])
    .filter((entry) => entry.seen)
    .map((entry) => entry.id);
}

afterEach(() => {
  resetRepliesSeenForTests();
  for (const name of existsSync(dirname(path))
    ? readdirSync(dirname(path))
    : [])
    if (name.startsWith(`${basename(path)}.corrupt-`))
      rmSync(`${dirname(path)}/${name}`, { force: true });
});

test("marked replies survive a restart, private and atomically written", () => {
  assert.equal(markRepliesSeen(identity(), "me", HEAD, ["r1", "r2"], 10), true);
  unloadRepliesSeenForTests();
  assert.deepEqual(listRepliesSeenForTests(), [
    {
      ...identity(),
      account: "me",
      headSha: HEAD,
      ids: ["r1", "r2"],
      at: 10,
    },
  ]);
  const stored = JSON.parse(readFileSync(path, "utf8")) as { version: number };
  assert.equal(stored.version, 1);
  assert.equal(existsSync(`${path}.tmp`), false);
  assert.deepEqual(seenIds(bindViewerReplies([item(["r1", "r2"])], me)), [
    "r1",
    "r2",
  ]);
});

test("a new reply id is unread while the marked ones stay read", () => {
  markRepliesSeen(identity(), "me", HEAD, ["r1"]);
  const served = bindViewerReplies([item(["r1", "r2"])], me);
  assert.deepEqual(seenIds(served), ["r1"]);
});

test("a new head makes every reply unread again", () => {
  markRepliesSeen(identity(), "me", HEAD, ["r1"]);
  const served = bindViewerReplies([item(["r1"], { headSha: NEW_HEAD })], me);
  assert.deepEqual(seenIds(served), []);
  // Marking on the new head starts over rather than carrying the old ids.
  markRepliesSeen(identity(), "me", NEW_HEAD, ["r2"]);
  assert.deepEqual(listRepliesSeenForTests()[0]?.ids, ["r2"]);
});

test("an unknown head withholds the evidence: never served as unread", () => {
  markRepliesSeen(identity(), "me", HEAD, ["r1"]);
  const { headSha: _head, ...withoutHead } = item(["r1", "r2"]);
  const [served] = bindViewerReplies([withoutHead], me);
  assert.equal(served?.viewerReplies, undefined);
});

test("a failed write records nothing, in memory or on disk", () => {
  assert.equal(markRepliesSeen(identity(), "me", HEAD, ["r1"], 10), true);
  // The atomic rename now lands on a directory and fails.
  rmSync(path);
  mkdirSync(path);
  try {
    assert.equal(markRepliesSeen(identity(), "me", HEAD, ["r2"], 20), false);
    assert.equal(markRepliesSeen(identity(8), "me", HEAD, ["r3"], 30), false);
    assert.deepEqual(listRepliesSeenForTests(), [
      { ...identity(), account: "me", headSha: HEAD, ids: ["r1"], at: 10 },
    ]);
    assert.deepEqual(seenIds(bindViewerReplies([item(["r1", "r2"])], me)), [
      "r1",
    ]);
  } finally {
    rmSync(path, { recursive: true, force: true });
    rmSync(`${path}.tmp`, { force: true });
  }
});

test("read state is the account's own", () => {
  markRepliesSeen(identity(), "other", HEAD, ["r1"]);
  assert.deepEqual(seenIds(bindViewerReplies([item(["r1"])], me)), []);
});

test("evidence read as another login, or with no login proven, is dropped", () => {
  const items = [item(["r1"])];
  assert.equal(
    bindViewerReplies(items, () => "someone-else")[0]?.viewerReplies,
    undefined,
  );
  assert.equal(
    bindViewerReplies(items, () => null)[0]?.viewerReplies,
    undefined,
  );
  // Forgejo states no account: nothing to bind evidence to.
  assert.equal(
    bindViewerReplies([item(["r1"], { provider: "forgejo" })], me)[0]
      ?.viewerReplies,
    undefined,
  );
  // An item without evidence keeps its identity.
  const plain = { ...item([]), viewerReplies: undefined };
  const { viewerReplies: _none, ...bare } = plain;
  const untouched = [bare];
  assert.equal(bindViewerReplies(untouched, me), untouched);
});

test("nothing is recorded without a proven account", () => {
  assert.equal(markRepliesSeen(identity(), null, HEAD, ["r1"]), false);
  assert.equal(markRepliesSeen(identity(), undefined, HEAD, ["r1"]), false);
  assert.equal(existsSync(path), false);
});

test("a missing file is empty and writes nothing", () => {
  assert.deepEqual(listRepliesSeenForTests(), []);
  assert.equal(existsSync(path), false);
});

test("a corrupt file is copied aside and its readable records kept", () => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      seen: [
        {
          ...identity(),
          account: "me",
          headSha: HEAD,
          ids: ["r1"],
          at: 5,
        },
        { broken: true },
      ],
    }),
  );
  assert.deepEqual(
    listRepliesSeenForTests().map((record) => record.ids),
    [["r1"]],
  );
  const asides = readdirSync(dirname(path)).filter((name) =>
    name.startsWith(`${basename(path)}.corrupt-`),
  );
  assert.ok(asides.length >= 1);
  // Rewritten with what was readable.
  const stored = JSON.parse(readFileSync(path, "utf8")) as { seen: unknown[] };
  assert.equal(stored.seen.length, 1);
});

test("a file that is not JSON is preserved and the store starts empty", () => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{not json");
  assert.deepEqual(listRepliesSeenForTests(), []);
  const asides = readdirSync(dirname(path)).filter((name) =>
    name.startsWith(`${basename(path)}.corrupt-`),
  );
  assert.deepEqual(
    asides.map((name) => readFileSync(`${dirname(path)}/${name}`, "utf8")),
    ["{not json"],
  );
});

test("a newer format is left untouched and the store is read-only", () => {
  mkdirSync(dirname(path), { recursive: true });
  const newer = JSON.stringify({ version: 2, seen: [], more: "future" });
  writeFileSync(path, newer);
  assert.deepEqual(listRepliesSeenForTests(), []);
  assert.equal(markRepliesSeen(identity(), "me", HEAD, ["r1"]), false);
  assert.equal(readFileSync(path, "utf8"), newer);
});

test("retiring a follow forgets its read state, every account's", () => {
  markRepliesSeen(identity(7), "me", HEAD, ["r1"]);
  markRepliesSeen(identity(7), "other", HEAD, ["r1"]);
  markRepliesSeen(identity(8), "me", HEAD, ["r2"]);
  forgetRepliesSeen([identity(7)]);
  unloadRepliesSeenForTests();
  assert.deepEqual(
    listRepliesSeenForTests().map((record) => record.number),
    [8],
  );
});

test("the store is bounded: the least recently marked records go first", () => {
  for (let number = 1; number <= 501; number += 1)
    markRepliesSeen(identity(number), "me", HEAD, ["r"], number);
  const numbers = listRepliesSeenForTests().map((record) => record.number);
  assert.equal(numbers.length, 500);
  assert.equal(numbers.includes(1), false);
  assert.equal(numbers.includes(501), true);
});

/* ------------------------- replies over the cap --------------------------- */

const T0 = Date.parse("2026-12-01T00:00:00Z");

/**
 * Thread `n`: your comment, then `replies` answers from alex — read by the
 * real parser, so the cap and its unlisted ids are the production ones.
 */
function thread(n: number, replies: number) {
  const at = (offset: number) => new Date(T0 + n * 1e6 + offset).toISOString();
  return {
    comments: {
      totalCount: replies + 1,
      nodes: [
        {
          id: `me${n}`,
          author: { __typename: "User", login: "me" },
          createdAt: at(0),
          url: `u/me${n}`,
        },
        ...Array.from({ length: replies }, (_, i) => ({
          id: `r${n}-${i}`,
          author: { __typename: "User", login: "alex" },
          createdAt: at((i + 1) * 1000),
          url: `u/r${n}-${i}`,
        })),
      ],
    },
  };
}

/** The snapshot item for threads of 19, 19 and `last` replies (38 + last). */
function capped(last: number, headSha = HEAD): PullRequestInventoryItem {
  const pull: GithubViewerReplyFields = {
    reviewThreads: {
      totalCount: 3,
      nodes: [thread(0, 19), thread(1, 19), thread(2, last)],
    },
    comments: { totalCount: 0, nodes: [] },
  };
  return item([], {
    headSha,
    viewerReplies: githubViewerReplies(pull, "me", T0 - 1)!,
  });
}

/** What the wire says is unread: listed unseen plus `count` over the list. */
function unread(served: PullRequestInventoryItem): {
  listed: string[];
  unlisted: number;
} {
  const part = served.viewerReplies!.threads;
  return {
    listed: part.replies
      .filter((entry) => !entry.seen)
      .map((entry) => entry.id),
    unlisted: part.count - part.replies.length,
  };
}

function serve(
  snapshotItem: PullRequestInventoryItem,
): PullRequestInventoryItem {
  return bindViewerReplies([snapshotItem], me)[0]!;
}

test("a read reply pushed off the list by a newer one stays read", () => {
  // 50 replies, all listed, all read.
  const first = serve(capped(12));
  assert.equal(first.viewerReplies!.threads.count, 50);
  markRepliesSeen(identity(), "me", HEAD, unread(first).listed);
  assert.deepEqual(unread(serve(capped(12))), { listed: [], unlisted: 0 });

  // The 51st arrives: the oldest (read) reply leaves the list. One is new.
  const second = serve(capped(13));
  assert.deepEqual(unread(second), { listed: ["r2-12"], unlisted: 0 });
  // The unlisted ids never reach the wire.
  assert.equal(JSON.stringify(second).includes("unlistedIds"), false);
  assert.equal(JSON.stringify(second).includes('"r0-0"'), false);

  // Viewing it leaves nothing unread.
  markRepliesSeen(identity(), "me", HEAD, unread(second).listed);
  assert.deepEqual(unread(serve(capped(13))), { listed: [], unlisted: 0 });
});

test("marking the unlisted replies on their head clears them", () => {
  // 60 found on a fresh head: 50 listed, 10 unlisted, all unread.
  const snapshot = capped(22);
  assert.deepEqual(unread(serve(snapshot)).unlisted, 10);
  const unlisted = unlistedReplyIds(snapshot, "Me", HEAD.toUpperCase());
  assert.equal(unlisted.length, 10);
  // Only for the account the evidence was read for, on its head.
  assert.deepEqual(unlistedReplyIds(snapshot, "bob", HEAD), []);
  assert.deepEqual(unlistedReplyIds(snapshot, null, HEAD), []);
  assert.deepEqual(unlistedReplyIds(snapshot, "me", NEW_HEAD), []);

  markRepliesSeen(identity(), "me", HEAD, [
    ...unread(serve(snapshot)).listed,
    ...unlisted,
  ]);
  assert.deepEqual(unread(serve(snapshot)), { listed: [], unlisted: 0 });
});

test("a new head starts a fresh record: unread is what is unread on it", () => {
  markRepliesSeen(identity(), "me", HEAD, [
    ...unread(serve(capped(13))).listed,
    ...unlistedReplyIds(capped(13), "me", HEAD),
  ]);
  assert.deepEqual(unread(serve(capped(13))), { listed: [], unlisted: 0 });

  // A push: every reply found is unread on the new head, unlisted included,
  // and nothing more than was found.
  const moved = serve(capped(13, NEW_HEAD));
  assert.equal(unread(moved).listed.length, 50);
  assert.equal(unread(moved).unlisted, 1);

  // Read everything on the new head: the old head's ids are gone, the new
  // head's all kept, and the row is caught up.
  markRepliesSeen(identity(), "me", NEW_HEAD, [
    ...unread(moved).listed,
    ...unlistedReplyIds(capped(13, NEW_HEAD), "me", NEW_HEAD),
  ]);
  assert.equal(listRepliesSeenForTests()[0]?.headSha, NEW_HEAD);
  assert.equal(listRepliesSeenForTests()[0]?.ids.length, 51);
  assert.deepEqual(unread(serve(capped(13, NEW_HEAD))), {
    listed: [],
    unlisted: 0,
  });
  // Then only a genuinely new reply is unread.
  assert.deepEqual(unread(serve(capped(14, NEW_HEAD))), {
    listed: ["r2-13"],
    unlisted: 0,
  });
});

test("a record holds every reply one read can find", () => {
  const ids = Array.from({ length: 30 * 20 + 30 }, (_, i) => `id${i}`);
  markRepliesSeen(identity(), "me", HEAD, ids);
  assert.equal(listRepliesSeenForTests()[0]?.ids.length, ids.length);
  // Marking again keeps a re-marked id as the newest mark.
  const more = Array.from({ length: 100 }, (_, i) => `more${i}`);
  markRepliesSeen(identity(), "me", HEAD, ["id0", ...more]);
  assert.equal(listRepliesSeenForTests()[0]?.ids.includes("id0"), true);
});
