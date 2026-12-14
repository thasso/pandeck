/**
 * The edge's `/mcp`-only `github_get_ref_checks` (Task-1551 B1 V2): its
 * descriptor; for answers under the excerpt cap the same text as Pandeck's
 * local tool for the same GitHub answers (the local baselines in
 * `tools/github/githubTools.test.ts`, written out again here as literals);
 * over the cap each run's excerpt cut with `outputTruncated`; a maximal
 * answer measured as the host measures it; the empty ref refused before
 * any credential read; the route word for a visible and an invisible
 * repository; a 404's fixed text.
 *
 * Every token, login, id and repository is fake; the personal access token
 * is built at run time from parts, never written whole.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { encodeGithubPatRecord, githubPatKind } from "../gateway/githubPat.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import {
  githubGetRefChecksEdge,
  REF_CHECKS_OUTPUT_CHARS,
} from "./githubRefChecks.ts";
import { EDGE_TOOLS } from "./tools.ts";

const NAME = "github_get_ref_checks";
const USER_TOKEN = "FAKE-USER-TOKEN-T1551-REFCHECKS";
/** A classic token's shape, its prefix joined at run time. */
const PAT = ["gh", "p_"].join("") + "FAKEPATT1551REFCHECKS".padEnd(40, "0");
const ME = { login: "acme-dev", id: 101 };
const CLIENT_ID = "client-ref-checks-1";
const REPO = "acme/app";

const NOT_FOUND =
  "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.";
const EMPTY_REF = "ref must be a non-empty branch, tag, or commit SHA.";

/** A caller with a proven connection and a same-id token, counting reads. */
function callerOf(): ToolCaller & { reads: string[] } {
  const reads: string[] = [];
  return {
    clientId: CLIENT_ID,
    reads,
    exposed: () => true,
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve({
        ok: true,
        credential: JSON.stringify({
          kind: "github-oauth",
          login: ME.login,
          githubUserId: ME.id,
          accessToken: USER_TOKEN,
        }),
      });
    },
    githubPat: () => {
      reads.push("github-pat");
      return Promise.resolve({
        ok: true,
        credential: encodeGithubPatRecord({
          login: ME.login,
          githubUserId: ME.id,
          tokenKind: githubPatKind(PAT)!,
          token: PAT,
          addedAt: 1_900_000_000_000,
        }),
      });
    },
  };
}

/**
 * GitHub as a `fetch` stub. The repository preflight answers `preflight`
 * by credential (200 when absent); `/check-runs` and `/status` answer
 * `runs` and `statuses`, or `read` as a status. Each request is recorded
 * as `<credential> <path>`.
 */
function stubGithub(answers: {
  runs?: unknown;
  statuses?: unknown;
  preflight?: { user?: number; pat?: number };
  read?: number;
}) {
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = new URL(
          String(input instanceof Request ? input.url : input),
        );
        const authorization = new Headers(init?.headers).get("authorization");
        const who =
          authorization === `Bearer ${USER_TOKEN}`
            ? "user"
            : authorization === `Bearer ${PAT}`
              ? "pat"
              : "other";
        seen.push(`${who} ${url.pathname}`);
        const respond = (status: number, body: unknown) =>
          Promise.resolve(
            new Response(
              JSON.stringify(status >= 400 ? { message: "fake" } : body),
              {
                status,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        if (url.pathname === `/repos/${REPO}`) {
          const code =
            who === "user" || who === "pat"
              ? (answers.preflight?.[who] ?? 200)
              : 401;
          return respond(code, { full_name: REPO });
        }
        if (answers.read !== undefined) return respond(answers.read, {});
        if (url.pathname.endsWith("/check-runs"))
          return respond(200, answers.runs ?? { check_runs: [] });
        if (url.pathname.endsWith("/status"))
          return respond(200, answers.statuses ?? { statuses: [] });
        throw new Error("unexpected request");
      },
    ),
  );
  return seen;
}

function hostOf() {
  const lines: string[] = [];
  return {
    host: createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) }),
    lines,
  };
}

async function mcpCall(args: Record<string, unknown>) {
  const { host, lines } = hostOf();
  const caller = callerOf();
  const answer = await host.mcpCall(NAME, args, caller);
  return { answer, lines, reads: caller.reads };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the descriptor", () => {
  test("an /mcp-only GitHub read with the snapshot schema, repo and ref only", () => {
    assert.equal(githubGetRefChecksEdge.name, NAME);
    assert.equal(githubGetRefChecksEdge.integration, "github");
    assert.equal(githubGetRefChecksEdge.effect, "read");
    assert.equal(githubGetRefChecksEdge.actionKey, "github:read");
    assert.equal(githubGetRefChecksEdge.mcpOnly, true);
    assert.equal(githubGetRefChecksEdge.clientOnly, undefined);
    assert.deepEqual(
      Object.keys(githubGetRefChecksEdge.inputSchema.properties ?? {}),
      ["repo", "ref"],
    );
    assert.deepEqual(githubGetRefChecksEdge.inputSchema.required, [
      "repo",
      "ref",
    ]);
    assert.equal(
      githubGetRefChecksEdge.inputSchema.additionalProperties,
      false,
    );
    assert.equal(REF_CHECKS_OUTPUT_CHARS, 1_000);
    assert.equal(githubGetRefChecksEdge.maxResultChars, 1_000_000);
  });
});

describe("under the cap: the local tool's baselines, written out again", () => {
  test.each([
    {
      runs: [
        {
          name: "ci",
          status: "completed",
          conclusion: "success",
          html_url: "https://ci/1",
        },
      ],
      statuses: [{ context: "legacy", state: "success", description: null }],
      total: 1,
      text: '{"repo":"acme/app","ref":"main","state":"success","total":2,"url":"https://ci/1","checkRuns":[{"name":"ci","status":"completed","conclusion":"success","url":"https://ci/1"}],"statuses":[{"context":"legacy","state":"success"}]}',
    },
    {
      runs: [{ name: "ci", status: "in_progress" }],
      statuses: [],
      total: 2,
      text: '{"repo":"acme/app","ref":"main","state":"pending","total":2,"truncated":true,"url":null,"checkRuns":[{"name":"ci","status":"in_progress"}],"statuses":[]}',
    },
    {
      runs: [],
      statuses: [],
      total: 0,
      text: '{"repo":"acme/app","ref":"main","state":"neutral","total":0,"url":null,"checkRuns":[],"statuses":[]}',
    },
  ])("$text", async ({ runs, statuses, total, text }) => {
    const seen = stubGithub({
      runs: { total_count: total, check_runs: runs },
      statuses: { statuses },
    });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.deepEqual(answer, { ok: true, text });
    assert.deepEqual(seen, [
      "user /repos/acme/app",
      "user /repos/acme/app/commits/main/check-runs",
      "user /repos/acme/app/commits/main/status",
    ]);
  });

  test("an excerpt at the cap is whole and unmarked", async () => {
    stubGithub({
      runs: {
        check_runs: [
          {
            name: "ci",
            status: "completed",
            conclusion: "failure",
            output: { text: "x".repeat(1_000) },
          },
        ],
      },
    });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok);
    assert.deepEqual(JSON.parse(answer.text).checkRuns, [
      {
        name: "ci",
        status: "completed",
        conclusion: "failure",
        output: "x".repeat(1_000),
      },
    ]);
  });
});

describe("over the cap", () => {
  test("each run's excerpt is cut at 1,000 characters and marked; an uncut run is not", async () => {
    stubGithub({
      runs: {
        total_count: 2,
        check_runs: [
          {
            id: 7,
            name: "lint",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/app/runs/7",
            app: { name: "GitHub Actions", slug: "github-actions" },
            output: { title: "Lint", summary: "y".repeat(1_500) },
          },
          {
            name: "short",
            status: "completed",
            conclusion: "success",
            output: { title: "ok" },
          },
        ],
      },
    });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok);
    assert.deepEqual(JSON.parse(answer.text), {
      repo: "acme/app",
      ref: "main",
      state: "failure",
      total: 2,
      url: "https://github.com/acme/app/runs/7",
      checkRuns: [
        {
          id: 7,
          name: "lint",
          status: "completed",
          conclusion: "failure",
          url: "https://github.com/acme/app/runs/7",
          app: "GitHub Actions",
          appSlug: "github-actions",
          output: ("Lint\n" + "y".repeat(1_500)).slice(0, 1_000),
          outputTruncated: true,
        },
        {
          name: "short",
          status: "completed",
          conclusion: "success",
          output: "ok",
        },
      ],
      statuses: [],
    });
  });

  test("a cut never ends on half a surrogate pair", async () => {
    stubGithub({
      runs: {
        check_runs: [
          {
            name: "emoji",
            status: "completed",
            conclusion: "success",
            output: { text: "a" + "😀".repeat(600) },
          },
        ],
      },
    });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok);
    const [run] = JSON.parse(answer.text).checkRuns;
    assert.equal(run.output, "a" + "😀".repeat(499));
    assert.equal(run.outputTruncated, true);
  });

  test("the maximal answer: 100 runs at the cap and 100 statuses, escape-heavy and long, fit maxResultChars", async () => {
    // Quotes, backslashes, control characters and a non-BMP character:
    // each JSON-escapes to more than its own length.
    const heavy = (n: number) =>
      '"\\\u0001\u001f😀'.repeat(Math.ceil(n / 6)).slice(0, n);
    stubGithub({
      runs: {
        total_count: 1_000,
        check_runs: Array.from({ length: 100 }, (_, i) => ({
          id: 9_000_000_000 + i,
          name: heavy(256),
          status: "in_progress",
          conclusion: "action_required",
          html_url: `https://github.com/acme/app/runs/${heavy(512)}`,
          app: { name: heavy(128), slug: heavy(128) },
          output: {
            title: heavy(256),
            summary: heavy(4_000),
            text: heavy(4_000),
          },
        })),
      },
      statuses: {
        statuses: Array.from({ length: 100 }, () => ({
          context: heavy(256),
          state: "failure",
          target_url: `https://ci.example/${heavy(512)}`,
          // GitHub keeps at most 140 characters of a status's description.
          description: heavy(140),
        })),
      },
    });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok, JSON.stringify(answer));
    const payload = JSON.parse(answer.text);
    assert.equal(payload.checkRuns.length, 100);
    assert.equal(payload.statuses.length, 100);
    for (const run of payload.checkRuns) {
      assert.equal(run.outputTruncated, true);
      assert.ok(run.output.length <= REF_CHECKS_OUTPUT_CHARS);
      assert.ok(run.output.length >= REF_CHECKS_OUTPUT_CHARS - 1);
    }
    // The host's measure: the text is `JSON.stringify(result)`.
    assert.equal(answer.text.length, 907_383);
    assert.ok(answer.text.length <= githubGetRefChecksEdge.maxResultChars!);
  });
});

describe("refusals and routes", () => {
  test("an empty or blank ref is refused with the literal text before any credential read", async () => {
    for (const ref of ["", "   "]) {
      const seen = stubGithub({});
      const { answer, reads } = await mcpCall({ repo: REPO, ref });
      assert.equal(answer.ok, false);
      assert.equal(!answer.ok && answer.message, EMPTY_REF);
      assert.deepEqual(reads, []);
      assert.deepEqual(seen, []);
      vi.unstubAllGlobals();
    }
  });

  test("a visible repository goes by the user token, logged user", async () => {
    const seen = stubGithub({});
    const { answer, lines } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok);
    assert.deepEqual(seen, [
      "user /repos/acme/app",
      "user /repos/acme/app/commits/main/check-runs",
      "user /repos/acme/app/commits/main/status",
    ]);
    assert.deepEqual(
      lines.filter((line) => line.startsWith("github route ")),
      [`github route ${NAME} client ${CLIENT_ID} user`],
    );
  });

  test("a repository the connection cannot see goes by a same-id token, logged pat", async () => {
    const seen = stubGithub({ preflight: { user: 404 } });
    const { answer, lines } = await mcpCall({ repo: REPO, ref: "main" });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.deepEqual(seen.slice(-2), [
      "pat /repos/acme/app/commits/main/check-runs",
      "pat /repos/acme/app/commits/main/status",
    ]);
    assert.deepEqual(
      lines.filter((line) => line.startsWith("github route ")),
      [`github route ${NAME} client ${CLIENT_ID} pat`],
    );
    for (const line of lines) {
      assert.ok(!line.includes(USER_TOKEN));
      assert.ok(!line.includes(PAT));
    }
  });

  test("a 404 from GitHub answers the fixed not-found text", async () => {
    stubGithub({ read: 404 });
    const { answer } = await mcpCall({ repo: REPO, ref: "main" });
    assert.deepEqual(
      { ok: answer.ok, message: !answer.ok && answer.message },
      { ok: false, message: NOT_FOUND },
    );
  });

  test("the client link does not know the name", async () => {
    const seen = stubGithub({});
    const { host } = hostOf();
    const caller = callerOf();
    assert.deepEqual(
      await host.callForClient(NAME, { repo: REPO, ref: "main" }, caller),
      { ok: false, code: "unknown_tool", message: "No such tool." },
    );
    assert.deepEqual(caller.reads, []);
    assert.deepEqual(seen, []);
  });
});
