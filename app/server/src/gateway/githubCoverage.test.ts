/**
 * Task-1567 V2: rule C′ (`githubCoverage.ts`) against a scripted
 * api.github.com stand-in on loopback (TLS name `api.github.com`, a
 * throwaway CA). Expected outcomes come from plan v02 §3 and the D1
 * condition: only a step-1 404 and a complete installation listing without
 * the repository are `uncovered`; everything else that is not a proven
 * cover is `unknown`.
 */
import assert from "node:assert/strict";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, test } from "vitest";
import {
  githubCoverage,
  type GithubCoverage,
  type GithubCoverageLimits,
} from "./githubCoverage.ts";
import { edgeTlsFor } from "./x509.ts";

const certs = edgeTlsFor(["api.github.com"], undefined);
const TOKEN = "ghu_" + "a".repeat(36);
const NAME = { owner: "acme", repo: "widget" };
const REPO_ID = 4242;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: https.Server;
let port = 0;
let routes: Map<string, Handler>;
let seen: { path: string; authorization: string | undefined }[];

beforeEach(async () => {
  routes = new Map();
  seen = [];
  server = https.createServer(
    { key: certs.serverKeyPem, cert: certs.serverCertPem },
    (req, res) => {
      seen.push({
        path: req.url ?? "",
        authorization: req.headers.authorization,
      });
      const handler = routes.get(req.url ?? "");
      if (handler) return handler(req, res);
      res.statusCode = 599;
      res.end("unscripted");
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

const endpoint = () => ({
  connect: { host: "127.0.0.1", port },
  ca: certs.caCertPem,
});
const check = (
  limits: Partial<GithubCoverageLimits> = {},
  signal?: AbortSignal,
): Promise<GithubCoverage> =>
  githubCoverage(TOKEN, NAME, { endpoint: endpoint(), limits, signal });

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

const REPO_PATH = `/repos/${NAME.owner}/${NAME.repo}`;
const repoBody = (extra: Record<string, unknown>) => ({
  id: REPO_ID,
  full_name: `${NAME.owner}/${NAME.repo}`,
  ...extra,
});
const installationsPath = (page: number) =>
  `/user/installations?per_page=100&page=${page}`;
const reposPath = (id: number, page: number) =>
  `/user/installations/${id}/repositories?per_page=100&page=${page}`;
const ids = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: from + i }));

test("C′ step 1: 404 is uncovered; a private repository with pull is covered; the request carries only the user's token as Bearer", async () => {
  routes.set(REPO_PATH, json(404, { message: "Not Found" }));
  assert.equal(await check(), "uncovered");
  assert.deepEqual(seen, [
    { path: REPO_PATH, authorization: `Bearer ${TOKEN}` },
  ]);
  routes.set(
    REPO_PATH,
    json(200, repoBody({ private: true, permissions: { pull: true } })),
  );
  assert.equal(await check(), "covered");
  // The name compares without case (GitHub's own rule).
  routes.set(
    REPO_PATH,
    json(200, {
      ...repoBody({ private: true, permissions: { pull: true } }),
      full_name: "ACME/Widget",
    }),
  );
  assert.equal(await check(), "covered");
});

test("C′ step 1: every other answer is unknown, never uncovered", async () => {
  const cases: [string, Handler][] = [
    [
      "private without pull",
      json(200, repoBody({ private: true, permissions: { pull: false } })),
    ],
    ["private, no permissions", json(200, repoBody({ private: true }))],
    [
      "name mismatch",
      json(200, {
        ...repoBody({ private: true, permissions: { pull: true } }),
        full_name: "acme/other",
      }),
    ],
    ["no private field", json(200, repoBody({}))],
    ["array body", json(200, [])],
    ["bad JSON", json(200, "{not json")],
    [
      "301",
      json(301, "", { location: "https://api.github.com/repositories/1" }),
    ],
    ["302", json(302, "", { location: "https://api.github.com/x" })],
    ["401", json(401, { message: "Bad credentials" })],
    ["403", json(403, { message: "Resource not accessible" })],
    [
      "403 rate limit",
      json(
        403,
        { message: "API rate limit exceeded" },
        { "x-ratelimit-remaining": "0" },
      ),
    ],
    ["429", json(429, {})],
    ["500", json(500, {})],
    ["503", json(503, {})],
    ["204", json(204, "")],
    [
      "oversize",
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`{"x":"${"a".repeat(1024 * 1024)}"}`);
      },
    ],
    ["reset", (req) => req.socket.destroy()],
  ];
  for (const [what, handler] of cases) {
    routes.set(REPO_PATH, handler);
    assert.equal(await check(), "unknown", what);
  }
  // Public with an invalid id.
  routes.set(
    REPO_PATH,
    json(200, { ...repoBody({ private: false }), id: "4242" }),
  );
  assert.equal(await check(), "unknown", "public with a string id");
});

test("C′ step 1: a timeout and a cancel are unknown", async () => {
  routes.set(REPO_PATH, () => {});
  const started = Date.now();
  assert.equal(await check({ requestMs: 200 }), "unknown");
  assert.ok(Date.now() - started < 2_000);
  const cancel = new AbortController();
  const pending = check({}, cancel.signal);
  setTimeout(() => cancel.abort(), 50);
  assert.equal(await pending, "unknown");
  assert.equal(await check({}, AbortSignal.abort()), "unknown");
});

test("C′ step 2: a public repository is covered when an installation lists it, uncovered when every listing is complete without it", async () => {
  routes.set(REPO_PATH, json(200, repoBody({ private: false })));
  routes.set(
    installationsPath(1),
    json(200, { total_count: 2, installations: [{ id: 7 }, { id: 8 }] }),
  );
  routes.set(
    reposPath(7, 1),
    json(200, { total_count: 1, repositories: [{ id: 1 }] }),
  );
  routes.set(
    reposPath(8, 1),
    json(200, { total_count: 2, repositories: [{ id: 2 }, { id: REPO_ID }] }),
  );
  assert.equal(await check(), "covered");
  routes.set(
    reposPath(8, 1),
    json(200, { total_count: 2, repositories: [{ id: 2 }, { id: 3 }] }),
  );
  assert.equal(await check(), "uncovered");
  // No installation at all: complete and empty.
  routes.set(
    installationsPath(1),
    json(200, { total_count: 0, installations: [] }),
  );
  assert.equal(await check(), "uncovered");
});

test("C′ step 2 (O5): pages follow total_count and Link next; a short page never overrides either", async () => {
  routes.set(REPO_PATH, json(200, repoBody({ private: false })));
  routes.set(
    installationsPath(1),
    json(200, { total_count: 1, installations: [{ id: 9 }] }),
  );
  // Two full pages and a short third, total 250: complete, unlisted.
  routes.set(
    reposPath(9, 1),
    json(
      200,
      { total_count: 250, repositories: ids(10_000, 100) },
      { link: `<https://api.github.com${reposPath(9, 2)}>; rel="next"` },
    ),
  );
  routes.set(
    reposPath(9, 2),
    json(200, { total_count: 250, repositories: ids(10_100, 100) }),
  );
  routes.set(
    reposPath(9, 3),
    json(200, { total_count: 250, repositories: ids(10_200, 50) }),
  );
  assert.equal(await check(), "uncovered");
  assert.equal(seen.filter((one) => one.path.includes("/9/")).length, 3);

  // The same listing finds the repository on page 3.
  routes.set(
    reposPath(9, 3),
    json(200, {
      total_count: 250,
      repositories: [...ids(10_200, 49), { id: REPO_ID }],
    }),
  );
  assert.equal(await check(), "covered");

  const contradictions: [string, Handler][] = [
    [
      "short page below total_count",
      json(200, { total_count: 150, repositories: ids(10_000, 40) }),
    ],
    [
      "short page with Link next",
      json(
        200,
        { total_count: 40, repositories: ids(10_000, 40) },
        { link: `<https://api.github.com${reposPath(9, 2)}>; rel="next"` },
      ),
    ],
    [
      "more items than total_count",
      json(200, { total_count: 1, repositories: ids(10_000, 2) }),
    ],
    ["missing total_count", json(200, { repositories: ids(10_000, 2) })],
    ["negative total_count", json(200, { total_count: -1, repositories: [] })],
    ["missing id", json(200, { total_count: 1, repositories: [{}] })],
    ["invalid id", json(200, { total_count: 1, repositories: [{ id: 0 }] })],
    ["string id", json(200, { total_count: 1, repositories: [{ id: "5" }] })],
    ["not an array", json(200, { total_count: 1, repositories: {} })],
    ["403", json(403, {})],
    ["bad JSON", json(200, "[")],
  ];
  for (const [what, handler] of contradictions) {
    routes.set(reposPath(9, 1), handler);
    assert.equal(await check(), "unknown", what);
  }

  // O5 with a consistent page 2 that would complete the listing: the short
  // first page alone makes the answer unknown.
  routes.set(
    reposPath(9, 1),
    json(200, { total_count: 150, repositories: ids(10_000, 40) }),
  );
  routes.set(
    reposPath(9, 2),
    json(200, { total_count: 150, repositories: ids(10_040, 110 - 10) }),
  );
  routes.set(
    reposPath(9, 3),
    json(200, { total_count: 150, repositories: ids(10_140, 10) }),
  );
  assert.equal(await check(), "unknown", "short page below total_count");
  routes.set(
    reposPath(9, 1),
    json(
      200,
      { total_count: 40, repositories: ids(10_000, 40) },
      { link: `<https://api.github.com${reposPath(9, 2)}>; rel="next"` },
    ),
  );
  routes.set(reposPath(9, 2), json(200, { total_count: 40, repositories: [] }));
  assert.equal(await check(), "unknown", "short page with Link next");
  // A next among other relations still counts.
  routes.set(
    reposPath(9, 1),
    json(
      200,
      { total_count: 40, repositories: ids(10_000, 40) },
      {
        link: `<https://api.github.com/x>; rel="prev", <https://api.github.com${reposPath(9, 2)}>; rel="last next"`,
      },
    ),
  );
  assert.equal(await check(), "unknown", "next among relations");

  // A total_count that moves between pages.
  routes.set(
    reposPath(9, 1),
    json(200, { total_count: 150, repositories: ids(10_000, 100) }),
  );
  routes.set(
    reposPath(9, 2),
    json(200, { total_count: 151, repositories: ids(10_100, 50) }),
  );
  assert.equal(await check(), "unknown", "moving total_count");
});

test("C′ step 2: an installation listing error, invalid installation ids and the bounds are unknown", async () => {
  routes.set(REPO_PATH, json(200, repoBody({ private: false })));
  for (const [what, handler] of [
    ["500", json(500, {})],
    [
      "invalid installation id",
      json(200, { total_count: 1, installations: [{ id: -3 }] }),
    ],
    [
      "missing installation id",
      json(200, { total_count: 1, installations: [{ app_id: 3 }] }),
    ],
  ] as [string, Handler][]) {
    routes.set(installationsPath(1), handler);
    assert.equal(await check(), "unknown", what);
  }

  // A page bound: total 500 needs five pages; three allowed.
  routes.set(
    installationsPath(1),
    json(200, { total_count: 1, installations: [{ id: 5 }] }),
  );
  for (let page = 1; page <= 5; page++)
    routes.set(
      reposPath(5, page),
      json(200, { total_count: 500, repositories: ids(page * 1000, 100) }),
    );
  assert.equal(await check(), "uncovered", "within the default bounds");
  assert.equal(await check({ repositoryPages: 3 }), "unknown", "page bound");
  // The request bound counts step 1 too: 1 + 1 + 5 = 7 requests.
  assert.equal(await check({ requests: 6 }), "unknown", "request bound");
  assert.equal(await check({ requests: 7 }), "uncovered");
  // A page larger than the per-page byte bound.
  assert.equal(await check({ pageBytes: 1000 }), "unknown", "page bytes");
  // The overall deadline.
  routes.set(reposPath(5, 3), (_req, res) =>
    setTimeout(
      () =>
        json(200, { total_count: 500, repositories: ids(3000, 100) })(
          _req,
          res,
        ),
      400,
    ),
  );
  assert.equal(await check({ totalMs: 200 }), "unknown", "total deadline");
});

test("C′ step 2 (F001): a repeated id makes a listing unknown, within or across pages, for installations and repositories", async () => {
  routes.set(REPO_PATH, json(200, repoBody({ private: false })));
  const one = (id: number) =>
    json(200, { total_count: 1, installations: [{ id }] });

  // Repositories, across pages: total 101, page 1 ids 100..199, page 2
  // repeats 199. Only 100 distinct repositories were seen.
  routes.set(installationsPath(1), one(7));
  routes.set(
    reposPath(7, 1),
    json(200, { total_count: 101, repositories: ids(100, 100) }),
  );
  routes.set(
    reposPath(7, 2),
    json(200, { total_count: 101, repositories: [{ id: 199 }] }),
  );
  assert.equal(await check(), "unknown", "repositories: across pages");
  // Control: the same listing with a distinct last id is complete.
  routes.set(
    reposPath(7, 2),
    json(200, { total_count: 101, repositories: [{ id: 200 }] }),
  );
  assert.equal(await check(), "uncovered", "repositories: distinct control");

  // Repositories, within one page that meets total_count.
  routes.set(
    reposPath(7, 1),
    json(200, { total_count: 2, repositories: [{ id: 1 }, { id: 1 }] }),
  );
  assert.equal(await check(), "unknown", "repositories: within a page");
  // Within a full page whose count the repeat would otherwise complete.
  routes.set(
    reposPath(7, 1),
    json(200, {
      total_count: 100,
      repositories: [...ids(300, 99), { id: 300 }],
    }),
  );
  assert.equal(await check(), "unknown", "repositories: within a full page");

  // Installations, within a page: [7, 7] with total 2, 7 listing nothing.
  routes.set(
    installationsPath(1),
    json(200, { total_count: 2, installations: [{ id: 7 }, { id: 7 }] }),
  );
  routes.set(reposPath(7, 1), json(200, { total_count: 0, repositories: [] }));
  assert.equal(await check(), "unknown", "installations: within a page");
  routes.set(
    installationsPath(1),
    json(200, { total_count: 2, installations: [{ id: 7 }, { id: 8 }] }),
  );
  routes.set(reposPath(8, 1), json(200, { total_count: 0, repositories: [] }));
  assert.equal(await check(), "uncovered", "installations: distinct control");

  // Installations, across pages: total 101, page 2 repeats an id. The
  // request bound is raised so only the repeat can make it unknown.
  routes.set(
    installationsPath(1),
    json(200, { total_count: 101, installations: ids(1000, 100) }),
  );
  routes.set(
    installationsPath(2),
    json(200, { total_count: 101, installations: [{ id: 1099 }] }),
  );
  for (let id = 1000; id < 1101; id++)
    routes.set(
      reposPath(id, 1),
      json(200, { total_count: 0, repositories: [] }),
    );
  seen.length = 0;
  assert.equal(
    await check({ requests: 200, totalMs: 60_000 }),
    "unknown",
    "installations: across pages",
  );
  assert.equal(
    seen.filter((one) => one.path.includes("/repositories")).length > 0,
    false,
    "no repository listing after a repeated installation",
  );

  // A repeat of the requested repository itself still proves cover: its
  // first sighting answers before the repeat is read.
  routes.set(installationsPath(1), one(7));
  routes.set(
    reposPath(7, 1),
    json(200, {
      total_count: 2,
      repositories: [{ id: REPO_ID }, { id: REPO_ID }],
    }),
  );
  assert.equal(await check(), "covered", "the repository listed twice");
});

test("C′ (F001) composed with rule G: a repeated listing id is unknown, so fetch refuses and push keeps the user's token; the PAT is never chosen", async () => {
  const { resolveGitRouteCredential } = await import("./gitRouteCredential.ts");
  const { encodeGithubPatRecord } = await import("./githubPat.ts");
  const GITHUB_ID = 1001;
  const access = TOKEN;
  const vault = {
    integrationGet: (_user: string, integration: string) =>
      Promise.resolve(
        integration === "github"
          ? {
              ok: true as const,
              credential: JSON.stringify({
                kind: "github-oauth",
                login: "octo",
                accessToken: access,
                expiresAt: Date.now() + 3_600_000,
                githubUserId: GITHUB_ID,
              }),
            }
          : {
              ok: true as const,
              credential: encodeGithubPatRecord({
                login: "octo-pat",
                githubUserId: GITHUB_ID,
                tokenKind: "classic",
                token: "ghp_" + "p".repeat(36),
                addedAt: 1,
              }),
            },
      ),
    githubToken: () =>
      Promise.resolve({
        ok: true as const,
        token: "ghs_" + "i".repeat(36),
        expiresAt: Date.now() + 3_600_000,
      }),
  };
  const resolve = (service: "upload-pack" | "receive-pack") =>
    resolveGitRouteCredential(
      { vault, githubPersonalTokens: true, githubApiEndpoint: endpoint() },
      "user-1",
      NAME,
      service,
      new AbortController().signal,
    );
  const outcome = (result: Awaited<ReturnType<typeof resolve>>) =>
    "refusal" in result ? `refusal:${result.refusal}` : result.kind;

  routes.set(REPO_PATH, json(200, repoBody({ private: false })));
  const fixtures: [string, () => void][] = [
    [
      "repositories repeated across pages",
      () => {
        routes.set(
          installationsPath(1),
          json(200, { total_count: 1, installations: [{ id: 7 }] }),
        );
        routes.set(
          reposPath(7, 1),
          json(200, { total_count: 101, repositories: ids(100, 100) }),
        );
        routes.set(
          reposPath(7, 2),
          json(200, { total_count: 101, repositories: [{ id: 199 }] }),
        );
      },
    ],
    [
      "installations repeated within a page",
      () => {
        routes.set(
          installationsPath(1),
          json(200, { total_count: 2, installations: [{ id: 7 }, { id: 7 }] }),
        );
        routes.set(
          reposPath(7, 1),
          json(200, { total_count: 0, repositories: [] }),
        );
      },
    ],
  ];
  for (const [what, prepare] of fixtures) {
    prepare();
    assert.equal(
      outcome(await resolve("upload-pack")),
      "refusal:coverage-unknown",
      `${what}: fetch`,
    );
    assert.equal(
      outcome(await resolve("receive-pack")),
      "user",
      `${what}: push`,
    );
  }
});
