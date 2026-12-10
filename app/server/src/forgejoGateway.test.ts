/**
 * Client mode's Forgejo end to end (Task-1607 plan v03, AC3, AC7, the
 * Pandeck half of AC8, AC11 and R5): `forgejoRequest` and
 * `forgejoDownloadBytes` with a gateway config, through `remoteForgejo.ts`,
 * a link that serializes each request and answer as JSON the way the
 * worker protocol carries them, and the real edge (`gateway/forgejoApi.ts`)
 * against a loopback Forgejo (`test/forgejoFake.ts`) and a stub vault. No
 * call goes out of this server by `fetch` except an off-instance download,
 * which carries no credential. Every token and name is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import {
  ForgejoHttpError,
  forgejoDownloadBytes,
  forgejoRequest,
  resolveForgejoLogin,
  type ForgejoApiConfig,
} from "./forgejoClient.ts";
import {
  forgejoGatewayTransport,
  installRemoteForgejo,
  type RemoteForgejoHandle,
  type RemoteForgejoResult,
} from "./remoteForgejo.ts";
import {
  decodeForgejoApiAnswer,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import { createForgejoApi } from "./gateway/forgejoApi.ts";
import { encodeForgejoTokenRecord } from "./gateway/forgejoToken.ts";
import type { IntegrationRecord } from "./gateway/vaultPort.ts";
import { WorkerMethodError } from "./workerProtocol/connection.ts";
import type { Payload } from "./workerProtocol/codec.ts";
import {
  FORGEJO_FAKE_HOST,
  FORGEJO_FAKE_TOKEN,
  FORGEJO_FAKE_USER,
  forgejoBytes,
  forgejoJson,
  startForgejoFake,
  type ForgejoFake,
} from "./test/forgejoFake.ts";

const MIB = 1024 * 1024;
const INSTANCE = `https://${FORGEJO_FAKE_HOST}`;
const AUTH = `token ${FORGEJO_FAKE_TOKEN}`;

let fake: ForgejoFake;
/** Off-instance object storage: what reached it, and with which headers. */
let storage: http.Server;
let storageUrl: string;
const stored: Array<{ url: string; authorization: string | undefined }> = [];
let storageBody = Buffer.alloc(0);

beforeAll(async () => {
  fake = await startForgejoFake();
  storage = http.createServer((req, res) => {
    stored.push({
      url: req.url ?? "",
      authorization: req.headers.authorization,
    });
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": storageBody.length,
    });
    res.end(storageBody);
  });
  await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
  storageUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
}, 60_000);

let handle: RemoteForgejoHandle | undefined;
let vaultReads = 0;
let fetchSpy: ReturnType<typeof vi.spyOn>;

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  fake.reset();
  stored.length = 0;
  vaultReads = 0;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await fake.close();
  await new Promise<void>((resolve) => storage.close(() => resolve()));
});

/**
 * The edge for user u1, its vault holding `record`, reached through a link
 * that sends every request and answer through `JSON` as the wire does.
 */
function wire(
  record: IntegrationRecord = {
    ok: true,
    credential: encodeForgejoTokenRecord({
      baseUrl: INSTANCE,
      login: FORGEJO_FAKE_USER.login,
      forgejoUserId: FORGEJO_FAKE_USER.id,
      token: FORGEJO_FAKE_TOKEN,
      addedAt: 1_900_000_000_000,
    }),
  },
): ForgejoApiConfig {
  const api = createForgejoApi({
    vault: {
      integrationGet() {
        vaultReads += 1;
        return Promise.resolve(record);
      },
    } as never,
    instance: INSTANCE,
    log: () => {},
    endpoint: fake.endpoint,
  });
  const roundTrip = (payload: Payload): Payload =>
    JSON.parse(JSON.stringify(payload)) as Payload;
  handle = installRemoteForgejo({
    async call(request, maxBodyBytes, signal): Promise<RemoteForgejoResult> {
      try {
        const answer = await api.call(
          roundTrip(encodeClientMessage(request)),
          { id: "c_fake1", userId: "u1" },
          signal,
        );
        return {
          ok: true,
          answer: decodeForgejoApiAnswer(roundTrip(answer), maxBodyBytes),
        };
      } catch (err) {
        if (err instanceof WorkerMethodError)
          return { ok: false, code: err.code };
        throw err;
      }
    },
  });
  handle.connected(true);
  // Nothing in client mode goes out by `fetch` but an off-instance download.
  fetchSpy = vi.spyOn(globalThis, "fetch");
  const gateway = forgejoGatewayTransport();
  assert.ok(gateway);
  return { baseUrl: INSTANCE, gateway };
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/* ------------------------------- AC3: requests ------------------------------ */

test("a GET goes out with its query and the vault's token, and its total count comes back", async () => {
  const config = wire();
  fake.respond(forgejoJson(200, [{ id: 1 }], { "x-total-count": "41" }));
  const res = await forgejoRequest<Array<{ id: number }>>(
    config,
    "GET",
    "/repos/acme/app/pulls",
    { query: { state: "open", limit: 50, page: undefined } },
  );
  assert.deepEqual(res.data, [{ id: 1 }]);
  assert.equal(res.status, 200);
  assert.equal(res.totalCount, 41);
  assert.equal(res.principal, `gateway:${INSTANCE}#${FORGEJO_FAKE_USER.login}`);
  assert.deepEqual(
    fake.seen.map((r) => [r.method, r.url, r.authorization]),
    [["GET", "/api/v1/repos/acme/app/pulls?state=open&limit=50", AUTH]],
  );
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("a POST carries its JSON body", async () => {
  const config = wire();
  fake.respond(forgejoJson(201, { number: 12 }));
  const res = await forgejoRequest<{ number: number }>(
    config,
    "POST",
    "/repos/acme/app/pulls",
    { body: { title: "Ü & <b>", head: "feature", base: "main" } },
  );
  assert.equal(res.data.number, 12);
  const [seen] = fake.seen;
  assert.equal(seen?.method, "POST");
  assert.equal(seen?.url, "/api/v1/repos/acme/app/pulls");
  assert.deepEqual(JSON.parse(seen?.body ?? ""), {
    title: "Ü & <b>",
    head: "feature",
    base: "main",
  });
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("a non-2xx answer is the fetch leg's ForgejoHttpError", async () => {
  const config = wire();
  fake.respond(forgejoJson(404, { message: "repo not found" }));
  await assert.rejects(
    forgejoRequest(config, "GET", "/repos/acme/gone"),
    (err: unknown) =>
      err instanceof ForgejoHttpError &&
      err.status === 404 &&
      err.message ===
        "Forgejo API returned HTTP 404 for GET /api/v1/repos/acme/gone: repo not found",
  );
});

test("raw mode reads a diff as text", async () => {
  const config = wire();
  const diff = "diff --git a/x b/x\n+ünïcode\n";
  fake.respond((_request, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(diff);
  });
  const res = await forgejoRequest<string>(
    config,
    "GET",
    "/repos/acme/app/pulls/3.diff",
    { raw: true },
  );
  assert.equal(res.data, diff);
  assert.equal(fake.seen[0]?.accept, "text/plain");
});

test("a path's repeated query keys, the contents root and an on-instance URL arrive as written", async () => {
  const config = wire();
  fake.respond(forgejoJson(200, []));
  await forgejoRequest(
    config,
    "GET",
    "/repos/acme/app/issues?labels=a&labels=b&state=all",
    { query: { state: "open" } },
  );
  await forgejoRequest(config, "GET", "/repos/acme/app/contents/", {
    query: { ref: "main" },
  });
  await forgejoRequest(
    config,
    "GET",
    `${INSTANCE}/api/v1/repos/acme/app/pulls?page=2`,
  );
  assert.deepEqual(
    fake.seen.map((r) => r.url),
    [
      "/api/v1/repos/acme/app/issues?labels=a&labels=b&state=open",
      "/api/v1/repos/acme/app/contents?ref=main",
      "/api/v1/repos/acme/app/pulls?page=2",
    ],
  );
});

test("a URL off the instance is refused here, nothing sent", async () => {
  const config = wire();
  await assert.rejects(
    forgejoRequest(config, "GET", "https://elsewhere.example/api/v1/user"),
    /forwards Forgejo requests only to the configured instance/,
  );
  assert.equal(fake.seen.length, 0);
  assert.equal(vaultReads, 0);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("the login is freshly probed through the gateway on every resolution", async () => {
  const config = wire();
  assert.equal(await resolveForgejoLogin(config), FORGEJO_FAKE_USER.login);
  assert.equal(await resolveForgejoLogin(config), FORGEJO_FAKE_USER.login);
  assert.deepEqual(
    fake.seen.map((r) => r.url),
    ["/api/v1/user", "/api/v1/user"],
  );
});

test("F004: a working token resolves a renamed account despite old vault metadata", async () => {
  const config = wire();
  fake.respond(
    forgejoJson(200, { ...FORGEJO_FAKE_USER, login: "renamed-user" }),
  );
  assert.equal(await resolveForgejoLogin(config), "renamed-user");
  assert.equal(await resolveForgejoLogin(config), "renamed-user");
  assert.equal(vaultReads, 2);
  assert.deepEqual(
    fake.seen.map((r) => [r.method, r.url, r.authorization]),
    [
      ["GET", "/api/v1/user", AUTH],
      ["GET", "/api/v1/user", AUTH],
    ],
  );
  assert.equal(fetchSpy.mock.calls.length, 0);
});

/* ---------------------- AC7: the instance and the token --------------------- */

test("Settings naming another instance gets the fixed text before any I/O", async () => {
  wire();
  const gateway = forgejoGatewayTransport();
  assert.ok(gateway);
  await assert.rejects(
    forgejoRequest(
      { baseUrl: "https://other.example", gateway },
      "GET",
      "/user",
    ),
    /Settings → Forgejo names another one\./,
  );
  assert.equal(fake.seen.length, 0);
  assert.equal(vaultReads, 0);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("no token at the gateway reads as not connected", async () => {
  const config = wire({ ok: false, absent: true });
  await assert.rejects(
    forgejoRequest(config, "GET", "/user"),
    /Forgejo is not connected at the gateway; enter an access token/,
  );
  assert.equal(fake.seen.length, 0);
});

/* --------------------------- AC8: byte downloads ---------------------------- */

const RAW = `${INSTANCE}/acme/app/raw/branch/main/assets/blob.bin`;

test("a download keeps every byte, 25 MiB through base64 and back", async () => {
  const config = wire();
  const bytes = Buffer.alloc(25 * MIB);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7919) & 0xff;
  bytes.set([0x00, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0xf0, 0x28], 0);
  fake.respond(forgejoBytes(200, bytes));
  const got = await forgejoDownloadBytes(config, RAW, 25 * MIB);
  assert.equal(got.length, bytes.length);
  assert.equal(sha(got), sha(bytes));
  assert.deepEqual(
    fake.seen.map((r) => [r.url, r.authorization, r.accept]),
    [["/acme/app/raw/branch/main/assets/blob.bin", AUTH, "*/*"]],
  );
  assert.equal(fetchSpy.mock.calls.length, 0);
}, 60_000);

test("a download past maxBytes keeps its first maxBytes", async () => {
  const config = wire();
  const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  fake.respond(forgejoBytes(200, bytes));
  const got = await forgejoDownloadBytes(config, RAW, 1000);
  assert.equal(sha(got), sha(bytes.subarray(0, 1000)));
});

test("an off-instance redirect is fetched with no Authorization", async () => {
  const config = wire();
  storageBody = Buffer.from([0, 1, 2, 0xfe, 0xff]);
  fake.respond((_request, res) => {
    res.writeHead(302, { location: `${storageUrl}/objects/abc?sig=x` });
    res.end();
  });
  const got = await forgejoDownloadBytes(config, RAW, MIB);
  assert.equal(sha(got), sha(storageBody));
  assert.equal(fake.seen.length, 1);
  assert.deepEqual(stored, [
    { url: "/objects/abc?sig=x", authorization: undefined },
  ]);
});

test("a download_url off the instance is fetched directly, with no Authorization", async () => {
  const config = wire();
  storageBody = Buffer.from("lfs object");
  const got = await forgejoDownloadBytes(config, `${storageUrl}/lfs/1`, MIB);
  assert.equal(got.toString(), "lfs object");
  assert.equal(fake.seen.length, 0);
  assert.equal(vaultReads, 0);
  assert.deepEqual(stored, [{ url: "/lfs/1", authorization: undefined }]);
});

test("one on-instance redirect is followed through the gateway, a second fails", async () => {
  const config = wire();
  fake.respond((request, res) => {
    if (request.url.includes("/raw/branch/")) {
      res.writeHead(307, {
        location: "/acme/app/raw/commit/0123abcd/assets/blob.bin",
      });
      res.end();
      return;
    }
    res.writeHead(200, { "content-length": 3 });
    res.end("abc");
  });
  assert.equal(
    (await forgejoDownloadBytes(config, RAW, MIB)).toString(),
    "abc",
  );
  assert.deepEqual(
    fake.seen.map((r) => [r.url, r.authorization]),
    [
      ["/acme/app/raw/branch/main/assets/blob.bin", AUTH],
      ["/acme/app/raw/commit/0123abcd/assets/blob.bin", AUTH],
    ],
  );

  fake.reset();
  fake.respond((_request, res) => {
    res.writeHead(302, { location: "/acme/app/raw/branch/main/again" });
    res.end();
  });
  await assert.rejects(
    forgejoDownloadBytes(config, RAW, MIB),
    /Forgejo raw download failed with HTTP 302\./,
  );
  assert.equal(fake.seen.length, 2);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

/* -------------------- AC11: escaping-heavy contents bodies ------------------ */

test("an escaping-heavy contents answer arrives intact; a malformed one fails to parse", async () => {
  const config = wire();
  const content = Buffer.from('"\\\u0001<>&'.repeat(200_000)).toString(
    "base64",
  );
  fake.respond(forgejoJson(200, { type: "file", content }));
  const res = await forgejoRequest<{ content: string }>(
    config,
    "GET",
    "/repos/acme/app/contents/a.txt",
  );
  assert.equal(res.data.content, content);

  fake.reset();
  fake.respond((_request, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"type":"file","content":"\\u00');
  });
  await assert.rejects(
    forgejoRequest(config, "GET", "/repos/acme/app/contents/a.txt"),
    SyntaxError,
  );
});
