/**
 * Task-1447 M1: the push route's transport-free parts in `gitPush.ts`, the
 * target parser and its shown paths, the ticket store, `git.pushTicket`'s
 * minting and the refusal table. Every ticket is minted or generated fresh in
 * memory; none is written anywhere.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "vitest";
import {
  createPushTickets,
  gitPushRefusal,
  gitPushShownPath,
  GIT_PUSH_SHOWN_PATHS,
  parseGitPushTarget,
  pushTicketFor,
  PUSH_TICKET_RE,
  type GitPushRefusal,
} from "./gitPush.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";

const OWNER = "castlabs";
const REPO = "fake-repo";
const RECEIVE = `/github-git/${OWNER}/${REPO}.git/git-receive-pack`;
const INFO = `/github-git/${OWNER}/${REPO}.git/info/refs?service=git-receive-pack`;
const UPLOAD = `/github-git/${OWNER}/${REPO}.git/git-upload-pack`;
const UPLOAD_INFO = `/github-git/${OWNER}/${REPO}.git/info/refs?service=git-upload-pack`;

/** A ticket in the edge's shape that no store minted. */
const unminted = (): string => `pdpt_${randomBytes(32).toString("base64url")}`;

test("E-shape: the parser accepts exactly the push and fetch shapes and names op and service (Task-1567 V1)", () => {
  assert.deepEqual(parseGitPushTarget("GET", INFO), {
    owner: OWNER,
    repo: REPO,
    op: "info-refs",
    service: "receive-pack",
  });
  assert.deepEqual(
    parseGitPushTarget(
      "GET",
      "/github-git/o/r/info/refs?service=git-receive-pack",
    ),
    { owner: "o", repo: "r", op: "info-refs", service: "receive-pack" },
  );
  assert.deepEqual(parseGitPushTarget("POST", RECEIVE), {
    owner: OWNER,
    repo: REPO,
    op: "receive-pack",
    service: "receive-pack",
  });
  assert.deepEqual(
    parseGitPushTarget("POST", "/github-git/o/x.git.git/git-receive-pack"),
    { owner: "o", repo: "x.git", op: "receive-pack", service: "receive-pack" },
  );
  // Fetch: both forms, with and without `.git`, names kept as written.
  assert.deepEqual(parseGitPushTarget("GET", UPLOAD_INFO), {
    owner: OWNER,
    repo: REPO,
    op: "info-refs",
    service: "upload-pack",
  });
  assert.deepEqual(
    parseGitPushTarget(
      "GET",
      "/github-git/O/Rr/info/refs?service=git-upload-pack",
    ),
    { owner: "O", repo: "Rr", op: "info-refs", service: "upload-pack" },
  );
  assert.deepEqual(parseGitPushTarget("POST", UPLOAD), {
    owner: OWNER,
    repo: REPO,
    op: "upload-pack",
    service: "upload-pack",
  });
  assert.deepEqual(
    parseGitPushTarget("POST", "/github-git/o/r/git-upload-pack"),
    { owner: "o", repo: "r", op: "upload-pack", service: "upload-pack" },
  );
  const refused: [string, string, 403 | 404][] = [
    ["GET", `${UPLOAD_INFO}&x=1`, 403],
    ["GET", "/github-git/o/r.git/info/refs?service=git-upload-pac", 403],
    ["GET", "/github-git/o/r.git/info/refs?service=GIT-UPLOAD-PACK", 403],
    ["GET", "/github-git/o/r.git/info/refs?service=git-upload-archive", 403],
    ["GET", "/github-git/o/r.git/info/refs?service=__proto__", 403],
    ["POST", UPLOAD_INFO, 403],
    ["GET", UPLOAD, 403],
    ["POST", `${UPLOAD}?x=1`, 403],
    ["POST", "/github-git/o/%2e%2e/git-upload-pack", 403],
    ["POST", "/github-git/o/x/r.git/git-upload-pack", 403],
    ["POST", "/github-git/o/.git/git-upload-pack", 403],
    ["GET", `${INFO}&x=1`, 403],
    ["GET", "/github-git/o/r.git/info/refs", 403],
    ["POST", `${RECEIVE}?x=1`, 403],
    ["POST", "/github-git/o/%2e%2e/git-receive-pack", 403],
    ["POST", "/github-git/o/../git-receive-pack", 403],
    ["POST", "/github-git/o/x/r.git/git-receive-pack", 403],
    ["POST", "/github-git//r.git/git-receive-pack", 403],
    ["POST", "/github-git/o/.git/git-receive-pack", 403],
    ["POST", `/github-git/${"a".repeat(40)}/r/git-receive-pack`, 403],
    ["PUT", RECEIVE, 403],
    ["GET", RECEIVE, 403],
    ["POST", INFO, 403],
    ["GET", "/github-git/o/r.git/HEAD", 404],
    ["GET", "/github-git/", 404],
    ["GET", "/github-gitx/o/r/info/refs?service=git-receive-pack", 403],
  ];
  for (const [method, url, status] of refused)
    assert.deepEqual(
      parseGitPushTarget(method, url),
      { refusal: "not-push", status },
      `${method} ${url}`,
    );
  assert.deepEqual(
    parseGitPushTarget(
      "POST",
      `/github-git/${"a".repeat(39)}/r/git-receive-pack`,
    ),
    {
      owner: "a".repeat(39),
      repo: "r",
      op: "receive-pack",
      service: "receive-pack",
    },
  );
});

test("E-shape: the shown path is one of four fixed paths for any target under the prefix", () => {
  assert.equal(gitPushShownPath(INFO), GIT_PUSH_SHOWN_PATHS.infoRefs);
  assert.equal(gitPushShownPath(UPLOAD_INFO), GIT_PUSH_SHOWN_PATHS.infoRefs);
  assert.equal(gitPushShownPath(RECEIVE), GIT_PUSH_SHOWN_PATHS.receivePack);
  assert.equal(gitPushShownPath(UPLOAD), GIT_PUSH_SHOWN_PATHS.uploadPack);
  assert.equal(GIT_PUSH_SHOWN_PATHS.uploadPack, "/github-git/upload-pack");
  for (const url of [
    "/github-git/",
    "/github-git/o/r.git/git-upload-archive",
    "/github-git/%zz/../?x=y",
    `/github-git/${"x".repeat(5000)}`,
  ])
    assert.equal(gitPushShownPath(url), GIT_PUSH_SHOWN_PATHS.other);
  assert.equal(
    gitPushShownPath("/github-git/o/r/info/refs?service=git-upload-pack"),
    GIT_PUSH_SHOWN_PATHS.infoRefs,
  );
  for (const url of ["/github-git", "/mcp", "/anthropic/v1/messages", ""])
    assert.equal(gitPushShownPath(url), undefined);
});

test("E-ticket: tickets are pdpt_ hashes in memory, reusable until expiry, bound to client and repository, 32 per client", () => {
  let now = 5_000;
  const tickets = createPushTickets({ now: () => now });
  const { ticket, expiresAt } = tickets.mint("c1", "Castlabs", "Fake-Repo");
  assert.match(ticket, /^pdpt_[A-Za-z0-9_-]{43}$/);
  assert.equal(expiresAt, 5_000 + 600_000);
  assert.ok(tickets.check("c1", "castlabs", "fake-repo", ticket));
  assert.ok(tickets.check("c1", "CASTLABS", "FAKE-REPO", ticket), "reusable");
  assert.equal(tickets.check("c2", "castlabs", "fake-repo", ticket), false);
  assert.equal(tickets.check("c1", "castlabs", "other", ticket), false);
  assert.equal(tickets.check("c1", "other", "fake-repo", ticket), false);
  assert.equal(tickets.check("c1", "castlabs", "fake-repo", unminted()), false);
  assert.equal(tickets.check("c1", "castlabs", "fake-repo", "x"), false);
  now = expiresAt - 1;
  assert.ok(tickets.check("c1", "castlabs", "fake-repo", ticket));
  now = expiresAt + 1;
  assert.equal(tickets.check("c1", "castlabs", "fake-repo", ticket), false);

  // 33 mints drop the client's oldest; another client's are untouched.
  const theirs = tickets.mint("c2", "o", "r").ticket;
  const mine = Array.from(
    { length: 33 },
    () => tickets.mint("c1", "o", "r").ticket,
  );
  assert.equal(tickets.check("c1", "o", "r", mine[0]!), false);
  for (const one of mine.slice(1))
    assert.ok(tickets.check("c1", "o", "r", one));
  assert.ok(tickets.check("c2", "o", "r", theirs));
});

test("git.pushTicket: github.com and owner/repo[.git] by git.credential's rules, else invalid_params", () => {
  const tickets = createPushTickets();
  const answer = pushTicketFor(tickets, "c1", {
    host: "GitHub.com",
    path: "castlabs/fake-repo.git",
  }).json as { ticket: string; expiresAt: number };
  assert.deepEqual(Object.keys(answer).sort(), ["expiresAt", "ticket"]);
  assert.ok(tickets.check("c1", "castlabs", "fake-repo", answer.ticket));
  for (const request of [
    { host: "gitlab.com", path: "o/r" },
    { host: "github.com:443", path: "o/r" },
    { host: "github.com", path: "o/r/x" },
    { host: "github.com", path: "o/.git" },
    { host: "github.com", path: "/o/r" },
    { host: "github.com", path: "o/r?x" },
    { host: "github.com", path: `${"a".repeat(40)}/r` },
  ])
    assert.throws(
      () => pushTicketFor(tickets, "c1", request),
      (err: { code?: string }) => err.code === "invalid_params",
      JSON.stringify(request),
    );
});

// --- the route ---------------------------------------------------------------

test("E-ticket: a minted ticket matches the shape the relay accepts; the sweep forgets expired tickets of every client", () => {
  let now = 0;
  const tickets = createPushTickets({ now: () => now, ttlMs: 1_000 });
  const old = tickets.mint("c1", "o", "r").ticket;
  assert.match(old, PUSH_TICKET_RE);
  now = 2_000;
  const fresh = tickets.mint("c2", "o", "r").ticket;
  assert.equal(tickets.check("c1", "o", "r", old), false);
  assert.ok(tickets.check("c2", "o", "r", fresh));
  // Two mints never repeat a ticket.
  assert.notEqual(tickets.mint("c2", "o", "r").ticket, fresh);
});

test("E-map: every refusal has its status and the marked fixed text, the ticket's 401 included (D10)", () => {
  const expected: Record<GitPushRefusal, number> = {
    origin: 403,
    "not-push": 403,
    "content-type": 415,
    "bad-request": 400,
    ticket: 401,
    busy: 503,
    "too-large": 413,
    "not-connected": 403,
    "pat-missing": 403,
    reconnect: 403,
    "vault-locked": 503,
    "vault-unavailable": 503,
    "github-refused": 403,
    "no-push": 403,
    "not-found": 404,
    moved: 403,
    upstream: 502,
    timeout: 504,
    uncovered: 404,
    "coverage-unknown": 503,
    "pat-other-user": 403,
    "identity-unproven": 403,
    "pat-rejected": 403,
    "no-read": 403,
  };
  for (const [code, status] of Object.entries(expected) as [
    GitPushRefusal,
    number,
  ][]) {
    const refusal = gitPushRefusal(code);
    assert.equal(refusal.status, status, code);
    assert.match(
      refusal.body,
      new RegExp(`^${GATEWAY_REFUSAL_MARKER} [^\\n]+\\.\\n$`),
      code,
    );
    // Fixed texts: no request, repository or upstream string.
    for (const word of [
      OWNER,
      REPO,
      "github-git",
      "pdpt_",
      "Basic",
      "ghp_",
      "github_pat_",
      "x-access-token",
    ])
      assert.ok(!refusal.body.includes(word), `${code}: ${word}`);
  }
  assert.equal(
    gitPushRefusal("bad-request").body,
    gitPushRefusal("not-push").body,
  );
  assert.equal(
    gitPushRefusal("not-connected").body,
    `${GATEWAY_REFUSAL_MARKER} GitHub is not connected at the gateway; connect it on the gateway page.\n`,
  );
  assert.equal(
    gitPushRefusal("no-push").body,
    `${GATEWAY_REFUSAL_MARKER} No push access to this repository with your GitHub account through the gateway, or the gateway's GitHub App is not installed on it.\n`,
  );
});
