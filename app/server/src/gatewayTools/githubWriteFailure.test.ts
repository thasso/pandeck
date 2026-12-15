import { expect, test } from "vitest";
import { GithubHttpError, GithubOriginRefusal } from "../githubClient.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  GithubWriteHttpError,
} from "../githubMutationErrors.ts";
import { ToolError } from "./descriptor.ts";
import type { GithubRoute } from "./github.ts";
import { runGithubWrite } from "./githubWriteCall.ts";
import { githubWriteFailure } from "./githubWriteFailure.ts";
import { runWrite } from "./writeCall.ts";

const fixtureBearer = "fixture-bearer-".repeat(4);
const user: GithubRoute = {
  config: {
    token: fixtureBearer,
    apiBaseUrl: "https://api.github.com",
    stateless: true,
  },
  via: "user",
  login: "dev",
};
const pat: GithubRoute = { ...user, via: "pat" };
const raw =
  "GitHub API returned HTTP for POST /repos/acme/app: raw upstream body";
const read = (status: number) => new GithubHttpError(status, raw);
const write = (status: number, body: unknown) =>
  new GithubWriteHttpError(
    new GithubHttpError(status, raw, JSON.stringify(body)),
  );

for (const phase of ["prepare", "apply"] as const) {
  test.each([
    [
      new GithubMutationError("Branch release is protected."),
      user,
      "Branch release is protected.",
    ],
    [
      read(401),
      user,
      "GitHub rejected the credential; reconnect GitHub on the gateway's page.",
    ],
    [
      read(401),
      pat,
      "GitHub rejected the personal access token; replace it on the gateway's page.",
    ],
    [
      write(403, { message: "not public" }),
      user,
      "GitHub refused the request: permission, SSO or rate limit.",
    ],
    [
      read(429),
      pat,
      "GitHub refused the request: permission, SSO or rate limit.",
    ],
    [
      write(422, {
        message: "Validation failed",
        errors: [{ message: "Bad label" }],
      }),
      user,
      "GitHub refused the change (HTTP 422): Validation failed; Bad label",
    ],
    [
      write(422, { errors: [{ code: "invalid" }] }),
      user,
      "GitHub refused the change (HTTP 422).",
    ],
    [
      read(404),
      user,
      "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.",
    ],
    [
      read(404),
      { ...user, patUnavailable: true },
      "GitHub found nothing there, or your GitHub connection cannot see it, and the personal access token on the gateway is unavailable right now.",
    ],
    [write(500, { message: "not public" }), user, "GitHub answered HTTP 500."],
    [
      new GithubWriteGraphqlError(raw, ["Moved", "Actual error"]),
      user,
      "GitHub refused the change: Moved; Actual error",
    ],
    [new GithubWriteGraphqlError(raw), user, "GitHub refused the change."],
    [
      new GithubOriginRefusal("redirect"),
      pat,
      "GitHub answered with a redirect that is not followed.",
    ],
    [
      new GithubOriginRefusal("url"),
      user,
      "The GitHub client sends this token only to https://api.github.com.",
    ],
    [
      new TypeError("Network failure"),
      user,
      phase === "prepare"
        ? "The request to GitHub failed."
        : "The request to GitHub failed; the change may or may not have been applied.",
    ],
    [
      new DOMException("operation timed out", "TimeoutError"),
      user,
      phase === "prepare"
        ? "The request to GitHub failed."
        : "The request to GitHub failed; the change may or may not have been applied.",
    ],
  ] as const)(`${phase}: %s`, (error, route, expected) => {
    expect(githubWriteFailure(error, route, phase)).toBe(expected);
  });

  test(`${phase}: reasons redact token pieces before capping`, () => {
    const prefix = "GitHub refused the change (HTTP 422): [redacted] ";
    const text = githubWriteFailure(
      write(422, {
        message: `${fixtureBearer.slice(4, 24)} ${"x".repeat(800)}`,
      }),
      user,
      phase,
    );
    expect(text).toBe(prefix + "x".repeat(499 - prefix.length) + "…");
  });

  test(`${phase}: an abort by name or by phase signal is rethrown`, () => {
    const abort = new DOMException("cancelled", "AbortError");
    const ordinary = new Error("request error after caller abort");
    expect(() => githubWriteFailure(abort, user, phase)).toThrow(abort);
    expect(() =>
      githubWriteFailure(ordinary, user, phase, [AbortSignal.abort()]),
    ).toThrow(ordinary);
  });
}

test("the GitHub adapter maps a lone apply error to ToolError", async () => {
  const ctx = {
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 45_000,
    github: {
      user: async () => ({
        kind: "ok" as const,
        credential: { login: "dev", accessToken: fixtureBearer },
      }),
      pat: async () => ({ kind: "off" as const }),
      routed: () => {},
    },
  };
  const result = runGithubWrite(ctx, { owner: "acme", repo: "app" }, () => ({
    prepare: async () => 55,
    apply: async () => {
      throw write(422, { message: "Run is stale" });
    },
  }));
  await expect(result).rejects.toBeInstanceOf(ToolError);
  await expect(result).rejects.toHaveProperty(
    "message",
    "GitHub refused the change (HTTP 422): Run is stale",
  );
});

test("a product without an apply mapper still rethrows non-all-failed errors unchanged", async () => {
  const error = new Error("atlassian apply fixture");
  const result = runWrite(
    {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 45_000,
      credential: async () => ({ accessToken: fixtureBearer }),
    },
    {
      prepareTooLong: "prepare too long",
      nothingWritten: " nothing sent",
      prepareRefusalFallback: "prepare failed",
      allFailedFallback: "apply failed",
      configOf: (credential) => credential,
      describeError: String,
      isAllFailed: (_error): _error is Error => false,
    },
    () => ({
      prepare: async () => 1,
      apply: async () => {
        throw error;
      },
    }),
  );
  await expect(result).rejects.toBe(error);
});
