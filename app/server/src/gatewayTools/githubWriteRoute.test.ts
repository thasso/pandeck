import { afterEach, expect, test, vi } from "vitest";
import { githubWriteRoute, type GithubAccess } from "./github.ts";

const APP = "fake-write-route-app-user-token";
const PAT = "fake-route-only-pat";
const target = { owner: "acme", repo: "public" };
type User = Awaited<ReturnType<GithubAccess["user"]>>;
type Pat = Awaited<ReturnType<GithubAccess["pat"]>>;
const user = (id?: number): User => ({
  kind: "ok",
  credential: {
    login: "dev",
    ...(id !== undefined ? { githubUserId: id } : {}),
    accessToken: APP,
  },
});
const pat = (id: number): Pat => ({
  kind: "ok",
  pat: { login: "dev", githubUserId: id, token: PAT },
});
const absent = { kind: "absent" } as const;
const locked = { kind: "locked" } as const;
const unavailable = { kind: "unavailable" } as const;
const rejected = { kind: "rejected" } as const;

function route(
  u: User,
  p?: Pat,
  coverage: "covered" | "uncovered" | "unknown" = "uncovered",
) {
  // The read preflight would say visible. A write must not send it.
  const fetch = vi.fn(
    async () => new Response('{"private":false}', { status: 200 }),
  );
  vi.stubGlobal("fetch", fetch);
  const githubCoverage = vi.fn<NonNullable<GithubAccess["coverage"]>>(
    async () => coverage,
  );
  const words: string[] = [];
  const signal = new AbortController().signal;
  const access: GithubAccess = {
    user: async () => u,
    pat: async () => p ?? { kind: "off" },
    coverage: githubCoverage,
    routed: (word) => words.push(word),
  };
  return {
    choose: () => githubWriteRoute(access, signal, target),
    fetch,
    githubCoverage,
    signal,
    words,
  };
}
afterEach(() => vi.unstubAllGlobals());

test("a visible public repository that C′ says is uncovered uses the R0-proven PAT without a preflight", async () => {
  const call = route(user(101), pat(101));
  await expect(call.choose()).resolves.toMatchObject({
    via: "pat",
    config: { token: PAT, stateless: true },
  });
  expect(call.githubCoverage).toHaveBeenCalledExactlyOnceWith(
    APP,
    target,
    call.signal,
  );
  expect(call.fetch).not.toHaveBeenCalled();
  expect(call.words).toEqual(["pat"]);
});

test.each(["covered", "unknown"] as const)(
  "C′ %s keeps the user token, even with an unproven PAT",
  async (coverage) => {
    const call = route(user(), pat(202), coverage);
    await expect(call.choose()).resolves.toMatchObject({
      via: "user",
      config: { token: APP },
    });
    expect(call.githubCoverage).toHaveBeenCalledExactlyOnceWith(
      APP,
      target,
      call.signal,
    );
    expect(call.fetch).not.toHaveBeenCalled();
    expect(call.words).toEqual(["user"]);
  },
);

test.each([
  ["off", undefined, undefined],
  ["absent", absent, undefined],
  ["locked", locked, true],
  ["unavailable", unavailable, true],
] as const)(
  "PAT %s does not trigger a coverage probe",
  async (_name, record, patUnavailable) => {
    const call = route(user(101), record);
    expect((await call.choose()).patUnavailable).toBe(patUnavailable);
    expect(call.githubCoverage).not.toHaveBeenCalled();
    expect(call.fetch).not.toHaveBeenCalled();
    expect(call.words).toEqual(["user"]);
  },
);

test.each([
  [
    "another user's PAT",
    user(102),
    "other_user",
    "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway's page.",
    1,
  ],
  [
    "id-less user view",
    user(),
    "none",
    "The vault did not answer; try again.",
    1,
  ],
  [
    "rejected user view",
    rejected,
    "unproven",
    "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page.",
    0,
  ],
  ["locked user view", locked, "none", "The vault is locked.", 0],
] as const)(
  "refuses %s before content requests",
  async (_name, view, word, message, checks) => {
    const call = route(view, pat(101));
    await expect(call.choose()).rejects.toHaveProperty("message", message);
    expect(call.githubCoverage).toHaveBeenCalledTimes(checks);
    expect(call.fetch).not.toHaveBeenCalled();
    expect(call.words).toEqual([word]);
  },
);

test("absence of an App connection proves the PAT without a coverage probe", async () => {
  const call = route(absent, pat(101));
  await expect(call.choose()).resolves.toMatchObject({
    via: "pat",
    config: { token: PAT },
  });
  expect(call.githubCoverage).not.toHaveBeenCalled();
  expect(call.fetch).not.toHaveBeenCalled();
  expect(call.words).toEqual(["pat"]);
});
