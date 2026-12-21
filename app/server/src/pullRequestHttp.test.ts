import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
import {
  resetPullRequestInventorySnapshotForTests,
  writePullRequestInventorySnapshot,
} from "./pullRequestInventorySnapshot.ts";

const hoisted = vi.hoisted(() => ({ provider: vi.fn(), checkout: vi.fn() }));
vi.mock("./gitHosting.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gitHosting.ts")>();
  return { ...actual, hostingProviderForRepo: hoisted.provider };
});
// The background rebuild is what the checkout answer must not wait on, so it
// has to be ON here, as it is on the dev server.
vi.mock("./config.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.ts")>()),
  BACKGROUND_PR_SYNC_ENABLED: true,
}));
vi.mock("./pullRequestViewCheckout.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pullRequestViewCheckout.ts")>()),
  checkoutPullRequestFromView: hoisted.checkout,
}));

const { handlePullRequestApi } = await import("./pullRequestHttp.ts");
const {
  resetPullRequestInventorySyncForTests,
  setPullRequestInventorySyncOperationsForTests,
} = await import("./pullRequestInventorySync.ts");

function item(): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://git.example/acme/pa",
    number: 7,
    url: "https://git.example/acme/pa/pulls/7",
    title: "Pull 7",
    headBranch: "feature-7",
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
  };
}

beforeEach(() => {
  resetPullRequestInventorySnapshotForTests();
  hoisted.provider.mockReset();
  hoisted.checkout.mockReset();
});
afterEach(() => {
  resetPullRequestInventorySnapshotForTests();
  resetPullRequestInventorySyncForTests();
});

async function getInventory(): Promise<{ status: number; body: unknown }> {
  let status = 0;
  let body = "";
  const req = { method: "GET" } as IncomingMessage;
  const res = {
    writeHead(next: number) {
      status = next;
      return this;
    },
    end(value?: string) {
      body = value ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  await handlePullRequestApi(
    req,
    res,
    new URL("http://localhost/api/pull-requests"),
    () => ({ "content-type": "application/json" }),
  );
  return { status, body: JSON.parse(body) as unknown };
}

test("a cold inventory is a successful loading answer with no provider call", async () => {
  assert.deepEqual(await getInventory(), {
    status: 200,
    body: { status: "cold", items: [], fetchedAt: null },
  });
  assert.equal(hoisted.provider.mock.calls.length, 0);
});

test("GET serves the persisted snapshot without a provider call", async () => {
  writePullRequestInventorySnapshot({
    version: 1,
    builtAt: 200,
    projects: { pa: { fetchedAt: 123, items: [item()] } },
  });

  assert.deepEqual(await getInventory(), {
    status: 200,
    body: { status: "ready", items: [item()], fetchedAt: 123 },
  });
  assert.equal(hoisted.provider.mock.calls.length, 0);
});

async function callRefresh(
  method: string,
): Promise<{ status: number; body: unknown }> {
  let status = 0;
  let body = "";
  const res = {
    writeHead(next: number) {
      status = next;
      return this;
    },
    end(value?: string) {
      body = value ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  await handlePullRequestApi(
    { method } as IncomingMessage,
    res,
    new URL("http://localhost/api/pull-requests/refresh"),
    () => ({ "content-type": "application/json" }),
  );
  return { status, body: JSON.parse(body) as unknown };
}

test("POST refresh rebuilds from the providers and answers the written snapshot", async () => {
  let written: unknown;
  setPullRequestInventorySyncOperationsForTests({
    build: async () => ({
      items: [item()],
      projectIds: ["pa"],
      failedProjectIds: [],
    }),
    read: () => null,
    write: (snapshot) => {
      written = snapshot;
    },
    now: () => 456,
  });

  assert.deepEqual(await callRefresh("POST"), {
    status: 200,
    body: { status: "ready", items: [item()], fetchedAt: 456 },
  });
  assert.deepEqual(written, {
    version: 1,
    builtAt: 456,
    projects: { pa: { items: [item()], fetchedAt: 456 } },
  });
});

test("a refresh no provider answered is a failure, not an empty inventory", async () => {
  setPullRequestInventorySyncOperationsForTests({
    build: async () => ({
      items: [],
      projectIds: ["pa"],
      failedProjectIds: ["pa"],
    }),
    read: () => null,
    write: () => {
      throw new Error("must not write");
    },
    now: () => 456,
  });

  const answer = await callRefresh("POST");
  assert.equal(answer.status, 500);
  assert.match(
    (answer.body as { error: string }).error,
    /No pull request provider answered/,
  );
});

test("refresh is POST only", async () => {
  assert.equal((await callRefresh("GET")).status, 405);
});

test("the conversation route refuses an incomplete identity before any provider read", async () => {
  let status = 0;
  const res = {
    writeHead(next: number) {
      status = next;
      return this;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;
  await handlePullRequestApi(
    { method: "GET" } as IncomingMessage,
    res,
    new URL(
      "http://localhost/api/pull-requests/conversation?projectId=pa&provider=github&number=7",
    ),
    () => ({ "content-type": "application/json" }),
  );
  assert.equal(status, 400);
});

// `mergeRequestId` ends up in a provider URL path segment, so anything but an
// opaque id is refused at the edge, before any provider read.
test("the check route refuses a malformed mergeRequestId before any provider read", async () => {
  const { Readable } = await import("node:stream");
  for (const mergeRequestId of ["../stacks/3", "a".repeat(129), 42, ""]) {
    let status = 0;
    let body = "";
    const req = Object.assign(
      Readable.from([
        Buffer.from(
          JSON.stringify({
            projectId: "pa",
            provider: "github",
            repositoryKey: "acme/pa",
            number: 7,
            mergeRequestId,
          }),
        ),
      ]),
      { method: "POST", headers: {} },
    ) as unknown as IncomingMessage;
    const res = {
      writeHead(next: number) {
        status = next;
        return this;
      },
      end(value?: string) {
        body = value ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    await handlePullRequestApi(
      req,
      res,
      new URL("http://localhost/api/pull-requests/check"),
      () => ({ "content-type": "application/json" }),
    );
    assert.equal(status, 400, String(mergeRequestId));
    assert.match(body, /Invalid mergeRequestId/);
  }
  assert.equal(hoisted.provider.mock.calls.length, 0);
});

async function postCheckout(): Promise<{ status: number; body: unknown }> {
  const { Readable } = await import("node:stream");
  let status = 0;
  let body = "";
  const req = Object.assign(
    Readable.from([
      Buffer.from(
        JSON.stringify({
          projectId: "pa",
          provider: "forgejo",
          repositoryKey: "acme/pa",
          number: 7,
        }),
      ),
    ]),
    { method: "POST", headers: {} },
  ) as unknown as IncomingMessage;
  const res = {
    writeHead(next: number) {
      status = next;
      return this;
    },
    end(value?: string) {
      body = value ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  await handlePullRequestApi(
    req,
    res,
    new URL("http://localhost/api/pull-requests/checkout"),
    () => ({ "content-type": "application/json" }),
  );
  return { status, body: JSON.parse(body) as unknown };
}

test("the checkout answers at once and leaves the inventory rebuild running behind it", async () => {
  // A rebuild that never finishes: the old answer waited up to two seconds on
  // it, which is the wait Review's draft would now show as "Preparing".
  let builds = 0;
  setPullRequestInventorySyncOperationsForTests({
    build: () => {
      builds += 1;
      return new Promise(() => {});
    },
    read: () => null,
    write: () => {},
    now: () => 1,
  });
  const response = {
    number: 7,
    headBranch: "feature-7",
    outcome: {
      status: "already-current",
      worktreeId: "wt-7",
      branch: "feature-7",
      head: "a".repeat(40),
      base: {
        branch: "main",
        pullRequestBase: "main",
        matchesPullRequestBase: true,
      },
      taskIds: [],
    },
  };
  hoisted.checkout.mockResolvedValue(response);
  vi.useFakeTimers();
  try {
    // No timer is advanced: an answer that raced a two-second deadline would
    // never settle here.
    const answer = await postCheckout();
    assert.deepEqual(answer, { status: 200, body: response });
    // ...and the rebuild was still started, in the background.
    assert.equal(builds, 1);
  } finally {
    vi.useRealTimers();
  }
});

async function postRepliesSeen(
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const { Readable } = await import("node:stream");
  let status = 0;
  let text = "";
  const req = Object.assign(
    Readable.from([Buffer.from(JSON.stringify(body))]),
    {
      method: "POST",
      headers: {},
    },
  ) as unknown as IncomingMessage;
  const res = {
    writeHead(next: number) {
      status = next;
      return this;
    },
    end(value?: string) {
      text = value ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  await handlePullRequestApi(
    req,
    res,
    new URL("http://localhost/api/pull-requests/replies-seen"),
    () => ({ "content-type": "application/json" }),
  );
  return { status, body: JSON.parse(text) as unknown };
}

test("replies-seen validates the head and ids before recording anything", async () => {
  const identity = {
    projectId: "pa",
    provider: "github",
    repositoryKey: "acme/pa",
    number: 7,
  };
  for (const bad of [
    { ...identity, headSha: "abc", ids: ["r1"] },
    { ...identity, headSha: "a".repeat(40), ids: [] },
    { ...identity, headSha: "a".repeat(40), ids: [42] },
    { ...identity, headSha: "a".repeat(40), ids: ["x".repeat(201)] },
    { ...identity, number: 0, headSha: "a".repeat(40), ids: ["r1"] },
  ]) {
    const answer = await postRepliesSeen(bad);
    assert.equal(answer.status, 400, JSON.stringify(bad).slice(0, 80));
  }
  // Well-formed, but no GitHub login is proven in tests: nothing recorded.
  const answer = await postRepliesSeen({
    ...identity,
    headSha: "A".repeat(40),
    ids: ["r1"],
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { recorded: false });
});

test("replies-seen with unlisted marks the snapshot's unlisted replies on that head only", async () => {
  const { setFollowViewerLoginForTests } =
    await import("./pullRequestInventory.ts");
  const { listRepliesSeenForTests, resetRepliesSeenForTests } =
    await import("./pullRequestRepliesSeen.ts");
  const head = "c".repeat(40);
  const identity = {
    projectId: "pa",
    provider: "github",
    repositoryKey: "acme/pa",
    number: 7,
  };
  const reply = (id: string) => ({ id, at: 1, url: `u/${id}` });
  // As stored: the unlisted ids ride on the snapshot item, never the wire.
  const stored = {
    ...item(),
    provider: "github",
    repoWebUrl: "https://github.com/acme/pa",
    url: "https://github.com/acme/pa/pull/7",
    mine: false,
    headSha: head,
    viewerReplies: {
      login: "me",
      threads: {
        replies: [reply("listed")],
        count: 3,
        unlistedIds: ["old1", "old2"],
        incomplete: "truncated",
      },
      comments: { replies: [], count: 2, unlistedIds: ["oldc"] },
    },
  } as PullRequestInventoryItem;
  writePullRequestInventorySnapshot({
    version: 1,
    builtAt: 200,
    projects: { pa: { fetchedAt: 123, items: [stored] } },
  });
  setFollowViewerLoginForTests(() => "me");
  resetRepliesSeenForTests();
  try {
    // Another head: the snapshot's unlisted ids are not that head's.
    assert.deepEqual(
      (
        await postRepliesSeen({
          ...identity,
          headSha: "d".repeat(40),
          ids: [],
          unlisted: true,
        })
      ).body,
      { recorded: false },
    );
    assert.deepEqual(listRepliesSeenForTests(), []);

    // `unlisted` must be `true` when present.
    assert.equal(
      (
        await postRepliesSeen({
          ...identity,
          headSha: head,
          ids: ["listed"],
          unlisted: 1,
        })
      ).status,
      400,
    );

    const answer = await postRepliesSeen({
      ...identity,
      headSha: head,
      ids: ["listed"],
      unlisted: true,
    });
    assert.deepEqual(answer.body, { recorded: true });
    assert.deepEqual(listRepliesSeenForTests()[0]?.ids.sort(), [
      "listed",
      "old1",
      "old2",
      "oldc",
    ]);

    // Served: nothing unread, and no unlisted id on the wire.
    const { pullRequestInventoryResponse, readPullRequestInventorySnapshot } =
      await import("./pullRequestInventorySnapshot.ts");
    const served = pullRequestInventoryResponse(
      readPullRequestInventorySnapshot()!,
      () => "me",
    );
    const replies = served.items[0]?.viewerReplies;
    assert.equal(replies?.threads.count, 1);
    assert.equal(replies?.comments.count, 0);
    assert.equal(replies?.threads.replies[0]?.seen, true);
    assert.equal(JSON.stringify(served).includes("unlistedIds"), false);
  } finally {
    setFollowViewerLoginForTests(undefined);
    resetRepliesSeenForTests();
  }
});
