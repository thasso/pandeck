/**
 * `forgejo.api`'s edge (Task-1607 plan v03, AC6-AC9 and AC11): the closed
 * allowlist built from every Forgejo call Pandeck makes (the call-site
 * checklist below), the instance check before any I/O, the token only to the
 * pinned instance and no redirect followed, base64 bodies with per-entry
 * bounds and the serialized ceiling, byte-preserving downloads, slots owned
 * by the output, cancel, and the log line, against a loopback Forgejo
 * (`test/forgejoFake.ts`) and a stub vault. Every token and name is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import type { MethodContext } from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import {
  FORGEJO_FAKE_HOST,
  FORGEJO_FAKE_TOKEN,
  forgejoBytes,
  forgejoJson,
  startForgejoFake,
  type ForgejoFake,
} from "../test/forgejoFake.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import {
  FORGEJO_API_FAILURES,
  decodeForgejoApiAnswer,
  decodeForgejoApiRequest,
  encodeForgejoApiAnswer,
  forgejoApiAnswerBytes,
} from "./clientMethods.ts";
import {
  FORGEJO_API_IDS,
  createForgejoApi,
  matchForgejoApi,
  type ForgejoApiLimits,
} from "./forgejoApi.ts";
import { encodeForgejoTokenRecord } from "./forgejoToken.ts";
import {
  forgejoInstanceOf,
  normalizeForgejoInstance,
} from "../../../shared/forgejoInstance.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const MIB = 1024 * 1024;
const INSTANCE = `https://${FORGEJO_FAKE_HOST}`;
const LOGIN = "fake-forgejo-user";
const CLIENT = { id: "c_fake1", userId: "u1" };
const LOG_RE = /^forgejo\.api: [a-zA-Z.]+ (\d{3}|[a-z_]+) \d+ms$/;

type Request = Record<string, unknown> & { method: string; path: string };

const payloadOf = (request: Request): Payload => ({
  json: { instance: INSTANCE, ...request },
});

const record = (
  fields: Partial<{ baseUrl: string; token: string; login: string }> = {},
): IntegrationRecord => ({
  ok: true,
  credential: encodeForgejoTokenRecord({
    baseUrl: fields.baseUrl ?? INSTANCE,
    login: fields.login ?? LOGIN,
    forgejoUserId: 7,
    token: fields.token ?? FORGEJO_FAKE_TOKEN,
    addedAt: 1_900_000_000_000,
  }),
});

interface StubVault {
  calls: string[];
  integrationGet(
    userId: string,
    integration: string,
    options?: { signal?: AbortSignal },
  ): Promise<IntegrationRecord>;
}

function stubVault(
  answer: () => Promise<IntegrationRecord> = () => Promise.resolve(record()),
): StubVault {
  const calls: string[] = [];
  return {
    calls,
    integrationGet(userId, integration) {
      calls.push(`${userId} ${integration}`);
      return answer();
    },
  };
}

let fake: ForgejoFake;
beforeAll(async () => {
  fake = await startForgejoFake();
}, 60_000);
afterEach(() => fake.reset());
afterAll(() => fake.close());

function edge(
  vault: StubVault = stubVault(),
  options: {
    instance?: string | null;
    limits?: Partial<ForgejoApiLimits>;
  } = {},
) {
  const logs: string[] = [];
  const api = createForgejoApi({
    vault: vault as never,
    instance:
      options.instance === null ? undefined : (options.instance ?? INSTANCE),
    log: (line) => logs.push(line),
    endpoint: fake.endpoint,
    limits: options.limits,
  });
  return { api, logs, vault };
}

/** The call's typed failure; fails the test when it answers. */
async function failure(call: Promise<Payload>): Promise<WorkerMethodError> {
  try {
    await call;
  } catch (err) {
    assert.ok(err instanceof WorkerMethodError, String(err));
    return err;
  }
  assert.fail("the call answered");
}

const signal = () => new AbortController().signal;

/** The decoded answer, read as Pandeck will (body bound 53.4 MiB). */
const answerOf = (payload: Payload, maxBodyBytes = 40 * MIB) =>
  decodeForgejoApiAnswer(payload, maxBodyBytes);

/** A settle hook that never flushes until told to. */
function heldOutput() {
  const settles: Array<() => void> = [];
  const bounds: Array<{ ms: number; reason: string }> = [];
  const context: MethodContext = {
    onSettled(fn, drain) {
      settles.push(fn);
      bounds.push(drain);
    },
  };
  return { context, settles, bounds };
}

// --- the allowlist: one request per call site ------------------------------

const R = "/repos/fake-owner/fake-repo";

/**
 * The call-site checklist (plan v03 "Allowlist"): every
 * `forgejoRequest`/`forgejoPaginate` call at 994d8b88 → its entry, each
 * request as that call sends it (paging adds `page` and `limit`).
 */
const CHECKLIST: Array<[site: string, id: string, request: Request]> = [
  [
    "forgejoSettings.ts testForgejoSettings",
    "version.get",
    { method: "GET", path: "/version" },
  ],
  [
    "forgejoSettings.ts testForgejoSettings",
    "user.get",
    { method: "GET", path: "/user" },
  ],
  [
    "forgejoClient.ts resolveForgejoLogin",
    "user.get",
    { method: "GET", path: "/user" },
  ],
  [
    "forgejoClient.ts forgejoRefChecks",
    "commits.status",
    {
      method: "GET",
      path: `${R}/commits/feature%2Fx/status`,
      query: { limit: "100" },
    },
  ],
  [
    "gitHosting.ts forgejoPullRequestConversation pull",
    "pulls.get",
    { method: "GET", path: `${R}/pulls/12` },
  ],
  [
    "gitHosting.ts forgejoPullRequestConversation comments",
    "issues.comments",
    { method: "GET", path: `${R}/issues/12/comments` },
  ],
  [
    "gitHosting.ts forgejoPullRequestConversation reviews",
    "pulls.reviews",
    { method: "GET", path: `${R}/pulls/12/reviews` },
  ],
  [
    "gitHosting.ts forgejoPullRequestConversation review comments",
    "pulls.reviewComments",
    { method: "GET", path: `${R}/pulls/12/reviews/3/comments` },
  ],
  [
    "gitHosting.ts forgejoPullRequestDescription",
    "pulls.get",
    { method: "GET", path: `${R}/pulls/12` },
  ],
  [
    "gitHosting.ts forgejoViewerTeams",
    "user.teams",
    { method: "GET", path: "/user/teams" },
  ],
  [
    "gitHosting.ts head branch check",
    "branches.get",
    { method: "GET", path: `${R}/branches/feature/x` },
  ],
  [
    "gitHosting.ts comment",
    "issues.comment",
    { method: "POST", path: `${R}/issues/12/comments`, body: { body: "c" } },
  ],
  [
    "gitHosting.ts pulls by head",
    "pulls.list",
    { method: "GET", path: `${R}/pulls`, query: { state: "all", limit: "50" } },
  ],
  [
    "gitHosting.ts delete branch",
    "branches.delete",
    { method: "DELETE", path: `${R}/branches/feature/x` },
  ],
  [
    "gitHosting.ts review",
    "pulls.reviewCreate",
    {
      method: "POST",
      path: `${R}/pulls/12/reviews`,
      body: { event: "COMMENT", body: "b" },
    },
  ],
  [
    "gitHosting.ts review comment reply",
    "pulls.reviewCommentCreate",
    {
      method: "POST",
      path: `${R}/pulls/12/reviews/3/comments`,
      body: { body: "r" },
    },
  ],
  [
    "gitHosting.ts create pull",
    "pulls.create",
    {
      method: "POST",
      path: `${R}/pulls`,
      body: { title: "t", head: "h", base: "main" },
    },
  ],
  [
    "gitHosting.ts edit title",
    "issues.update",
    { method: "PATCH", path: `${R}/issues/12`, body: { title: "t" } },
  ],
  [
    "gitHosting.ts retarget / ready / close",
    "pulls.update",
    { method: "PATCH", path: `${R}/pulls/12`, body: { base: "main" } },
  ],
  [
    "gitHosting.ts merge",
    "pulls.merge",
    { method: "POST", path: `${R}/pulls/12/merge`, body: { Do: "merge" } },
  ],
  [
    "gitHosting.ts branch head",
    "branches.get",
    { method: "GET", path: `${R}/branches/main` },
  ],
  ["gitHosting.ts repository settings", "repo.get", { method: "GET", path: R }],
  [
    "gitHosting.ts open pulls",
    "pulls.list",
    {
      method: "GET",
      path: `${R}/pulls`,
      query: { state: "open", limit: "100" },
    },
  ],
  [
    "projectCreateTool.ts repoExists / isEmpty",
    "repo.get",
    { method: "GET", path: R },
  ],
  [
    "projectCreateTool.ts create (own)",
    "user.reposCreate",
    {
      method: "POST",
      path: "/user/repos",
      body: { name: "n", auto_init: true },
    },
  ],
  [
    "projectCreateTool.ts create (org)",
    "orgs.reposCreate",
    { method: "POST", path: "/orgs/fake-org/repos", body: { name: "n" } },
  ],
  [
    "projectCreateTool.ts addReadme",
    "contents.readme",
    {
      method: "POST",
      path: `${R}/contents/README.md`,
      body: { message: "Add README", content: "aGk=" },
    },
  ],
  [
    "forgejoCiTools.ts list runs",
    "actions.runs",
    {
      method: "GET",
      path: `${R}/actions/runs`,
      query: { page: "1", limit: "20", status: "failure" },
    },
  ],
  [
    "forgejoCiTools.ts get run",
    "actions.run",
    { method: "GET", path: `${R}/actions/runs/41` },
  ],
  [
    "forgejoCiTools.ts statuses",
    "commits.statuses",
    {
      method: "GET",
      path: `${R}/commits/0123abc/statuses`,
      query: { page: "1", limit: "50" },
    },
  ],
  [
    "forgejoCiTools.ts tasks",
    "actions.tasks",
    {
      method: "GET",
      path: `${R}/actions/tasks`,
      query: { page: "1", limit: "50" },
    },
  ],
  [
    "forgejoReleaseTools.ts existing release",
    "releases.byTag",
    { method: "GET", path: `${R}/releases/tags/v1.2.3` },
  ],
  [
    "forgejoReleaseTools.ts default branch",
    "repo.get",
    { method: "GET", path: R },
  ],
  [
    "forgejoReleaseTools.ts resolve target",
    "git.commit",
    { method: "GET", path: `${R}/git/commits/main` },
  ],
  [
    "forgejoReleaseTools.ts existing tag",
    "tags.get",
    { method: "GET", path: `${R}/tags/v1.2.3` },
  ],
  [
    "forgejoReleaseTools.ts create tag",
    "tags.create",
    { method: "POST", path: `${R}/tags`, body: { tag_name: "v1" } },
  ],
  [
    "forgejoReleaseTools.ts create release",
    "releases.create",
    { method: "POST", path: `${R}/releases`, body: { tag_name: "v1" } },
  ],
  [
    "forgejoTools.ts repos (own)",
    "user.repos",
    { method: "GET", path: "/user/repos", query: { page: "1", limit: "30" } },
  ],
  [
    "forgejoTools.ts repos (user)",
    "users.repos",
    { method: "GET", path: "/users/fake-user/repos" },
  ],
  [
    "forgejoTools.ts repos (org)",
    "orgs.repos",
    { method: "GET", path: "/orgs/fake-org/repos" },
  ],
  [
    "forgejoTools.ts search repositories",
    "repos.search",
    {
      method: "GET",
      path: "/repos/search",
      query: { q: "x", page: "1", limit: "10" },
    },
  ],
  [
    "forgejoTools.ts notifications (repeated keys)",
    "notifications.list",
    {
      method: "GET",
      path: "/notifications",
      query: {
        "status-types": ["unread", "pinned"],
        "subject-type": ["Pull"],
        all: "true",
      },
    },
  ],
  [
    "forgejoTools.ts issues (repo)",
    "issues.list",
    {
      method: "GET",
      path: `${R}/issues`,
      query: { state: "open", created_by: LOGIN },
    },
  ],
  [
    "forgejoTools.ts issues (instance)",
    "issues.search",
    {
      method: "GET",
      path: "/repos/issues/search",
      query: { review_requested: "true" },
    },
  ],
  [
    "forgejoTools.ts get issue",
    "issues.get",
    { method: "GET", path: `${R}/issues/7` },
  ],
  [
    "forgejoTools.ts issue comments",
    "issues.comments",
    { method: "GET", path: `${R}/issues/7/comments` },
  ],
  [
    "forgejoTools.ts issue timeline",
    "issues.timeline",
    { method: "GET", path: `${R}/issues/7/timeline` },
  ],
  [
    "forgejoTools.ts get pull",
    "pulls.get",
    { method: "GET", path: `${R}/pulls/12` },
  ],
  [
    "forgejoTools.ts pull commits",
    "pulls.commits",
    { method: "GET", path: `${R}/pulls/12/commits` },
  ],
  [
    "forgejoTools.ts pull files",
    "pulls.files",
    { method: "GET", path: `${R}/pulls/12/files` },
  ],
  [
    "forgejoTools.ts pull diff",
    "pulls.diff",
    { method: "GET", path: `${R}/pulls/12.diff`, mode: "text" },
  ],
  [
    "forgejoTools.ts pull patch",
    "pulls.diff",
    { method: "GET", path: `${R}/pulls/12.patch`, mode: "text" },
  ],
  [
    "forgejoTools.ts pull reviews",
    "pulls.reviews",
    { method: "GET", path: `${R}/pulls/12/reviews` },
  ],
  [
    "forgejoTools.ts review comments",
    "pulls.reviewComments",
    { method: "GET", path: `${R}/pulls/12/reviews/3/comments` },
  ],
  [
    "forgejoTools.ts get content",
    "contents.get",
    {
      method: "GET",
      path: `${R}/contents/src/a%20b/%C3%A9.txt`,
      query: { ref: "main" },
    },
  ],
  [
    "forgejoTools.ts get content (root)",
    "contents.get",
    { method: "GET", path: `${R}/contents` },
  ],
  [
    "forgejoTools.ts download_url",
    "raw.download",
    {
      method: "GET",
      path: "/fake-owner/fake-repo/raw/branch/main/bin/a%20b.bin",
      mode: "bytes",
      maxBytes: 1024,
    },
  ],
];

test("the checklist names every allowlist id, and each call site's request matches its entry", () => {
  const named = new Set(CHECKLIST.map(([, id]) => id));
  assert.deepEqual([...named].sort(), [...FORGEJO_API_IDS].sort());
  for (const [site, id, request] of CHECKLIST) {
    const decoded = decodeForgejoApiRequest(payloadOf(request));
    assert.equal(matchForgejoApi(decoded)?.id, id, site);
  }
});

/** Requests the allowlist refuses (`forgejo_not_allowed`). */
const REFUSED: Array<[why: string, request: Request]> = [
  ["repository delete", { method: "DELETE", path: R }],
  [
    "repository settings",
    { method: "PATCH", path: R, body: { private: false } },
  ],
  ["admin", { method: "GET", path: "/admin/users" }],
  ["user tokens", { method: "GET", path: "/users/fake-user/tokens" }],
  [
    "user token create",
    { method: "POST", path: "/users/fake-user/tokens", body: { name: "x" } },
  ],
  ["hooks", { method: "POST", path: `${R}/hooks`, body: {} }],
  ["collaborators", { method: "PUT", path: `${R}/collaborators/x`, body: {} }],
  ["deploy keys", { method: "POST", path: `${R}/keys`, body: {} }],
  ["transfer", { method: "POST", path: `${R}/transfer`, body: {} }],
  [
    "contents write",
    { method: "PUT", path: `${R}/contents/src/x.ts`, body: { content: "" } },
  ],
  [
    "contents create elsewhere",
    { method: "POST", path: `${R}/contents/src/x.ts`, body: { content: "" } },
  ],
  ["contents delete", { method: "DELETE", path: `${R}/contents/README.md` }],
  ["sudo", { method: "GET", path: "/user", query: { sudo: "admin" } }],
  ["token query", { method: "GET", path: "/user", query: { token: "x" } }],
  [
    "access_token query",
    { method: "GET", path: "/user", query: { access_token: "x" } },
  ],
  ["dot-dot", { method: "GET", path: `${R}/contents/../../admin` }],
  ["encoded dot-dot", { method: "GET", path: `${R}/contents/%2e%2e/x` }],
  ["encoded slash in owner", { method: "GET", path: "/repos/a%2Fb/r" }],
  ["encoded slash in repo", { method: "GET", path: "/repos/o/a%2Fb" }],
  [
    "encoded slash in raw owner",
    {
      method: "GET",
      path: "/a%2Fb/r/raw/branch/main/x",
      mode: "bytes",
      maxBytes: 10,
    },
  ],
  // A rest segment's encoded `/` admits no unsafe component beside it.
  ...(
    [
      ["..", "a%2F..%2Fb"],
      ["trailing ..", "a%2F.."],
      ["leading ..", "..%2Fa"],
      [".", "a%2F.%2Fb"],
      ["encoded dots", "a%2F%2e%2e%2Fb"],
      ["empty", "a%2F%2Fb"],
      ["leading /", "%2Fa"],
      ["trailing /", "a%2F"],
      ["control", "a%2F%01b"],
    ] as const
  ).flatMap(([why, segment]): Array<[string, Request]> => [
    [
      `raw rest: ${why}`,
      {
        method: "GET",
        path: `/o/r/raw/branch/${segment}/f.bin`,
        mode: "bytes",
        maxBytes: 10,
      },
    ],
    [
      `contents rest: ${why}`,
      { method: "GET", path: `${R}/contents/${segment}` },
    ],
    [
      `branch rest: ${why}`,
      { method: "GET", path: `${R}/branches/${segment}` },
    ],
  ]),
  ["ref with ..", { method: "GET", path: `${R}/commits/a..b/status` }],
  ["body on a GET", { method: "GET", path: "/user", body: {} }],
  ["diff in json mode", { method: "GET", path: `${R}/pulls/12.diff` }],
  ["pull in text mode", { method: "GET", path: `${R}/pulls/12`, mode: "text" }],
  ["raw without bytes mode", { method: "GET", path: "/o/r/raw/branch/main/a" }],
  [
    "an API path in bytes mode",
    { method: "GET", path: "/user", mode: "bytes", maxBytes: 10 },
  ],
  [
    "web route other than raw",
    {
      method: "GET",
      path: "/o/r/archive/main.zip",
      mode: "bytes",
      maxBytes: 10,
    },
  ],
  ["prefix only", { method: "GET", path: "/repos/o" }],
  ["merge by GET", { method: "GET", path: `${R}/pulls/12/merge` }],
];

/** Shapes refused before the allowlist (`invalid_params`). */
const INVALID: Array<[why: string, json: unknown]> = [
  [
    "a userId key",
    { instance: INSTANCE, method: "GET", path: "/user", userId: "u2" },
  ],
  ["no instance", { method: "GET", path: "/user" }],
  [
    "query in path",
    { instance: INSTANCE, method: "GET", path: "/user?sudo=x" },
  ],
  [
    "absolute path",
    { instance: INSTANCE, method: "GET", path: "https://evil.test/user" },
  ],
  ["bad method", { instance: INSTANCE, method: "HEAD", path: "/user" }],
  [
    "maxBytes without bytes",
    { instance: INSTANCE, method: "GET", path: "/user", maxBytes: 10 },
  ],
  [
    "bytes without maxBytes",
    { instance: INSTANCE, method: "GET", path: "/o/r/raw/a", mode: "bytes" },
  ],
  [
    "maxBytes over 25 MiB",
    {
      instance: INSTANCE,
      method: "GET",
      path: "/o/r/raw/a",
      mode: "bytes",
      maxBytes: 25 * MIB + 1,
    },
  ],
  [
    "unknown mode",
    { instance: INSTANCE, method: "GET", path: "/user", mode: "raw" },
  ],
  [
    "uppercase query key",
    { instance: INSTANCE, method: "GET", path: "/user", query: { Q: "x" } },
  ],
  [
    "empty value list",
    { instance: INSTANCE, method: "GET", path: "/user", query: { q: [] } },
  ],
  [
    "body over 1 MiB",
    {
      instance: INSTANCE,
      method: "POST",
      path: `${R}/pulls`,
      body: { t: "x".repeat(MIB) },
    },
  ],
];

test("refusals cost no vault read and no Forgejo request, and log only id and code", async () => {
  const { api, logs, vault } = edge();
  for (const [why, request] of REFUSED) {
    const err = await failure(api.call(payloadOf(request), CLIENT, signal()));
    assert.equal(err.code, "forgejo_not_allowed", why);
    assert.equal(err.message, FORGEJO_API_FAILURES.forgejo_not_allowed);
  }
  for (const [why, json] of INVALID) {
    const err = await failure(api.call({ json }, CLIENT, signal()));
    assert.equal(err.code, "invalid_params", why);
  }
  assert.deepEqual(vault.calls, []);
  assert.equal(fake.seen.length, 0);
  for (const line of logs) {
    assert.match(line, /^forgejo\.api: none [a-z_]+ \d+ms$/);
    assert.ok(!line.includes("fake-repo") && !line.includes("admin"), line);
  }
});

// --- AC7: the instance before any I/O --------------------------------------

test("the instance: another one, a subpath one or none refuses before the vault and Forgejo; a trailing slash or /api/v1 is the same", async () => {
  const { api, vault } = edge();
  const pulls: Request = {
    method: "POST",
    path: `${R}/pulls`,
    body: { title: "t" },
  };
  for (const instance of [
    "https://a.example",
    `${INSTANCE}/forgejo`,
    `http://${FORGEJO_FAKE_HOST}`,
    `https://user@${FORGEJO_FAKE_HOST}`,
  ]) {
    const err = await failure(
      api.call({ json: { ...pulls, instance } }, CLIENT, signal()),
    );
    assert.equal(err.code, "forgejo_other_instance", instance);
  }
  const none = edge(vault, { instance: null });
  assert.equal(
    (await failure(none.api.call(payloadOf(pulls), CLIENT, signal()))).code,
    "forgejo_not_configured",
  );
  assert.deepEqual(vault.calls, []);
  assert.equal(fake.seen.length, 0);

  for (const instance of [
    `${INSTANCE}/`,
    `${INSTANCE}/api/v1`,
    `HTTPS://${FORGEJO_FAKE_HOST.toUpperCase()}:443/`,
  ]) {
    const answer = answerOf(
      await api.call(
        { json: { method: "GET", path: "/user", instance } },
        CLIENT,
        signal(),
      ),
    );
    assert.equal(answer.status, 200, instance);
  }
  assert.equal(vault.calls.length, 3);
});

test("normalization keeps a subpath and refuses what is no https instance", () => {
  assert.equal(
    normalizeForgejoInstance("https://Git.Example.com:443/Forgejo/api/v1/"),
    "https://git.example.com/Forgejo",
  );
  assert.equal(
    normalizeForgejoInstance("https://git.example.com:8443"),
    "https://git.example.com:8443",
  );
  for (const bad of [
    "http://git.example.com",
    "https://git.example.com/?a=1",
    "https://git.example.com/#x",
    "https://u:p@git.example.com",
    " https://git.example.com",
    "https://git.example.com//x",
    "git.example.com",
    "",
  ])
    assert.equal(normalizeForgejoInstance(bad), undefined, bad);
  assert.equal(forgejoInstanceOf("https://10.0.0.1")?.servername, undefined);
  assert.equal(forgejoInstanceOf("https://[::1]:8443")?.hostname, "::1");
});

// --- AC6: forwarding --------------------------------------------------------

test("an allowed call goes to the pinned instance only, with the token, a rebuilt head and the base path", async () => {
  const sub = edge(
    stubVault(() =>
      Promise.resolve(record({ baseUrl: `${INSTANCE}/forgejo` })),
    ),
    {
      instance: `${INSTANCE}/forgejo/`,
    },
  );
  fake.respond(forgejoJson(200, [{ id: 1 }], { "x-total-count": "42" }));
  const answer = answerOf(
    await sub.api.call(
      {
        json: {
          instance: `${INSTANCE}/forgejo`,
          method: "GET",
          path: "/notifications",
          query: { "status-types": ["unread", "pinned"], all: "true" },
        },
      },
      CLIENT,
      signal(),
    ),
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.totalCount, 42);
  assert.equal(answer.login, LOGIN);
  assert.deepEqual(JSON.parse(answer.body.toString("utf8")), [{ id: 1 }]);
  const [seen] = fake.seen;
  assert.equal(
    seen!.url,
    "/forgejo/api/v1/notifications?status-types=unread&status-types=pinned&all=true",
  );
  assert.equal(seen!.host, FORGEJO_FAKE_HOST);
  assert.equal(seen!.servername, FORGEJO_FAKE_HOST);
  assert.equal(seen!.authorization, `token ${FORGEJO_FAKE_TOKEN}`);
  assert.equal(seen!.accept, "application/json");

  fake.reset();
  const { api, logs } = edge();
  const created = answerOf(
    await api.call(
      payloadOf({ method: "POST", path: `${R}/pulls`, body: { title: "t" } }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(created.status, 200);
  assert.equal(fake.seen[0]!.url, `/api/v1${R}/pulls`);
  assert.equal(fake.seen[0]!.body, '{"title":"t"}');
  assert.equal(fake.seen[0]!.contentType, "application/json");
  assert.match(logs.at(-1)!, /^forgejo\.api: pulls\.create 200 \d+ms$/);
  for (const line of logs) assert.ok(!line.includes(FORGEJO_FAKE_TOKEN));
});

test("a Forgejo status is an answer: 401 and 404 come back as status, a 302 with its location and no second request", async () => {
  const { api } = edge();
  fake.respond(forgejoJson(401, { message: "bad token" }));
  const rejected = answerOf(
    await api.call(
      payloadOf({ method: "GET", path: "/user" }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(rejected.status, 401);
  assert.equal(rejected.location, null);
  fake.reset();
  fake.respond((_request, res) => {
    res.writeHead(302, {
      location: "https://elsewhere.example/blob",
      "content-length": 0,
    });
    res.end();
  });
  const moved = answerOf(
    await api.call(
      payloadOf({
        method: "GET",
        path: "/fake-owner/fake-repo/raw/branch/main/a.bin",
        mode: "bytes",
        maxBytes: 1024,
      }),
      CLIENT,
      signal(),
    ),
    1024,
  );
  assert.equal(moved.status, 302);
  assert.equal(moved.location, "https://elsewhere.example/blob");
  assert.equal(moved.body.length, 0);
  assert.equal(fake.seen.length, 1, "no redirect followed");
  assert.equal(
    fake.seen[0]!.url,
    "/fake-owner/fake-repo/raw/branch/main/a.bin",
  );
  assert.equal(fake.seen[0]!.accept, "*/*");
});

test("a rest segment's encoded slash is admitted and reaches Forgejo spelled as sent (plan v03 R3)", async () => {
  const { api } = edge();
  const cases: Array<[Request, string, string]> = [
    [
      {
        method: "GET",
        path: "/fake-owner/fake-repo/raw/branch/feature%2Fx/file.bin",
        mode: "bytes",
        maxBytes: 1024,
      },
      "raw.download",
      "/fake-owner/fake-repo/raw/branch/feature%2Fx/file.bin",
    ],
    [
      { method: "GET", path: `${R}/contents/dir%2Fa%20b.txt` },
      "contents.get",
      "/api/v1/repos/fake-owner/fake-repo/contents/dir%2Fa%20b.txt",
    ],
    [
      { method: "GET", path: `${R}/branches/feature%2Fx` },
      "branches.get",
      "/api/v1/repos/fake-owner/fake-repo/branches/feature%2Fx",
    ],
  ];
  for (const [request, id, url] of cases) {
    assert.equal(
      matchForgejoApi(decodeForgejoApiRequest(payloadOf(request)))?.id,
      id,
      url,
    );
    fake.reset();
    const answer = answerOf(
      await api.call(payloadOf(request), CLIENT, signal()),
      1024,
    );
    assert.equal(answer.status, 200, url);
    assert.equal(fake.seen.length, 1, url);
    assert.equal(fake.seen[0]!.url, url);
  }
});

test("the vault's answer: absent, locked, unavailable, an undecodable record and another instance's record send nothing", async () => {
  const cases: Array<[IntegrationRecord | "throws", string]> = [
    [{ ok: false, absent: true }, "forgejo_not_connected"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
    ["throws", "vault_unavailable"],
    [{ ok: true, credential: "{}" }, "forgejo_reconnect"],
    [record({ baseUrl: "https://other.example" }), "forgejo_reconnect"],
  ];
  for (const [answer, code] of cases) {
    const vault = stubVault(() =>
      answer === "throws"
        ? Promise.reject(new Error("x"))
        : Promise.resolve(answer),
    );
    const { api } = edge(vault);
    const err = await failure(
      api.call(payloadOf({ method: "GET", path: "/user" }), CLIENT, signal()),
    );
    assert.equal(err.code, code);
    assert.equal(
      err.message,
      FORGEJO_API_FAILURES[code as keyof typeof FORGEJO_API_FAILURES],
    );
    assert.deepEqual(vault.calls, ["u1 forgejo"]);
    assert.equal(api.inFlight, 0);
  }
  assert.equal(fake.seen.length, 0);
});

test("an ordinary body over 16 MiB is forgejo_too_large", async () => {
  const { api, logs } = edge();
  fake.respond(forgejoBytes(200, Buffer.alloc(16 * MIB + 1, 0x61)));
  const err = await failure(
    api.call(
      payloadOf({ method: "GET", path: `${R}/pulls` }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(err.code, "forgejo_too_large");
  assert.match(
    logs.at(-1)!,
    /^forgejo\.api: pulls\.list forgejo_too_large \d+ms$/,
  );
  assert.equal(api.inFlight, 0);
});

// --- AC8: byte-preserving downloads ----------------------------------------

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Bytes no UTF-8 round trip survives: NUL, 0xff and broken sequences. */
function binary(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  const pattern = [0x00, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0xed, 0xa0, 0x80, 0xfe];
  for (let i = 0; i < size; i++)
    bytes[i] = pattern[i % pattern.length]! ^ ((i >> 16) & 0x0f);
  return bytes;
}

const RAW = "/fake-owner/fake-repo/raw/branch/main/data.bin";

test("a 17 MiB binary download arrives byte for byte; 26 MiB with maxBytes 25 MiB answers the first 25 MiB, truncated", async () => {
  const { api } = edge();
  const source = binary(17 * MIB);
  fake.respond(forgejoBytes(200, source));
  const whole = answerOf(
    await api.call(
      payloadOf({
        method: "GET",
        path: RAW,
        mode: "bytes",
        maxBytes: 25 * MIB,
      }),
      CLIENT,
      signal(),
    ),
    25 * MIB,
  );
  assert.equal(whole.truncated, false);
  assert.equal(sha(whole.body), sha(source));

  const big = binary(26 * MIB);
  fake.respond(forgejoBytes(200, big));
  const cut = answerOf(
    await api.call(
      payloadOf({
        method: "GET",
        path: RAW,
        mode: "bytes",
        maxBytes: 25 * MIB,
      }),
      CLIENT,
      signal(),
    ),
    25 * MIB,
  );
  assert.equal(cut.truncated, true);
  assert.equal(cut.body.length, 25 * MIB);
  assert.equal(sha(cut.body), sha(big.subarray(0, 25 * MIB)));
  assert.equal(api.largeInFlight, 0);
}, 60_000);

// --- AC11: base64 bodies and the serialized ceiling -------------------------

test("an escaping-heavy 30 MiB contents body travels as base64 within 41 MiB serialized, and Pandeck's JSON parse fails on it as on the fetch leg", async () => {
  const { api } = edge();
  const nasty = Buffer.from(
    '{"content":"' + '"\u0001\\'.repeat(10 * MIB),
    "utf8",
  );
  assert.ok(nasty.length >= 30 * MIB);
  fake.respond(forgejoBytes(200, nasty));
  const payload = await api.call(
    payloadOf({ method: "GET", path: `${R}/contents/x.json` }),
    CLIENT,
    signal(),
  );
  const serialized = Buffer.byteLength(JSON.stringify(payload.json));
  assert.equal(forgejoApiAnswerBytes(payload), serialized);
  assert.ok(serialized <= 41 * MIB, `${serialized}`);
  const answer = answerOf(payload);
  assert.ok(answer.body.equals(nasty));
  assert.throws(() => JSON.parse(answer.body.toString("utf8")), SyntaxError);
}, 60_000);

test("a 41 MiB contents body is forgejo_too_large, and the next call on the same client succeeds", async () => {
  const { api } = edge();
  fake.respond(forgejoBytes(200, Buffer.alloc(41 * MIB, 0x41)));
  const output = heldOutput();
  const err = await failure(
    api.call(
      payloadOf({ method: "GET", path: `${R}/contents/big.bin` }),
      CLIENT,
      signal(),
      output.context,
    ),
  );
  assert.equal(err.code, "forgejo_too_large");
  // The refusal is the response: its slots wait for it to settle.
  assert.equal(api.largeInFlight, 1);
  output.settles[0]!();
  assert.equal(api.largeInFlight, 0);
  fake.reset();
  const next = answerOf(
    await api.call(
      payloadOf({ method: "GET", path: "/version" }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(next.status, 200);
}, 60_000);

test("the serialized ceiling refuses an answer above it before anything is enqueued, and the size it checks is the codec's", async () => {
  const { api, logs } = edge(stubVault(), { limits: { answerMaxBytes: 4096 } });
  fake.respond(forgejoBytes(200, Buffer.alloc(3000, 0x22)));
  const err = await failure(
    api.call(
      payloadOf({ method: "GET", path: `${R}/pulls/1` }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(err.code, "forgejo_too_large");
  assert.match(
    logs.at(-1)!,
    /^forgejo\.api: pulls\.get forgejo_too_large \d+ms$/,
  );
  fake.respond(forgejoBytes(200, Buffer.alloc(2000, 0x22)));
  assert.equal(
    answerOf(
      await api.call(
        payloadOf({ method: "GET", path: `${R}/pulls/1` }),
        CLIENT,
        signal(),
      ),
    ).status,
    200,
  );
  for (const answer of [
    {
      status: 302,
      totalCount: null,
      location: 'https://h/ä"\u0001',
      body: Buffer.from([0, 255]),
      truncated: false,
      login: LOGIN,
    },
    {
      status: 200,
      totalCount: 9,
      location: null,
      body: Buffer.alloc(0),
      truncated: true,
      login: LOGIN,
    },
  ]) {
    const payload = encodeForgejoApiAnswer(answer);
    assert.equal(
      forgejoApiAnswerBytes(payload),
      Buffer.byteLength(JSON.stringify(payload.json)),
    );
  }
});

test("credential echoes are scrubbed in JSON, text and contents on success and error; a matching Location is nulled", async () => {
  for (const [status, target] of [
    [401, { path: `${R}/pulls/1` }],
    [200, { path: `${R}/pulls/1` }],
    [302, { path: `${R}/pulls/12.diff`, mode: "text" }],
    [200, { path: `${R}/contents/x.json` }],
  ] as const) {
    const token = syntheticEchoSecret(`${status}:${target.path}`);
    const { api } = edge(stubVault(async () => record({ token })));
    const forms = oracleForms({ accessToken: token });
    const body = forms.join("~");
    fake.respond(
      forgejoBytes(status, Buffer.from(body), {
        location: `https://example.test/${forms[1]}`,
      }),
    );
    const got = answerOf(
      await api.call(payloadOf({ method: "GET", ...target }), CLIENT, signal()),
    );
    assert.equal(got.status, status);
    assert.equal(got.location === null, true);
    assert.ok(!hasEcho(got.body, token));
    assert.ok(got.body.toString() === forms.map(() => "[redacted]").join("~"));
  }
});

test("numeric credential in raw X-Total-Count is dropped before numeric projection", async () => {
  const token = "004711";
  const { api } = edge(stubVault(async () => record({ token })));
  fake.respond(forgejoJson(200, {}, { "x-total-count": token }));
  const got = answerOf(
    await api.call(
      payloadOf({ method: "GET", path: "/version" }),
      CLIENT,
      signal(),
    ),
  );
  assert.equal(got.totalCount === null, true);
});

test("bytes mode cuts growth before an inserted marker and remains a valid decoder answer", async () => {
  const token = "7";
  const { api } = edge(stubVault(async () => record({ token })));
  fake.respond(forgejoBytes(200, Buffer.from("7a".repeat(50))));
  const got = answerOf(
    await api.call(
      payloadOf({ method: "GET", path: RAW, mode: "bytes", maxBytes: 100 }),
      CLIENT,
      signal(),
    ),
    100,
  );
  assert.equal(got.truncated, true);
  assert.equal(got.body.length, 99);
  assert.ok(got.body.toString() === "[redacted]a".repeat(9));
  assert.ok(!hasEcho(got.body, token));
});

test("JSON and contents growth use their own bounds; unsafe uses the fixed failure and log word", async () => {
  for (const [path, bound] of [
    ["/version", 100],
    [`${R}/contents/x.json`, 121],
  ] as const) {
    const { api } = edge(
      stubVault(async () => record({ token: "7" })),
      { limits: { maxBodyBytes: 100, maxContentsBytes: 121 } },
    );
    const call = () =>
      api.call(payloadOf({ method: "GET", path }), CLIENT, signal());
    fake.respond(forgejoBytes(200, Buffer.from(echoGrowth(bound))));
    const got = answerOf(await call(), bound);
    assert.equal(got.body.length, bound);
    assert.ok(!hasEcho(got.body, "7"));
    fake.respond(forgejoBytes(200, Buffer.from(echoGrowth(bound + 1))));
    assert.equal((await failure(call())).code, "forgejo_too_large");
  }
  const token = "redact";
  const { api, logs } = edge(stubVault(async () => record({ token })));
  fake.respond(forgejoJson(401, { message: token }));
  const got = await failure(
    api.call(payloadOf({ method: "GET", path: "/version" }), CLIENT, signal()),
  );
  assert.equal(got.code, "forgejo_unreachable");
  assert.equal(got.message, FORGEJO_API_FAILURES.forgejo_unreachable);
  assert.ok(logs[0]?.includes("credential_echo"));
  assert.ok(!logs.some((line) => hasEcho(line, token)));
});

// --- AC9: slots owned by the output; cancel ----------------------------------

test("answers own their slots: 8 held answers make the 9th busy after their upstream finished; settling one frees one; the drain bound is registered", async () => {
  const { api } = edge(stubVault(), { limits: { drainMs: 1234 } });
  const output = heldOutput();
  const request = payloadOf({ method: "GET", path: "/version" });
  for (let i = 0; i < 8; i++)
    answerOf(await api.call(request, CLIENT, signal(), output.context));
  assert.equal(fake.seen.length, 8, "every upstream request finished");
  assert.equal(api.inFlight, 8);
  const busy = await failure(
    api.call(request, CLIENT, signal(), output.context),
  );
  assert.equal(busy.code, "forgejo_busy");
  assert.equal(fake.seen.length, 8);
  assert.deepEqual(output.bounds[0], {
    ms: 1234,
    reason: "a forgejo.api answer did not drain",
  });
  output.settles.shift()!();
  assert.equal(api.inFlight, 7);
  answerOf(await api.call(request, CLIENT, signal(), output.context));
  assert.equal(api.inFlight, 8);
  for (const settle of output.settles.splice(0)) settle();
  assert.equal(api.inFlight, 0);
});

test("large answers have their own pool: 2 per client, 4 per edge, while ordinary calls still pass", async () => {
  const { api } = edge();
  const output = heldOutput();
  const contents = payloadOf({ method: "GET", path: `${R}/contents/a.txt` });
  for (let i = 0; i < 2; i++)
    await api.call(contents, CLIENT, signal(), output.context);
  assert.equal(
    (await failure(api.call(contents, CLIENT, signal(), output.context))).code,
    "forgejo_busy",
  );
  await api.call(
    payloadOf({ method: "GET", path: "/version" }),
    CLIENT,
    signal(),
  );
  for (const other of ["c_b", "c_c"])
    await api.call(
      contents,
      { id: other, userId: "u1" },
      signal(),
      output.context,
    );
  assert.equal(api.largeInFlight, 4);
  assert.equal(
    (await failure(api.call(contents, { id: "c_d", userId: "u1" }, signal())))
      .code,
    "forgejo_busy",
  );
  for (const settle of output.settles.splice(0)) settle();
  assert.equal(api.largeInFlight, 0);
  assert.equal(api.inFlight, 0);
});

test("a cancel mid-upstream aborts the request to Forgejo and frees the slot", async () => {
  const { api, logs } = edge();
  const held = fake.hold();
  const cancel = new AbortController();
  const call = failure(
    api.call(
      payloadOf({ method: "GET", path: "/version" }),
      CLIENT,
      cancel.signal,
    ),
  );
  await held.arrived;
  assert.equal(api.inFlight, 1);
  cancel.abort();
  const err = await call;
  assert.equal(err.code, "forgejo_unreachable");
  await held.closed;
  held.release();
  assert.equal(api.inFlight, 0);
  assert.match(logs.at(-1)!, /^forgejo\.api: version\.get cancelled \d+ms$/);
});

test("the deadline answers forgejo_unreachable", async () => {
  const { api, logs } = edge(stubVault(), { limits: { deadlineMs: 100 } });
  const held = fake.hold();
  const err = await failure(
    api.call(payloadOf({ method: "GET", path: "/version" }), CLIENT, signal()),
  );
  held.release();
  assert.equal(err.code, "forgejo_unreachable");
  assert.match(logs.at(-1)!, /^forgejo\.api: version\.get timeout \d+ms$/);
  for (const line of logs) assert.match(line, LOG_RE);
});

test("an edge without a valid pinned instance refuses to start", () => {
  assert.throws(
    () =>
      createForgejoApi({
        vault: stubVault() as never,
        instance: "http://x",
        log: () => {},
      }),
    /forgejo\.baseUrl/,
  );
});
