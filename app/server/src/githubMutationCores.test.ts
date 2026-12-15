import { afterEach, expect, test, vi } from "vitest";
import {
  applyBranchDelete,
  GithubBranchDeleteAllFailed,
  githubDeleteBranchAt,
} from "./githubBranchDelete.ts";
import {
  GithubGraphqlError,
  GithubHttpError,
  resolveAuthenticatedLogin,
  type GithubTokenConfig,
} from "./githubClient.ts";
import {
  applyIssueMutation,
  prepareIssueMutation,
} from "./githubIssueMutate.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  GithubWriteHttpError,
} from "./githubMutationErrors.ts";
import { cleanLogins, isSelfAlias } from "./githubMutationNames.ts";
import { applyRerun, prepareRerun } from "./githubRerunRun.ts";

const config: GithubTokenConfig = {
  token: "fake-mutation-token",
  apiBaseUrl: "https://api.github.com",
  stateless: true,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function answer(...responses: Response[]) {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return () =>
    fetch.mock.calls.map(([url, init]) => [
      init.method,
      new URL(url).pathname,
      init.body,
    ]);
}

afterEach(() => vi.unstubAllGlobals());

test("rerun prepare makes only reads; its POST alone carries typed upstream rejection reasons", async () => {
  const upstream = {
    message: "Validation failed",
    errors: [
      { message: "Run is stale" },
      { code: "ignored" },
      "not a message",
      null,
    ],
  };
  const calls = answer(
    json({ status: "completed", conclusion: "failure" }),
    json({ status: "completed", run_id: 55 }),
    json(upstream, 422),
  );
  const prepared = await prepareRerun(config, {
    owner: "acme",
    repo: "app",
    runId: 55,
    jobId: 9,
  });
  expect(calls()).toEqual([
    ["GET", "/repos/acme/app/actions/runs/55", undefined],
    ["GET", "/repos/acme/app/actions/jobs/9", undefined],
  ]);
  const result = applyRerun(config, prepared);
  await expect(result).rejects.toBeInstanceOf(GithubWriteHttpError);
  await expect(result).rejects.toMatchObject({
    status: 422,
    reasons: ["Validation failed", "Run is stale"],
    message:
      'GitHub API returned HTTP 422 for POST /repos/acme/app/actions/jobs/9/rerun: {"message":"Validation failed","errors":[{"message":"Run is stale"},{"code":"ignored"},"not a message",null]}',
  });
  expect(calls().at(-1)).toEqual([
    "POST",
    "/repos/acme/app/actions/jobs/9/rerun",
    "{}",
  ]);
});

test("a rerun prepare HTTP error has bounded internal text but is not a write rejection", async () => {
  const rawBody = "x".repeat(20_000);
  answer(new Response(rawBody, { status: 422 }));
  const error: unknown = await prepareRerun(config, {
    owner: "acme",
    repo: "app",
    runId: 55,
  }).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GithubHttpError);
  expect(error).not.toBeInstanceOf(GithubWriteHttpError);
  expect(error).toHaveProperty("responseText", "x".repeat(16_384));
  expect(Object.keys(error as object)).not.toContain("responseText");
  expect(error).toHaveProperty(
    "message",
    `GitHub API returned HTTP 422 for GET /repos/acme/app/actions/runs/55: ${"x".repeat(400)}`,
  );
});

test("issue title preparation skips the snapshot by default and maps a partial write through the hook", async () => {
  const calls = answer(json({}), json({ message: "Access denied" }, 422));
  const body = await prepareIssueMutation(
    config,
    {
      owner: "acme",
      repo: "app",
      operation: "edit",
      number: 7,
      title: "Retitled",
      addAssignees: ["octo"],
      removeLabels: ["bug"],
    },
    { resolveSelf: resolveAuthenticatedLogin },
  );
  expect(calls()).toEqual([]);
  expect(body).toStrictEqual({
    kind: "githubIssue",
    repo: "acme/app",
    operation: "edit",
    number: 7,
    title: "Retitled",
    addAssignees: ["octo"],
    removeLabels: ["bug"],
  });
  const describeError = vi.fn((error: unknown) => {
    expect(error).toBeInstanceOf(GithubWriteHttpError);
    expect(error).toHaveProperty("reasons", ["Access denied"]);
    return "GitHub refused the assignment.";
  });
  const result = applyIssueMutation(config, body, { describeError });
  await expect(result).rejects.toBeInstanceOf(GithubMutationError);
  await expect(result).rejects.toHaveProperty(
    "message",
    "GitHub refused the assignment. — already applied: retitle",
  );
  expect(describeError).toHaveBeenCalledOnce();
  expect(calls()).toEqual([
    ["PATCH", "/repos/acme/app/issues/7", '{"title":"Retitled"}'],
    ["POST", "/repos/acme/app/issues/7/assignees", '{"assignees":["octo"]}'],
  ]);
});

test("branch apply marks a GraphQL write rejection before joining its described row failure", async () => {
  answer(
    json({ default_branch: "main", node_id: "R_app" }),
    json({ commit: { sha: "a".repeat(40) } }),
    json({ errors: [{ message: "Moved" }, { message: "Try again" }] }),
  );
  const items = [{ branch: "topic", headSha: "a".repeat(40) }];
  const describeError = vi.fn((error: unknown) => {
    expect(error).toBeInstanceOf(GithubGraphqlError);
    expect(error).toBeInstanceOf(GithubWriteGraphqlError);
    expect(error).toHaveProperty("reasons", ["Moved", "Try again"]);
    expect(error).toHaveProperty(
      "message",
      "GitHub GraphQL query failed: Moved; Try again",
    );
    return "Ref changed.";
  });
  const result = applyBranchDelete(config, "acme/app", items, {
    describeError,
  });
  await expect(result).rejects.toBeInstanceOf(GithubBranchDeleteAllFailed);
  await expect(result).rejects.toHaveProperty("message", "Ref changed.");
  expect(items[0]).toHaveProperty("error", "Ref changed.");
  expect(describeError).toHaveBeenCalledOnce();
});

test("branch apply bounds GraphQL reasons metadata without changing the diagnostic", async () => {
  const messages = Array.from(
    { length: 100 },
    (_, index) => `${index}: ${"x".repeat(1_000)}`,
  );
  answer(
    json({ default_branch: "main", node_id: "R_app" }),
    json({ commit: { sha: "a".repeat(40) } }),
    json({ errors: messages.map((message) => ({ message })) }),
  );
  const describeError = vi.fn((error: unknown) => {
    expect(error).toBeInstanceOf(GithubWriteGraphqlError);
    expect(error).toHaveProperty("reasons");
    const reasons = (error as GithubGraphqlError).reasons;
    expect(reasons.length).toBeLessThanOrEqual(32);
    expect(
      reasons.reduce((total, reason) => total + reason.length, 0),
    ).toBeLessThanOrEqual(16 * 1024);
    expect(Object.keys(error as object)).not.toContain("reasons");
    expect(error).toHaveProperty(
      "message",
      `GitHub GraphQL query failed: ${messages.join("; ")}`,
    );
    return "Ref changed.";
  });
  const result = applyBranchDelete(
    config,
    "acme/app",
    [{ branch: "topic", headSha: "a".repeat(40) }],
    { describeError },
  );
  await expect(result).rejects.toBeInstanceOf(GithubBranchDeleteAllFailed);
  expect(describeError).toHaveBeenCalledOnce();
});

test("branch apply truncates an oversized GraphQL reason in metadata", async () => {
  const message = "x".repeat(20 * 1024);
  answer(
    json({ default_branch: "main", node_id: "R_app" }),
    json({ commit: { sha: "a".repeat(40) } }),
    json({ errors: [{ message }] }),
  );
  const describeError = vi.fn((error: unknown) => {
    expect(error).toBeInstanceOf(GithubWriteGraphqlError);
    const reasons = (error as GithubGraphqlError).reasons;
    expect(reasons).toEqual([message.slice(0, 16 * 1024)]);
    expect(error).toHaveProperty(
      "message",
      `GitHub GraphQL query failed: ${message}`,
    );
    return "Ref changed.";
  });
  const result = applyBranchDelete(
    config,
    "acme/app",
    [{ branch: "topic", headSha: "a".repeat(40) }],
    { describeError },
  );
  await expect(result).rejects.toBeInstanceOf(GithubBranchDeleteAllFailed);
  expect(describeError).toHaveBeenCalledOnce();
});

test("branch apply cutoff marks the remaining rows without reading or writing them", async () => {
  const calls = answer(
    json({ default_branch: "main", node_id: "R_app" }),
    json({ commit: { sha: "a".repeat(40) } }),
    json({ data: { updateRefs: { clientMutationId: null } } }),
  );
  const stopBefore = vi
    .fn<() => string | undefined>()
    .mockReturnValueOnce(undefined)
    .mockReturnValue("Stopped.");
  const result = await applyBranchDelete(
    config,
    "acme/app",
    [
      { branch: "first", headSha: "a".repeat(40) },
      { branch: "second", headSha: "b".repeat(40) },
      { branch: "third", headSha: "c".repeat(40) },
    ],
    { describeError: String, stopBefore },
  );
  expect(result.resultSummary).toBe(
    "Deleted first in acme/app; failed: Stopped.; failed: Stopped.",
  );
  expect(result.failed).toEqual([
    { branch: "second", headSha: "b".repeat(40), error: "Stopped." },
    { branch: "third", headSha: "c".repeat(40), error: "Stopped." },
  ]);
  expect(calls().map(([method, path]) => [method, path])).toEqual([
    ["GET", "/repos/acme/app"],
    ["GET", "/repos/acme/app/branches/first"],
    ["POST", "/graphql"],
  ]);
});

test("existing gitHosting and PR helper exports still point at the shared implementations", async () => {
  const hosting = await import("./gitHosting.ts");
  const pr = await import("./tools/github/githubPrWriteTools.ts");
  expect(hosting.githubDeleteBranchAt).toBe(githubDeleteBranchAt);
  expect(pr.cleanLogins).toBe(cleanLogins);
  expect(pr.isSelfAlias).toBe(isSelfAlias);
});
