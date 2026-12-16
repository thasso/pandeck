/**
 * Task-1630 V3 (F1): the close answer's facts come from the operation's
 * structured outcome, never from its summary. The real host, route, runner
 * and prepare run; only `applyClose` answers from a script, so its summary
 * can contradict its facts in either direction.
 */
import { afterEach, expect, test, vi } from "vitest";
import { FAKE_GITHUB_USER } from "../test/githubFake.ts";
import { createToolHost } from "./host.ts";
import { EDGE_TOOLS } from "./tools.ts";

type Outcome = {
  resultSummary: string;
  resultUrl: string;
  close: { closed: boolean; commentPosted: boolean; branchDeleted?: boolean };
};

const scripted = vi.hoisted(() => ({ outcome: undefined as unknown }));

vi.mock("../githubPullRequestMutate.ts", async (original) => {
  const actual =
    await original<typeof import("../githubPullRequestMutate.ts")>();
  return {
    ...actual,
    applyClose: async () => scripted.outcome,
  };
});

const pullUrl = "https://github.com/acme/app/pull/7";
const bearerFixture = "test-bearer-".repeat(4);

afterEach(() => {
  scripted.outcome = undefined;
  vi.unstubAllGlobals();
});

/** Close #7 with `applyClose` answering `outcome`; prepare reads for real. */
async function close(
  args: object,
  outcome: Outcome,
  token: string = bearerFixture,
) {
  scripted.outcome = outcome;
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return Response.json({
        number: 7,
        state: "open",
        draft: false,
        merged: false,
        head: {
          ref: "topic",
          sha: "a".repeat(40),
          repo: { full_name: "acme/app" },
        },
        base: { ref: "main" },
      });
    }),
  );
  const host = createToolHost(EDGE_TOOLS, { log: () => {} });
  const answer = await host.mcpCall(
    "github_close_pull_request",
    { repo: "acme/app", number: 7, ...args },
    {
      clientId: "client-test",
      exposed: () => true,
      credential: async () => ({
        ok: true as const,
        credential: JSON.stringify({
          kind: "github-oauth",
          login: "dev",
          githubUserId: FAKE_GITHUB_USER.id,
          accessToken: token,
        }),
      }),
    },
  );
  // Only the prepare's proposal read reached GitHub; apply was the script.
  expect(requests).toStrictEqual(["GET /repos/acme/app/pulls/7"]);
  return answer;
}

const ok = (answer: object) => ({ ok: true, text: JSON.stringify(answer) });

test("a summary that starts with Closed does not make an unconfirmed close closed", async () => {
  const summary =
    "Closed #7 without merging. Posted the comment. Deleted topic.";
  expect(
    await close(
      { comment: "Bye", deleteBranch: true },
      {
        resultSummary: summary,
        resultUrl: pullUrl,
        close: { closed: false, commentPosted: false, branchDeleted: false },
      },
    ),
  ).toStrictEqual(
    ok({
      repo: "acme/app",
      number: 7,
      closed: false,
      commentPosted: false,
      branchDeleted: false,
      summary,
      url: pullUrl,
    }),
  );
});

test("a warning summary does not make a confirmed close, comment and deletion false", async () => {
  const summary =
    "Warning: sent the close for #7, but nothing was closed. Warning: kept topic (closure was not confirmed).";
  expect(
    await close(
      { comment: "Bye", deleteBranch: true },
      {
        resultSummary: summary,
        resultUrl: pullUrl,
        close: { closed: true, commentPosted: true, branchDeleted: true },
      },
    ),
  ).toStrictEqual(
    ok({
      repo: "acme/app",
      number: 7,
      closed: true,
      commentPosted: true,
      branchDeleted: true,
      summary,
      url: pullUrl,
    }),
  );
});

test("branchDeleted is answered only when the outcome reports it, whatever the summary says", async () => {
  const summary = "Closed #7 without merging. Deleted topic.";
  expect(
    await close(
      {},
      {
        resultSummary: summary,
        resultUrl: pullUrl,
        close: { closed: true, commentPosted: false },
      },
    ),
  ).toStrictEqual(
    ok({
      repo: "acme/app",
      number: 7,
      closed: true,
      commentPosted: false,
      summary,
      url: pullUrl,
    }),
  );
});

test("the shrink fallback keeps the outcome's facts under a contradicting summary", async () => {
  // A token that only the joined answer spells forces the fallback answer.
  expect(
    await close(
      { deleteBranch: true },
      {
        resultSummary: "Closed #7 without merging.",
        resultUrl: pullUrl,
        close: { closed: false, commentPosted: true, branchDeleted: false },
      },
      '"summary":"Closed',
    ),
  ).toStrictEqual(
    ok({
      repo: "acme/app",
      number: 7,
      closed: false,
      commentPosted: true,
      branchDeleted: false,
      summary: "GitHub applied the change.",
    }),
  );
});
