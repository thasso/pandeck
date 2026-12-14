/**
 * The Forgejo pull-request provider in client mode (Task-1607 plan v03, AC5
 * and AC10): with the gateway's transport installed and no local token, a
 * pull request is created through `forgejo.api`, and the viewer's team ids
 * are cached under the gateway login that answered, never under another
 * one. The link is a stub; nothing goes out by `fetch`.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  ForgejoGatewayAnswer,
  ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import {
  forgetGatewayForgejoInstance,
  rememberGatewayForgejoInstance,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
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
  vi.restoreAllMocks();
});

/** The gateway: `answer` decides each body, `loginOf` each answer's login. */
function gateway(
  answer: (request: ForgejoGatewayRequest) => unknown,
  loginOf: (request: ForgejoGatewayRequest) => string,
) {
  const sent: ForgejoGatewayRequest[] = [];
  handle = installRemoteForgejo({
    call(request) {
      sent.push(request);
      const result: ForgejoGatewayAnswer = {
        status: request.method === "POST" ? 201 : 200,
        totalCount: null,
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
