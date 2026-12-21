/**
 * The Forgejo pull-request provider in client mode (Task-1607 plan v03, AC5
 * and AC10): with the gateway's transport installed and no local token, a
 * pull request is created through `forgejo.api`, and the viewer's team ids
 * are cached under the gateway login that answered, never under another
 * one. The link is a stub; nothing goes out by `fetch`.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  forgejoRequest,
  type ForgejoGatewayAnswer,
  type ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import {
  currentForgejoViewerLogin,
  forgetGatewayForgejoInstance,
  getForgejoConfigIfAvailable,
  rememberGatewayForgejoInstance,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { forgetForgejoViewerReviews } from "./forgejoViewerReview.ts";
import { hostingProviderFor } from "./gitHosting.ts";
import {
  installRemoteForgejo,
  type RemoteForgejoHandle,
} from "./remoteForgejo.ts";

const INSTANCE = "https://git.example.test";

let handle: RemoteForgejoHandle | undefined;
let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  updateForgejoSettings({ enabled: true, baseUrl: INSTANCE, token: "" });
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  forgetForgejoViewerReviews();
  vi.restoreAllMocks();
});

/** The gateway: `answer` decides each body, `loginOf` each answer's login. */
function gateway(
  answer: (request: ForgejoGatewayRequest) => unknown,
  loginOf: (request: ForgejoGatewayRequest) => string,
  totalCountOf: (request: ForgejoGatewayRequest) => number | null = () => null,
) {
  const sent: ForgejoGatewayRequest[] = [];
  handle = installRemoteForgejo({
    call(request) {
      sent.push(request);
      const result: ForgejoGatewayAnswer = {
        status: request.method === "POST" ? 201 : 200,
        totalCount: totalCountOf(request),
        location: null,
        body: Buffer.from(JSON.stringify(answer(request))),
        truncated: false,
        login: loginOf(request),
      };
      return Promise.resolve({ ok: true, answer: result });
    },
  });
  handle.connected(true);
  return sent;
}

const PULL = {
  number: 7,
  html_url: `${INSTANCE}/acme/app/pulls/7`,
  title: "Add the thing",
  state: "open",
  head: { ref: "feature", sha: "abc" },
  base: { ref: "main" },
  user: { login: "alice" },
  requested_reviewers_teams: [{ id: 3, name: "core" }],
};

test("AC5: a pull request is created through the gateway with no local token", async () => {
  const sent = gateway(
    () => PULL,
    () => "alice",
  );
  const provider = hostingProviderFor({
    service: "forgejo",
    owner: "acme",
    repo: "app",
  });
  const created = await provider.createPullRequest({
    title: "Add the thing",
    body: "Why.",
    head: "feature",
    base: "main",
  });
  expect(created.number).toBe(7);
  expect(sent).toEqual([
    {
      instance: INSTANCE,
      method: "POST",
      path: "/repos/acme/app/pulls",
      query: {},
      body: {
        title: "Add the thing",
        body: "Why.",
        head: "feature",
        base: "main",
      },
      mode: "json",
    },
  ]);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("F004: renamed account uses the authenticated login while record metadata stays old", async () => {
  const login = "renamed-alice";
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login, id: 17 };
      if (request.path === "/user/teams") return [{ id: 3 }];
      return [
        {
          ...PULL,
          user: { login },
          requested_reviewers: [{ login }],
          assignees: [{ login }],
        },
      ];
    },
    () => "old-rename-alice",
  );
  const list = () =>
    hostingProviderFor({
      service: "forgejo",
      owner: "acme",
      repo: "app",
    }).listOpenPullRequests();
  for (let i = 0; i < 2; i++) {
    expect((await list())?.[0]).toMatchObject({
      mine: true,
      reviewRequested: true,
      assignedToMe: true,
      teamReviewRequests: ["core"],
    });
  }
  expect(sent.filter((request) => request.path === "/user")).toHaveLength(2);
  expect(sent.filter((request) => request.path === "/user/teams")).toHaveLength(
    1,
  );
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("F003: equal logins and team ids on different instances do not share memberships", async () => {
  const second = "https://second.example.test/forgejo";
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login: "instance-alice" };
      if (request.path === "/user/teams")
        return request.instance === INSTANCE ? [{ id: 3 }] : [];
      return [PULL];
    },
    () => "instance-alice",
  );
  const list = () =>
    hostingProviderFor({
      service: "forgejo",
      owner: "acme",
      repo: "app",
    }).listOpenPullRequests();
  try {
    expect((await list())?.[0]?.teamReviewRequests).toEqual(["core"]);
    rememberGatewayForgejoInstance(second);
    expect((await list())?.[0]?.teamReviewRequests).toEqual([]);
    expect(
      sent
        .filter((request) => request.path === "/user/teams")
        .map((request) => request.instance),
    ).toEqual([INSTANCE, second]);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    forgetGatewayForgejoInstance();
  }
});

test("AC10: team ids are cached under the answering login; another login's answer is neither kept nor used", async () => {
  let login = "alice";
  let teamsLogin: string | null = null;
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login, id: 1 };
      if (request.path === "/user/teams") return [{ id: 3 }];
      return [PULL];
    },
    (request) =>
      request.path === "/user/teams" && teamsLogin ? teamsLogin : login,
  );
  const list = () =>
    hostingProviderFor({
      service: "forgejo",
      owner: "acme",
      repo: "app",
    }).listOpenPullRequests();
  const teamCalls = () =>
    sent.filter((request) => request.path === "/user/teams").length;

  const first = await list();
  expect(first?.[0]?.mine).toBe(true);
  expect(first?.[0]?.teamReviewRequests).toEqual(["core"]);
  await list();
  expect(teamCalls()).toBe(1);

  // The gateway's token now belongs to bob, and his teams answer arrives as
  // carol's: not his, so neither cached nor shown.
  login = "bob";
  teamsLogin = "carol";
  const swapped = await list();
  expect(swapped?.[0]?.mine).toBe(false);
  expect(swapped?.[0]?.teamReviewRequests).toBeUndefined();
  expect(teamCalls()).toBe(2);
  // Not cached: the next list asks again, and bob's own answer is kept. The
  // login was freshly resolved as bob on the first swapped list.
  teamsLogin = null;
  const settled = await list();
  expect(settled?.[0]?.mine).toBe(false);
  expect(settled?.[0]?.teamReviewRequests).toEqual(["core"]);
  await list();
  expect(teamCalls()).toBe(3);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("followed pull requests are re-read one by one; an unreadable one stays unanswered", async () => {
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login: "bob", id: 2 };
      if (request.path === "/user/teams") return [];
      if (request.path === "/repos/acme/app/pulls/7")
        return { ...PULL, requested_reviewers: [{ login: "bob" }] };
      if (request.path === "/repos/acme/app/pulls/8")
        return { ...PULL, number: 8, state: "closed", merged: true };
      return {};
    },
    () => "bob",
  );
  const answers = await hostingProviderFor({
    service: "forgejo",
    owner: "acme",
    repo: "app",
  }).readPullRequests!([7, 8, 9]);
  expect(answers.get(7)).toMatchObject({
    state: "open",
    pull: { number: 7, reviewRequested: true, mine: false },
  });
  expect(answers.get(8)?.state).toBe("merged");
  // Unanswered is unknown, never closed.
  expect(answers.has(9)).toBe(false);
  expect(
    sent.filter((request) => request.path.startsWith("/repos/")).length,
  ).toBe(3);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("A2-F2: a re-read without a known lifecycle state proves nothing, never closed", async () => {
  gateway(
    (request) => {
      if (request.path === "/user") return { login: "bob", id: 2 };
      if (request.path === "/user/teams") return [];
      if (request.path === "/repos/acme/app/pulls/7") {
        const { state: _state, ...noState } = PULL;
        return noState;
      }
      if (request.path === "/repos/acme/app/pulls/8")
        return { ...PULL, number: 8, state: "archived" };
      if (request.path === "/repos/acme/app/pulls/9")
        return { ...PULL, number: 9, state: "closed", merged: false };
      return {};
    },
    () => "bob",
  );
  const answers = await hostingProviderFor({
    service: "forgejo",
    owner: "acme",
    repo: "app",
  }).readPullRequests!([7, 8, 9]);
  expect(answers.has(7)).toBe(false);
  expect(answers.has(8)).toBe(false);
  expect(answers.get(9)?.state).toBe("closed");
});

test("A2-F3: an aborted re-read starts no further request", async () => {
  const controller = new AbortController();
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login: "bob", id: 2 };
      if (request.path === "/user/teams") return [];
      // The budget runs out while the first pull request is answered.
      if (request.path.startsWith("/repos/acme/app/pulls/")) controller.abort();
      return { ...PULL, number: Number(request.path.split("/").pop()) };
    },
    () => "bob",
  );
  await hostingProviderFor({
    service: "forgejo",
    owner: "acme",
    repo: "app",
  }).readPullRequests!([7, 8, 9], { signal: controller.signal }).catch(
    () => undefined,
  );
  expect(
    sent.filter((request) => request.path.startsWith("/repos/acme/app/pulls/"))
      .length,
  ).toBe(1);
});

test("A4: each listed pull request carries your Forgejo reviews, read as the account that listed it", async () => {
  const reviewsOf: Record<string, unknown[]> = {
    "/repos/acme/app/pulls/7/reviews": [
      {
        id: 11,
        user: { login: "Bob" },
        state: "REQUEST_CHANGES",
        submitted_at: "2026-12-01T10:00:00Z",
        commit_id: "A".repeat(40),
      },
      {
        id: 12,
        user: { login: "alice" },
        state: "APPROVED",
        submitted_at: "2026-12-02T10:00:00Z",
        commit_id: "b".repeat(40),
      },
    ],
    "/repos/acme/app/pulls/8/reviews": [],
  };
  let login = "bob";
  const sent = gateway(
    (request) => {
      if (request.path === "/user") return { login };
      if (request.path === "/user/teams") return [];
      if (request.path in reviewsOf) return reviewsOf[request.path];
      return [
        PULL,
        { ...PULL, number: 8, html_url: `${INSTANCE}/acme/app/pulls/8` },
        {
          ...PULL,
          number: 9,
          html_url: `${INSTANCE}/acme/app/pulls/9`,
          user: { login: "bob" },
        },
      ];
    },
    () => login,
    (request) =>
      request.path in reviewsOf ? reviewsOf[request.path]!.length : null,
  );
  const pulls = await hostingProviderFor({
    service: "forgejo",
    owner: "acme",
    repo: "app",
  }).listOpenPullRequests();
  const byNumber = new Map(pulls?.map((pull) => [pull.number, pull]));

  const changes = {
    id: "11",
    verdict: "changes-requested",
    submittedAt: Date.parse("2026-12-01T10:00:00Z"),
    commitSha: "a".repeat(40),
  };
  expect(byNumber.get(7)?.viewerReview).toEqual({
    login: "bob",
    latest: changes,
    standing: changes,
  });
  expect(byNumber.get(8)?.viewerReview).toEqual({
    login: "bob",
    latest: null,
    standing: null,
  });
  // Your own pull request: nothing reads your review of it, so none is read.
  expect(byNumber.get(9)?.mine).toBe(true);
  expect(byNumber.get(9)?.viewerReview).toBeUndefined();
  expect(
    sent.filter((request) => request.path.endsWith("/reviews")),
  ).toHaveLength(2);
  expect(fetchSpy).not.toHaveBeenCalled();

  // The login the evidence is bound to is the one proven for the config now.
  const repoWebUrl = `${INSTANCE}/acme/app`;
  expect(currentForgejoViewerLogin(repoWebUrl)).toBe("bob");
  expect(currentForgejoViewerLogin("https://elsewhere.test/acme/app")).toBe(
    null,
  );
  // The gateway's token changed hands: unproven until "you" are asked again.
  login = "carol";
  await forgejoRequest(getForgejoConfigIfAvailable()!, "GET", "/version");
  expect(currentForgejoViewerLogin(repoWebUrl)).toBe(null);
});
