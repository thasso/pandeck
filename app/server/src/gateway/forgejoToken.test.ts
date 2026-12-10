/**
 * The `forgejo` record and the token check against the pinned instance
 * (Task-1607): the record decodes only whole and normalized; `GET
 * <baseUrl>/api/v1/user` goes only to that instance with the token, follows
 * no redirect and answers fixed kinds. Every token and name here is fake.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  FORGEJO_FAKE_HOST,
  FORGEJO_FAKE_TOKEN,
  FORGEJO_FAKE_USER,
  forgejoJson,
  startForgejoFake,
  type ForgejoFake,
} from "../test/forgejoFake.ts";
import {
  decodeForgejoTokenRecord,
  encodeForgejoTokenRecord,
  forgejoTokenOf,
  forgejoTokenUser,
} from "./forgejoToken.ts";

const INSTANCE = `https://${FORGEJO_FAKE_HOST}`;
const FIELDS = {
  baseUrl: INSTANCE,
  login: FORGEJO_FAKE_USER.login,
  forgejoUserId: FORGEJO_FAKE_USER.id,
  token: FORGEJO_FAKE_TOKEN,
  addedAt: 1_900_000_000_000,
};

let fake: ForgejoFake;
beforeAll(async () => {
  fake = await startForgejoFake();
}, 60_000);
afterEach(() => fake.reset());
afterAll(() => fake.close());

test("the record round-trips and decodes only whole, normalized and token-shaped", () => {
  const text = encodeForgejoTokenRecord(FIELDS);
  assert.deepEqual(decodeForgejoTokenRecord(text), {
    kind: "forgejo-token",
    v: 1,
    ...FIELDS,
  });
  const full = JSON.parse(text) as Record<string, unknown>;
  for (const bad of [
    { ...full, kind: "github-pat" },
    { ...full, v: 2 },
    { ...full, baseUrl: `${INSTANCE}/` },
    { ...full, baseUrl: "http://git.example.test" },
    { ...full, login: "a b" },
    { ...full, forgejoUserId: 0 },
    { ...full, token: "has space" },
    { ...full, token: "" },
    { ...full, addedAt: 0 },
    { ...full, extra: 1 },
  ])
    assert.equal(decodeForgejoTokenRecord(JSON.stringify(bad)), undefined);
  assert.equal(decodeForgejoTokenRecord("not json"), undefined);
});

test("the vault's answer reads as ok, absent, locked, unavailable or malformed", () => {
  assert.equal(
    forgejoTokenOf({ ok: true, credential: encodeForgejoTokenRecord(FIELDS) })
      .kind,
    "ok",
  );
  assert.equal(forgejoTokenOf({ ok: false, absent: true }).kind, "absent");
  assert.equal(forgejoTokenOf({ ok: false, locked: true }).kind, "locked");
  assert.equal(
    forgejoTokenOf({ ok: false, unavailable: true }).kind,
    "unavailable",
  );
  assert.equal(
    forgejoTokenOf({ ok: true, credential: "{}" }).kind,
    "malformed",
  );
});

test("the check asks the pinned instance's /api/v1/user with the token, under its base path", async () => {
  assert.deepEqual(
    await forgejoTokenUser(
      `${INSTANCE}/forgejo`,
      FORGEJO_FAKE_TOKEN,
      fake.endpoint,
    ),
    {
      kind: "ok",
      login: FORGEJO_FAKE_USER.login,
      forgejoUserId: FORGEJO_FAKE_USER.id,
    },
  );
  const [seen] = fake.seen;
  assert.equal(seen!.url, "/forgejo/api/v1/user");
  assert.equal(seen!.host, FORGEJO_FAKE_HOST);
  assert.equal(seen!.servername, FORGEJO_FAKE_HOST);
  assert.equal(seen!.authorization, `token ${FORGEJO_FAKE_TOKEN}`);
});

test("a 401 is rejected; a redirect is not followed; a body of another shape is unreachable; a bad shape sends nothing", async () => {
  assert.deepEqual(
    await forgejoTokenUser(INSTANCE, "fake-other-token", fake.endpoint),
    { kind: "rejected" },
  );
  fake.respond((_request, res) => {
    res.writeHead(302, { location: "https://elsewhere.example/api/v1/user" });
    res.end();
  });
  assert.deepEqual(
    await forgejoTokenUser(INSTANCE, FORGEJO_FAKE_TOKEN, fake.endpoint),
    { kind: "unreachable" },
  );
  assert.equal(fake.seen.length, 2);
  fake.respond(forgejoJson(200, { login: "", id: 1 }));
  assert.deepEqual(
    await forgejoTokenUser(INSTANCE, FORGEJO_FAKE_TOKEN, fake.endpoint),
    { kind: "unreachable" },
  );
  fake.reset();
  for (const [baseUrl, token] of [
    [INSTANCE, "has space"],
    [INSTANCE, ""],
    ["http://git.example.test", FORGEJO_FAKE_TOKEN],
  ] as const)
    assert.deepEqual(await forgejoTokenUser(baseUrl, token, fake.endpoint), {
      kind: "invalid",
    });
  assert.equal(fake.seen.length, 0);
});
