import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  CODER_CANARY,
  CODER_HOST,
  CODER_ORIGIN,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import {
  coderUser,
  encodeCoderTokenRecord,
  readCoderToken,
} from "./coderToken.ts";

let fake: Awaited<ReturnType<typeof startCoderFake>>;
beforeAll(async () => {
  fake = await startCoderFake();
});
afterEach(() => fake.reset());
afterAll(() => fake.close());

test("GET users/me checks identity on the configured host, not the connect override", async () => {
  assert.deepEqual(await coderUser(CODER_ORIGIN, CODER_TOKEN, fake.endpoint), {
    kind: "ok",
    id: CODER_OWNER,
    username: "fixture-owner",
  });
  assert.deepEqual(fake.seen, [
    {
      method: "GET",
      path: "/api/v2/users/me",
      host: `${CODER_HOST}:8443`,
      servername: CODER_HOST,
      token: CODER_TOKEN,
      authorization: undefined,
      body: "",
    },
  ]);
  assert.deepEqual(
    await coderUser(
      "https://other.example.test:8443",
      CODER_TOKEN,
      fake.endpoint,
    ),
    { kind: "unreachable" },
  );
  assert.equal(fake.seen.length, 1, "wrong TLS name sends no HTTP request");
});

test("identity refuses bad credentials and malformed responses without echo or redirect", async () => {
  for (const token of ["", "contains space", "line\n", "é", "x".repeat(256)]) {
    assert.deepEqual(await coderUser(CODER_ORIGIN, token, fake.endpoint), {
      kind: "invalid",
    });
  }
  assert.deepEqual(fake.seen, []);
  assert.deepEqual(
    await coderUser(CODER_ORIGIN, "different-fixture-token", fake.endpoint),
    { kind: "rejected" },
  );
  for (const body of [
    { id: "00000000-0000-0000-0000-000000000000", username: "valid-name" },
    { id: CODER_OWNER, username: CODER_TOKEN },
    { id: CODER_OWNER, username: "bad\nname" },
    {
      id: CODER_OWNER,
      username: "fixture-owner",
      other: "x".repeat(64 * 1024),
    },
  ]) {
    fake.respond(coderReply(200, body));
    assert.deepEqual(
      await coderUser(CODER_ORIGIN, CODER_TOKEN, fake.endpoint),
      { kind: "unreachable" },
    );
  }
  fake.respond((_request, res) => {
    res.writeHead(302, { Location: "/api/v2/users/me" });
    res.end(CODER_CANARY);
  });
  assert.deepEqual(await coderUser(CODER_ORIGIN, CODER_TOKEN, fake.endpoint), {
    kind: "unreachable",
  });
  assert.equal(fake.seen.length, 6);
});

test("strict vault record decoder rejects malformed or differently bound records", async () => {
  const fields = {
    deploymentUrl: CODER_ORIGIN,
    coderUserId: CODER_OWNER,
    username: "fixture-owner",
    token: CODER_TOKEN,
    addedAt: 12345,
  };
  const good = encodeCoderTokenRecord(fields);
  const read = (credential: string) =>
    readCoderToken(
      {
        integrationGet: async (id, name) => {
          assert.equal(id, "gateway-user");
          assert.equal(name, "coder");
          return { ok: true, credential };
        },
      },
      "gateway-user",
      CODER_ORIGIN,
    );
  assert.deepEqual(await read(good), {
    kind: "ok",
    record: { kind: "coder-token", v: 1, ...fields },
  });
  for (const patch of [
    { kind: "google-oauth" },
    { v: 2 },
    { owner_id: CODER_OWNER },
    { deploymentUrl: `${CODER_ORIGIN}/` },
    { deploymentUrl: "https://different.example.test" },
    { deploymentUrl: "http://coder.example.test" },
    { coderUserId: "not-uuid" },
    { username: "" },
    { token: "x\r" },
    { addedAt: 0 },
  ])
    assert.deepEqual(
      await read(
        JSON.stringify({ kind: "coder-token", v: 1, ...fields, ...patch }),
      ),
      { kind: "reconnect" },
    );
  assert.deepEqual(await read("not JSON"), { kind: "reconnect" });
});
