import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import {
  MCP_ACCESS_TTL_MS,
  MCP_GRANT_MAX_AGE_MS,
  MCP_REFRESH_TTL_MS,
  openMcpGrants,
  type McpTokens,
} from "./mcpGrants.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-grants-"));
  dirs.push(dir);
  let at = 1_000_000;
  const clock = { now: () => at, advance: (ms: number) => (at += ms) };
  const logs: string[] = [];
  const open = () => openMcpGrants(dir, clock.now, (line) => logs.push(line));
  return { dir, clock, logs, open };
}

const CLIENT = "pgmc_client-a";
const input = (userId = "u1") => ({
  userId,
  clientId: CLIENT,
  clientName: "Harness",
  scopes: ["jira:read"],
});

function created(answer: McpTokens | "limit_reached"): McpTokens {
  assert.notEqual(answer, "limit_reached");
  return answer as McpTokens;
}

test("a grant's access token authenticates, and only for an hour", () => {
  const { clock, open } = setup();
  const grants = open();
  const tokens = created(grants.create(input()));
  assert.match(tokens.accessToken, /^pgmat_[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refreshToken, /^pgmrt_[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens.expiresIn, 3600);
  assert.equal(grants.authenticate(tokens.accessToken)?.userId, "u1");
  assert.equal(grants.authenticate(tokens.refreshToken), undefined);
  assert.equal(grants.authenticate("pgmat_" + "x".repeat(43)), undefined);
  clock.advance(MCP_ACCESS_TTL_MS);
  assert.equal(grants.authenticate(tokens.accessToken), undefined);
});

test("a refresh token works once, for its client only, and rotates", () => {
  const { open } = setup();
  const grants = open();
  const first = created(grants.create(input()));
  assert.equal(grants.refresh(first.refreshToken, "pgmc_other"), undefined);
  const second = grants.refresh(first.refreshToken, CLIENT);
  assert.ok(second);
  assert.equal(second.grant.id, first.grant.id);
  assert.ok(grants.refresh(second.refreshToken, CLIENT));
});

test("presenting a spent refresh token revokes the grant", () => {
  const { logs, open } = setup();
  const grants = open();
  const first = created(grants.create(input()));
  // Whoever refreshed first now holds the grant's only live token.
  const thief = grants.refresh(first.refreshToken, CLIENT)!;
  assert.equal(grants.refresh(first.refreshToken, CLIENT), undefined);
  assert.equal(grants.authenticate(thief.accessToken), undefined);
  assert.equal(grants.refresh(thief.refreshToken, CLIENT), undefined);
  assert.deepEqual(grants.list("u1"), []);
  assert.ok(logs.some((line) => line.includes("refresh token reused")));
  assert.ok(!logs.some((line) => line.includes(first.refreshToken)));
});

test("the operator's revoke in another process reaches a running store", () => {
  const { open } = setup();
  const running = open();
  const tokens = created(running.create(input()));
  created(running.create(input("u2")));
  const admin = open();
  assert.equal(admin.all().length, 2);
  assert.equal(admin.revokeUser("u1"), 1);
  assert.equal(running.authenticate(tokens.accessToken), undefined);
  assert.equal(running.refresh(tokens.refreshToken, CLIENT), undefined);
  // A later write of the running store does not bring it back.
  created(running.create(input("u2")));
  assert.equal(open().list("u1").length, 0);
});

test("at most two access tokens per grant stay valid", () => {
  const { open } = setup();
  const grants = open();
  const a = created(grants.create(input()));
  const b = grants.refresh(a.refreshToken, CLIENT)!;
  const c = grants.refresh(b.refreshToken, CLIENT)!;
  assert.equal(grants.authenticate(a.accessToken), undefined);
  assert.ok(grants.authenticate(b.accessToken));
  assert.ok(grants.authenticate(c.accessToken));
});

test("refresh tokens last 30 days, grants at most 90", () => {
  const { clock, open } = setup();
  const grants = open();
  let tokens = created(grants.create(input()));
  clock.advance(MCP_REFRESH_TTL_MS - 1);
  tokens = grants.refresh(tokens.refreshToken, CLIENT)!;
  assert.ok(tokens);
  clock.advance(MCP_REFRESH_TTL_MS);
  assert.equal(grants.refresh(tokens.refreshToken, CLIENT), undefined);
  assert.deepEqual(grants.list("u1"), []);

  let kept = created(grants.create(input()));
  for (let at = 0; at < MCP_GRANT_MAX_AGE_MS; at += MCP_REFRESH_TTL_MS / 2) {
    clock.advance(MCP_REFRESH_TTL_MS / 2);
    const next = grants.refresh(kept.refreshToken, CLIENT);
    if (!next) break;
    kept = next;
    assert.ok(
      kept.grant.expiresAt <= kept.grant.createdAt + MCP_GRANT_MAX_AGE_MS,
    );
  }
  assert.equal(grants.refresh(kept.refreshToken, CLIENT), undefined);
});

test("scopes are the grant's, changed and read per call; another user's grant is unknown", () => {
  const { open } = setup();
  const grants = open();
  const tokens = created(grants.create(input()));
  const id = tokens.grant.id;
  assert.deepEqual(grants.scopesOf(id), ["jira:read"]);
  assert.equal(grants.setScopes("u2", id, ["jira:write"]), false);
  assert.equal(grants.setScopes("u1", id, ["not a scope"]), false);
  assert.equal(grants.setScopes("u1", id, ["jira:read", "jira:write"]), true);
  assert.deepEqual(grants.scopesOf(id), ["jira:read", "jira:write"]);
  assert.equal(grants.revoke("u2", id), false);
  assert.equal(grants.list("u2").length, 0);
});

test("revoking ends the access and refresh tokens at once", () => {
  const { open } = setup();
  const grants = open();
  const tokens = created(grants.create(input()));
  assert.equal(grants.revoke("u1", tokens.grant.id), true);
  assert.equal(grants.authenticate(tokens.accessToken), undefined);
  assert.equal(grants.refresh(tokens.refreshToken, CLIENT), undefined);
  assert.equal(grants.scopesOf(tokens.grant.id), undefined);
});

test("only hashes reach the file; a restart keeps refresh tokens, not access tokens", () => {
  const { dir, open } = setup();
  const tokens = created(open().create(input()));
  const text = readFileSync(join(dir, "mcpGrants.json"), "utf8");
  assert.ok(!text.includes(tokens.accessToken));
  assert.ok(!text.includes(tokens.refreshToken));
  assert.ok(!text.includes(CLIENT));
  const reopened = open();
  assert.equal(reopened.authenticate(tokens.accessToken), undefined);
  const next = reopened.refresh(tokens.refreshToken, CLIENT);
  assert.ok(next);
  assert.deepEqual(next.grant.scopes, ["jira:read"]);
});

test("a user holds at most 20 grants", () => {
  const { open } = setup();
  const grants = open();
  for (let i = 0; i < 20; i++) created(grants.create(input()));
  assert.equal(grants.create(input()), "limit_reached");
  created(grants.create(input("u2")));
});

test("another version starts empty; an unreadable file is never written over", () => {
  const { dir, logs, open } = setup();
  const tokens = created(open().create(input()));
  writeFileSync(join(dir, "mcpGrants.json"), '{"v":1,"grants":[]}');
  const reopened = open();
  assert.equal(reopened.refresh(tokens.refreshToken, CLIENT), undefined);
  assert.ok(logs.some((line) => line.includes("another version")));
  writeFileSync(join(dir, "mcpGrants.json"), "{not json");
  const broken = open();
  assert.ok(logs.some((line) => line.includes("unreadable")));
  assert.throws(() => broken.create(input()), /could not read/);
  assert.equal(readFileSync(join(dir, "mcpGrants.json"), "utf8"), "{not json");
});

test("a spent token is recognised however many rotations followed it", () => {
  const { clock, open } = setup();
  const grants = open();
  const first = created(grants.create(input()));
  let current = first;
  for (let i = 0; i < 40; i++) {
    clock.advance(60_000);
    current = grants.refresh(current.refreshToken, CLIENT)!;
    assert.ok(current);
  }
  assert.equal(grants.refresh(first.refreshToken, CLIENT), undefined);
  assert.equal(grants.refresh(current.refreshToken, CLIENT), undefined);
  assert.deepEqual(grants.list("u1"), []);
});

test("a spent token past its own expiry is merely refused", () => {
  const { clock, open } = setup();
  const grants = open();
  const first = created(grants.create(input()));
  let current = first;
  for (let i = 0; i < 3; i++) {
    clock.advance(MCP_REFRESH_TTL_MS / 2);
    current = grants.refresh(current.refreshToken, CLIENT)!;
  }
  // The first token would have expired by now: no evidence of a copy.
  assert.equal(grants.refresh(first.refreshToken, CLIENT), undefined);
  assert.ok(grants.refresh(current.refreshToken, CLIENT));
});

test("each writer changes the latest file: no snapshot undoes another's change", () => {
  const { open } = setup();
  const edge = open();
  const u1 = created(edge.create(input()));
  const u2 = created(edge.create(input("u2")));
  const admin = open();
  // Admin revokes after the edge last read; the edge then writes.
  assert.equal(admin.revokeUser("u1"), 1);
  const u2next = edge.refresh(u2.refreshToken, CLIENT)!;
  assert.ok(u2next);
  assert.equal(open().list("u1").length, 0);
  assert.equal(edge.refresh(u1.refreshToken, CLIENT), undefined);
  // The edge refreshed after the admin last read; the admin then writes.
  const later = edge.refresh(u2next.refreshToken, CLIENT)!;
  assert.equal(admin.revokeUser("nobody"), 0);
  created(admin.create(input("u3")));
  const check = open();
  assert.ok(check.refresh(later.refreshToken, CLIENT));
});

test("a held lock fails every change closed and changes nothing", () => {
  const { dir, open } = setup();
  const grants = open();
  const tokens = created(grants.create(input()));
  writeFileSync(join(dir, "mcpGrants.json.lock"), "12345\n");
  assert.throws(() => grants.refresh(tokens.refreshToken, CLIENT), /lock/);
  assert.throws(() => grants.revoke("u1", tokens.grant.id), /lock/);
  rmSync(join(dir, "mcpGrants.json.lock"));
  assert.ok(grants.refresh(tokens.refreshToken, CLIENT));
});

test("an unknown token is refused from memory, even while the lock is held", () => {
  const { dir, open } = setup();
  const grants = open();
  const tokens = created(grants.create(input()));
  writeFileSync(join(dir, "mcpGrants.json.lock"), "12345\n");
  const started = Date.now();
  assert.equal(grants.refresh(`pgmrt_${"A".repeat(43)}`, CLIENT), undefined);
  assert.ok(Date.now() - started < 200, "no wait on the lock");
  // A known token needs the lock: the edge does not wait, it fails closed.
  assert.throws(() => grants.refresh(tokens.refreshToken, CLIENT), /lock/);
  rmSync(join(dir, "mcpGrants.json.lock"));
  assert.ok(grants.refresh(tokens.refreshToken, CLIENT));
});

test("a malformed version 2 file or grant is never written over", () => {
  const { dir, open } = setup();
  for (const text of ['{"v":2}', '{"v":2,"grants":[{"id":"broken"}]}']) {
    writeFileSync(join(dir, "mcpGrants.json"), text);
    const grants = open();
    assert.throws(() => grants.create(input()), /could not read/);
    assert.equal(readFileSync(join(dir, "mcpGrants.json"), "utf8"), text);
  }
});

test("a known token that cannot change anything is refused without the lock", () => {
  const { clock, dir, open } = setup();
  const grants = open();
  const first = created(grants.create(input()));
  let current = first;
  for (let i = 0; i < 3; i++) {
    clock.advance(MCP_REFRESH_TTL_MS / 2);
    current = grants.refresh(current.refreshToken, CLIENT)!;
  }
  writeFileSync(join(dir, "mcpGrants.json.lock"), "12345\n");
  // An expired spent token, and the live one from another client: no lock.
  assert.equal(grants.refresh(first.refreshToken, CLIENT), undefined);
  assert.equal(grants.refresh(current.refreshToken, "pgmc_other"), undefined);
  // The live one from its client needs the lock.
  assert.throws(() => grants.refresh(current.refreshToken, CLIENT), /lock/);
  rmSync(join(dir, "mcpGrants.json.lock"));
  // A reopened store indexes what it read.
  assert.ok(open().refresh(current.refreshToken, CLIENT));
});
