/**
 * Task-1617 PR2 (D-T): the gateway page's model discovery on the edge
 * (`compatDiscovery.ts`) over the real compatible accounts
 * (`compatAccounts.ts`), a fake vault whose calls a test can hold, a real
 * forwarding-pair store and loopback fixture endpoints. Every refusal leaves
 * the profile, its pushes and its forwarding pair as they were and puts the
 * key in no log line, message or profile. Every key and endpoint is fake.
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { afterEach, describe, test } from "vitest";
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import type { CompatSave } from "./clientMethods.ts";
import {
  createCompatAccounts,
  decodeCompatKeys,
  encodeCompatKeys,
} from "./compatAccounts.ts";
import {
  CompatDiscoveryCancelled,
  CompatDiscoveryRefusal,
  collectModels,
  createCompatDiscovery,
  type CollectOutcome,
  type CompatDiscoveryLimits,
} from "./compatDiscovery.ts";
import { createCompatUpstream } from "./compatUpstream.ts";
import { ProfileRegistry, type EndpointProfile } from "./profiles.ts";
import type { IntegrationRecord, IntegrationWrite } from "./vaultPort.ts";
import { edgeTlsFor } from "./x509.ts";

/**
 * The synthetic key (E3): every 4 characters hold `"`, so every 16-byte
 * window of its JSON form holds `\` and of its URI form `%`; its standard
 * base64 holds `+` in every 16 characters, so base64url (`-`) differs; no
 * `-` or `_`; printable ASCII, as the `Authorization` header carries it.
 */
const K = '"~~~'.repeat(8);
const F = credentialForms(K);
const M = credentialMatcher(F);
const URI = encodeURIComponent(K);
const JSON_FORM = JSON.stringify(K).slice(1, -1);
const BASE64URL = Buffer.from(K).toString("base64url");
const BASE64 = Buffer.from(K).toString("base64");
/** The raw form and every normalization group. */
const FORMS: Record<string, string> = {
  raw: K,
  uri: URI,
  json: JSON_FORM,
  base64: BASE64,
  base64url: BASE64URL,
};

const tls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
/** A CA the fixtures' leaf does not chain to. */
const OTHER_CA = edgeTlsFor(["localhost"], undefined).caCertPem;

interface Held {
  release(): void;
}

/** A vault record per user; any call can be held until released. */
function fakeVault() {
  const records = new Map<string, string>();
  const calls: string[] = [];
  let state: "open" | "locked" | "unavailable" = "open";
  const holds: Array<{ what: string; arrived: (held: Held) => void }> = [];
  const gate = async (what: string): Promise<void> => {
    calls.push(what);
    const at = holds.findIndex((hold) => hold.what === what);
    if (at === -1) return;
    const [hold] = holds.splice(at, 1);
    await new Promise<void>((resolve) => hold!.arrived({ release: resolve }));
  };
  const write = (): IntegrationWrite | undefined =>
    state === "locked"
      ? { ok: false, locked: true }
      : state === "unavailable"
        ? { ok: false, unavailable: true }
        : undefined;
  return {
    records,
    calls,
    setState(next: typeof state) {
      state = next;
    },
    /** The next call named `what` ("get u1", "put u1") waits for release. */
    hold(what: string): Promise<Held> {
      return new Promise((arrived) => holds.push({ what, arrived }));
    },
    port: {
      async integrationGet(userId: string): Promise<IntegrationRecord> {
        await gate(`get ${userId}`);
        if (state === "locked") return { ok: false, locked: true };
        if (state === "unavailable") return { ok: false, unavailable: true };
        const text = records.get(userId);
        return text === undefined
          ? { ok: false, absent: true }
          : { ok: true, credential: text };
      },
      async integrationPut(
        userId: string,
        _integration: string,
        credential: string,
      ): Promise<IntegrationWrite> {
        await gate(`put ${userId}`);
        const refused = write();
        if (refused) return refused;
        records.set(userId, credential);
        return { ok: true };
      },
      async integrationClear(userId: string): Promise<IntegrationWrite> {
        await gate(`clear ${userId}`);
        const refused = write();
        if (refused) return refused;
        records.delete(userId);
        return { ok: true };
      },
    },
  };
}

interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
}

interface Endpoint {
  origin: string;
  /** `<origin>/v1`. */
  base: string;
  port: number;
  seen: Seen[];
  /** Answers whose socket closed before the fixture finished writing. */
  closedEarly: number;
  close(): Promise<void>;
}

type Respond = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const endpoints: Endpoint[] = [];

afterEach(async () => {
  while (endpoints.length) await endpoints.pop()!.close();
});

/** A loopback endpoint; `secure` serves the `localhost` leaf of `tls`. */
async function endpoint(
  respond: Respond,
  options: {
    secure?: boolean;
    onConnection?: (socket: net.Socket) => void;
  } = {},
): Promise<Endpoint> {
  const fake = { seen: [] as Seen[], closedEarly: 0 } as Endpoint;
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    fake.seen.push({ path: req.url ?? "", headers: req.headers });
    res.on("close", () => {
      if (!res.writableFinished) fake.closedEarly += 1;
    });
    respond(req, res);
  };
  const server = options.secure
    ? https.createServer(
        { key: tls.serverKeyPem, cert: tls.serverCertPem },
        handler,
      )
    : http.createServer(handler);
  if (options.onConnection) server.on("connection", options.onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.port = (server.address() as net.AddressInfo).port;
  fake.origin = options.secure
    ? `https://localhost:${fake.port}`
    : `http://127.0.0.1:${fake.port}`;
  fake.base = `${fake.origin}/v1`;
  fake.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  endpoints.push(fake);
  return fake;
}

const sendJson = (
  res: http.ServerResponse,
  status: number,
  value: unknown,
): void => {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
};

const modelList = (...ids: string[]) => ({
  object: "list",
  data: ids.map((id) => ({ id, object: "model", owned_by: "fixture" })),
});

/** A promise a test opens. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++)
    await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(condition(), what);
}

function harness(
  options: {
    limits?: CompatDiscoveryLimits;
    compatCa?: string;
    collect?: typeof collectModels;
  } = {},
) {
  const vault = fakeVault();
  const profiles = new ProfileRegistry();
  const owners = new Map<string, string>();
  const upstream = createCompatUpstream();
  const logs: string[] = [];
  const pushes: Array<{ userId: string; profile: EndpointProfile }> = [];
  const discoverySaves: CompatSave[] = [];
  let next = 0;
  const accounts = createCompatAccounts({
    vault: vault.port,
    profiles,
    ownerOf: (id) => owners.get(id),
    accountsOf: (userId) =>
      [...owners].filter(([, owner]) => owner === userId).map(([id]) => id),
    putAccount: (userId, profile) => {
      profiles.upsert(profile);
      owners.set(profile.id, userId);
      pushes.push({ userId, profile: structuredClone(profile) });
    },
    compat: upstream,
    log: (line) => logs.push(line),
    newAccountId: () =>
      `openai-compatible-${(next++).toString(16).padStart(12, "0")}`,
  });
  const discovery = createCompatDiscovery({
    accounts: {
      discoveryTarget: (userId, accountId) =>
        accounts.discoveryTarget(userId, accountId),
      save: (userId, input) => {
        discoverySaves.push(input);
        return accounts.save(userId, input);
      },
    },
    compatCa: options.compatCa ?? tls.caCertPem,
    limits: { deadlineMs: 2_000, ...options.limits },
    ...(options.collect ? { collect: options.collect } : {}),
  });
  const create = (
    userId: string,
    input: Omit<CompatSave, "accountId" | "name"> = {},
  ): Promise<string> => accounts.save(userId, { name: "Fixture", ...input });
  const edit = (
    userId: string,
    accountId: string,
    input: Omit<CompatSave, "accountId">,
  ): Promise<string> => accounts.save(userId, { accountId, ...input });
  /** What `userOperations.removeAccount` does. */
  const remove = (userId: string, id: string): void => {
    profiles.remove(id);
    owners.delete(id);
    accounts.removed(userId, id);
  };
  const endpointOf = (id: string) =>
    (profiles.get(id) as EndpointProfile | undefined)?.endpoint;
  const discover = (
    userId: string,
    id: string,
    signal: AbortSignal = new AbortController().signal,
  ) => discovery.discover(userId, id, signal);
  /** What a discovery may not change, after the test's own changes. */
  const state = (id: string) => ({
    profile: JSON.stringify(profiles.get(id) ?? null),
    pushes: pushes.filter((push) => push.profile.id === id).length,
    current: upstream.current(id),
    generation: upstream.generation(id),
  });
  /** No log line, push or profile holds any credential form of K. */
  const custody = (extra: string[] = []): void => {
    for (const value of [
      ...logs,
      ...extra,
      ...pushes.map((push) => JSON.stringify(push)),
      ...[...owners.keys()].map((id) => JSON.stringify(profiles.get(id))),
    ])
      assert.equal(M.holds(value), false, "a credential form leaked");
  };
  return {
    vault,
    profiles,
    owners,
    upstream,
    logs,
    pushes,
    discoverySaves,
    accounts,
    create,
    edit,
    remove,
    endpointOf,
    discover,
    state,
    custody,
  };
}

type Harness = ReturnType<typeof harness>;

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return assert.fail("expected the discovery to fail");
}

/** A refusal with `code` that changed nothing of `id` since `before`. */
async function refused(
  h: Harness,
  promise: Promise<unknown>,
  code: string,
  id: string,
  before = h.state(id),
): Promise<void> {
  const err = await failure(promise);
  assert.ok(
    err instanceof CompatDiscoveryRefusal,
    `expected a refusal, got ${String(err)}`,
  );
  assert.equal(err.code, code);
  assert.deepEqual(h.state(id), before);
  h.custody([err.message, String(err.stack)]);
}

async function cancelled(
  h: Harness,
  promise: Promise<unknown>,
  id: string,
  before = h.state(id),
): Promise<void> {
  const err = await failure(promise);
  assert.ok(err instanceof CompatDiscoveryCancelled, String(err));
  assert.deepEqual(h.state(id), before);
  h.custody();
}

/** A keyed account of `u1` at `base`. */
const keyed = (
  h: Harness,
  base: string,
  extra: Omit<CompatSave, "accountId" | "name"> = {},
) => h.create("u1", { baseUrl: base, apiKey: K, ...extra });

describe("the synthetic key (E3 precondition)", () => {
  test("its forms are six, and each normalization group needs its own pattern", () => {
    assert.equal(F.length, 6);
    assert.equal(new Set(F.map((form) => form.toString())).size, 6);
    for (const group of [URI, JSON_FORM, BASE64URL]) {
      assert.equal(M.holds(group), true, group);
      const without = F.filter((form) => form.toString() !== group);
      assert.equal(without.length, 5);
      assert.equal(credentialMatcher(without).holds(group), false, group);
    }
    // Padded and unpadded standard base64 overlap; the full matcher holds each.
    assert.equal(M.holds(BASE64), true);
    assert.equal(M.holds(BASE64.replace(/=+$/, "")), true);
    assert.ok(!/[-_]/.test(K) && /^[\x21-\x7e]+$/.test(K));
  });

  // D-T4a: the raw stage alone refuses; the mapped list would be clean.
  for (const [name, form] of Object.entries(FORMS))
    test(`D-T4a raw stage: the ${name} form in an unmapped place`, async () => {
      const literal = name !== "raw";
      const body = literal
        ? JSON.stringify({
            data: [{ id: "m1", owned_by: "fixture", x_note: "" }],
          }).replace('"x_note":""', `"x_note":"${form}"`)
        : `not json ${form}`;
      if (literal) JSON.parse(body);
      const ep = await endpoint((_req, res) => sendJson(res, 200, body));
      const h = harness();
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), "compat_credential_echo", id);
    });

  // D-T4b: the final stage alone refuses; the raw bytes hold no form.
  for (const [name, form] of Object.entries(FORMS))
    for (const field of ["id", "owned_by", "status"] as const)
      test(`D-T4b final stage: the ${name} form \\u-escaped in ${field}`, async () => {
        const escaped = [...form]
          .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join("");
        const body =
          field === "id"
            ? `{"data":[{"id":"m-${escaped}"}]}`
            : field === "owned_by"
              ? `{"data":[{"id":"m1","owned_by":"${escaped}"}]}`
              : `{"data":[{"id":"m1","status":{"value":"${escaped}"}}]}`;
        const parsed = JSON.parse(body) as {
          data: Array<Record<string, unknown>>;
        };
        assert.equal(parsed.data.length, 1);
        assert.equal(M.holds(body), false, "the raw body holds no form");
        const ep = await endpoint((_req, res) => sendJson(res, 200, body));
        const h = harness();
        const id = await keyed(h, ep.base);
        await refused(h, h.discover("u1", id), "compat_credential_echo", id);
      });
});

describe("D-T1/D-T2 model bounds", () => {
  const discovered = async (body: unknown) => {
    const ep = await endpoint((_req, res) => sendJson(res, 200, body));
    const h = harness();
    const id = await keyed(h, ep.base);
    return { h, id };
  };

  test("D-T1: a 513-character id, a 257-character owned_by, n_ctx 2**53 refuse", async () => {
    for (const entry of [
      { id: "m".repeat(513) },
      { id: "m1", owned_by: "o".repeat(257) },
      { id: "m1", meta: { n_ctx: 2 ** 53 } },
    ]) {
      const { h, id } = await discovered({ data: [entry] });
      await refused(h, h.discover("u1", id), "compat_invalid_models", id);
    }
  });

  test("D-T1: a fractional n_ctx is floored", async () => {
    const { h, id } = await discovered({
      data: [{ id: "m1", meta: { n_ctx: 4096.5 } }],
    });
    assert.equal(await h.discover("u1", id), 1);
    assert.equal(h.endpointOf(id)!.models[0]!.contextWindow, 4096);
  });

  test("D-T2: 1,001 models, and 1,000 over 96 KiB, refuse", async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}` }));
    let { h, id } = await discovered({ data: many });
    await refused(h, h.discover("u1", id), "compat_invalid_models", id);
    const long = Array.from({ length: 1000 }, (_, i) => ({
      id: `${"m".repeat(100)}${i}`,
    }));
    ({ h, id } = await discovered({ data: long }));
    await refused(h, h.discover("u1", id), "compat_invalid_models", id);
  });
});

describe("D-T3 collector bounds", () => {
  const LIMITS = { maxBodyBytes: 1024, maxErrorBytes: 512 };
  /** Writes `total` bytes of `fill` in 256-byte chunks, 5 ms apart. */
  const stream =
    (
      status: number,
      total: number,
      head = "",
      headers: http.OutgoingHttpHeaders = {},
    ): Respond =>
    (_req, res) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      let sent = 0;
      const write = (): void => {
        if (res.destroyed) return;
        if (sent >= total) return void res.end();
        const chunk =
          sent === 0 && head ? head : "x".repeat(Math.min(256, total - sent));
        sent += chunk.length;
        res.write(chunk);
        setTimeout(write, 5);
      };
      write();
    };

  test("D-T3a: a 2xx past the cap, and a declared length above it, are destroyed, not drained", async () => {
    for (const respond of [
      stream(200, 8192),
      stream(200, 8192, "", { "content-length": "8192" }),
    ]) {
      const ep = await endpoint(respond);
      const h = harness({ limits: LIMITS });
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), "compat_failed", id);
      await until(
        () => ep.closedEarly === 1,
        "the fixture saw its socket closed early",
      );
    }
  });

  test("D-T3b: gzip, and a redirect, fail; the request is bounded and identity", async () => {
    const gz = await endpoint((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      });
      res.end("\x1f\x8b");
    });
    let h = harness();
    let id = await keyed(h, gz.base);
    await refused(h, h.discover("u1", id), "compat_failed", id);

    const second = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const redirect = await endpoint((_req, res) => {
      res.writeHead(302, { location: `${second.base}/models` });
      res.end();
    });
    h = harness();
    id = await keyed(h, redirect.base);
    await refused(h, h.discover("u1", id), "compat_failed", id);
    assert.equal(second.seen.length, 0);
    const [seen] = redirect.seen;
    assert.equal(seen!.path, "/v1/models");
    assert.equal(seen!.headers["accept-encoding"], "identity");
    assert.equal(seen!.headers.host, `127.0.0.1:${redirect.port}`);
  });

  test("D-T3c: a 401 or 404 past the error cap is failed, not a verdict", async () => {
    for (const status of [401, 404]) {
      // Between the error cap (512) and the 2xx cap (1024).
      const ep = await endpoint(stream(status, 800));
      const h = harness({ limits: LIMITS });
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), "compat_failed", id);
    }
  });

  test("D-T3d: an echo inside the cap beats the cap, 2xx and 401", async () => {
    for (const status of [200, 401]) {
      const ep = await endpoint(stream(status, 8192, `{"k":"${URI}`));
      const h = harness({ limits: LIMITS });
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), "compat_credential_echo", id);
    }
  });
});

describe("D-T4 credential echo, other stages", () => {
  test("D-T4c: the key in a 401 and a 500 body", async () => {
    for (const status of [401, 500]) {
      const ep = await endpoint((_req, res) =>
        sendJson(res, status, { error: K }),
      );
      const h = harness();
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), "compat_credential_echo", id);
    }
  });

  test("D-T4d: a configured key `none` is sent and checked; a keyless account is not", async () => {
    const respond: Respond = (_req, res) =>
      sendJson(res, 200, modelList("none-model"));
    const ep = await endpoint(respond);
    const h = harness();
    const id = await h.create("u1", { baseUrl: ep.base, apiKey: "none" });
    await refused(h, h.discover("u1", id), "compat_credential_echo", id);
    assert.equal(ep.seen[0]!.headers.authorization, "Bearer none");

    const keyless = await h.create("u1", { baseUrl: ep.base });
    assert.equal(await h.discover("u1", keyless), 1);
    assert.equal(ep.seen[1]!.headers.authorization, undefined);
    assert.deepEqual(
      h.endpointOf(keyless)!.models.map((model) => model.id),
      ["none-model"],
    );
  });

  test("D-T4e: a clean keyed discovery puts the key nowhere", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1", "m2")),
    );
    const h = harness();
    const id = await keyed(h, ep.base);
    const answer = await h.discover("u1", id);
    assert.equal(answer, 2);
    h.custody([String(answer)]);
  });
});

describe("D-T5 revision fence", () => {
  const listing: Respond = (_req, res) => sendJson(res, 200, modelList("m1"));

  test("D-T5a1: an edit during the key read is stale", async () => {
    const ep = await endpoint(listing);
    const h = harness();
    const id = await keyed(h, ep.base);
    const held = h.vault.hold("get u1");
    const run = h.discover("u1", id);
    const read = await held;
    await h.edit("u1", id, { thinkingFormat: "qwen" });
    const before = h.state(id);
    read.release();
    await refused(h, run, "compat_stale", id, before);
    assert.equal(ep.seen.length, 0);
  });

  test("D-T5a2: an edit to another origin with a new key is stale, not key-missing", async () => {
    const ep = await endpoint(listing);
    const other = await endpoint(listing);
    const h = harness();
    const id = await keyed(h, ep.base);
    const held = h.vault.hold("get u1");
    const run = h.discover("u1", id);
    const read = await held;
    await h.edit("u1", id, {
      baseUrl: `http://localhost:${other.port}/v1`,
      apiKey: `${K}2`,
    });
    assert.equal(
      decodeCompatKeys(h.vault.records.get("u1")!)![id]!.origin,
      `http://localhost:${other.port}`,
    );
    const before = h.state(id);
    read.release();
    await refused(h, run, "compat_stale", id, before);
    assert.equal(ep.seen.length + other.seen.length, 0);
  });

  for (const locked of [false, true])
    test(`D-T5a${locked ? 4 : 3}: a removal whose cleanup pruned the key${locked ? ", vault locked on release," : ""} is unknown_account`, async () => {
      const ep = await endpoint(listing);
      const h = harness();
      const id = await keyed(h, ep.base);
      const held = h.vault.hold("get u1");
      const run = h.discover("u1", id);
      const read = await held;
      const cleared = h.vault.hold("clear u1");
      h.remove("u1", id);
      (await cleared).release();
      await until(
        () => !h.vault.records.has("u1"),
        "cleanup pruned the record",
      );
      if (locked) h.vault.setState("locked");
      const before = h.state(id);
      read.release();
      await refused(h, run, "unknown_account", id, before);
      assert.equal(ep.seen.length, 0);
    });

  for (const change of ["edit", "remove"] as const)
    test(`D-T5${change === "edit" ? "b" : "c"}: ${change === "edit" ? "an edit" : "a removal"} while the body is held`, async () => {
      const body = gate();
      const writing = gate();
      const ep = await endpoint((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":[');
        writing.open();
        void body.wait.then(() => res.end('{"id":"m1"}]}'));
      });
      const h = harness();
      const id = await keyed(h, ep.base);
      const run = h.discover("u1", id);
      await writing.wait;
      if (change === "edit") await h.edit("u1", id, { thinkingFormat: "qwen" });
      else h.remove("u1", id);
      await settle();
      const before = h.state(id);
      body.open();
      await refused(
        h,
        run,
        change === "edit" ? "compat_stale" : "unknown_account",
        id,
        before,
      );
    });
});

describe("D-T6/D-T7/D-T8 requests and classification", () => {
  test("D-T6: a keyless account sends no Authorization at all", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const h = harness();
    const id = await h.create("u1", { baseUrl: ep.base });
    assert.equal(await h.discover("u1", id), 1);
    assert.ok(!("authorization" in ep.seen[0]!.headers));
  });

  const failLookup =
    (code: string): net.LookupFunction =>
    (_host, _options, callback) =>
      callback(Object.assign(new Error("lookup"), { code }), "");
  const stallLookup: net.LookupFunction = () => {};

  test("D-T7: no name, a closed port, a stalled lookup, a reset connection are unreachable", async () => {
    const closed = await endpoint(() => {});
    const closedBase = closed.base;
    await closed.close();
    endpoints.pop();
    const reset = await endpoint(() => {}, {
      onConnection: (socket) => socket.destroy(),
    });
    for (const [base, limits] of [
      ["http://models.invalid:8080/v1", { lookup: failLookup("ENOTFOUND") }],
      [closedBase, {}],
      [
        "http://models.invalid:8080/v1",
        { lookup: stallLookup, deadlineMs: 300 },
      ],
      [reset.base, {}],
    ] as const) {
      const h = harness({ limits });
      const id = await keyed(h, base);
      await refused(h, h.discover("u1", id), "compat_unreachable", id);
    }
  });

  test("D-T7: a leaf from a CA outside compatCa is tls", async () => {
    const ep = await endpoint(
      (_req, res) => sendJson(res, 200, modelList("m1")),
      { secure: true },
    );
    const h = harness({ compatCa: OTHER_CA });
    const id = await keyed(h, ep.base);
    await refused(h, h.discover("u1", id), "compat_tls", id);
    assert.equal(ep.seen.length, 0);
  });

  test("D-T7: statuses, non-JSON and malformed lists", async () => {
    const cases: Array<[Respond, string]> = [
      [(_q, r) => sendJson(r, 401, {}), "compat_rejected"],
      [(_q, r) => sendJson(r, 403, {}), "compat_rejected"],
      [(_q, r) => sendJson(r, 404, {}), "compat_not_found"],
      [(_q, r) => sendJson(r, 405, {}), "compat_not_found"],
      [(_q, r) => sendJson(r, 500, {}), "compat_failed"],
      [
        (_q, r) => {
          r.writeHead(200, { "content-type": "text/plain" });
          r.end("hello");
        },
        "compat_failed",
      ],
      [(_q, r) => sendJson(r, 200, {}), "compat_failed"],
      [(_q, r) => sendJson(r, 200, { data: "x" }), "compat_failed"],
    ];
    for (const [respond, code] of cases) {
      const ep = await endpoint(respond);
      const h = harness();
      const id = await keyed(h, ep.base);
      await refused(h, h.discover("u1", id), code, id);
    }
  });

  test("D-T7: a stalled body is a timeout; a body cut off is failed", async () => {
    const stalled = await endpoint((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
    });
    let h = harness({ limits: { deadlineMs: 300 } });
    let id = await keyed(h, stalled.base);
    await refused(h, h.discover("u1", id), "compat_timeout", id);

    const cut = await endpoint((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    h = harness();
    id = await keyed(h, cut.base);
    await refused(h, h.discover("u1", id), "compat_failed", id);
  });

  test("D-T7: an empty list is a valid answer", async () => {
    const ep = await endpoint((_req, res) => sendJson(res, 200, { data: [] }));
    const h = harness();
    const id = await keyed(h, ep.base);
    const pushed = h.state(id).pushes;
    assert.equal(await h.discover("u1", id), 0);
    assert.deepEqual(h.endpointOf(id)!.models, []);
    assert.equal(h.state(id).pushes, pushed + 1);
  });

  test("D-T7: one total budget across lookup and headers", async () => {
    const deadlineMs = 500;
    const ep = await endpoint((_req, res) => {
      setTimeout(() => sendJson(res, 200, modelList("m1")), deadlineMs * 0.6);
    });
    const lookup: net.LookupFunction = (_host, options, callback) => {
      setTimeout(() => {
        if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
        else callback(null, "127.0.0.1", 4);
      }, deadlineMs * 0.6);
    };
    const h = harness({ limits: { deadlineMs, lookup } });
    const id = await keyed(h, `http://discovery.test:${ep.port}/v1`);
    const started = performance.now();
    await refused(h, h.discover("u1", id), "compat_timeout", id);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < deadlineMs * 1.3, `took ${elapsed} ms`);
    assert.equal(ep.seen.length, 1);
  });

  test("D-T8: a clean list is saved for the revision read, pushed once, never forwarded", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, {
        data: [
          {
            id: "qwen",
            meta: { n_ctx: 32_768, n_params: 7e9, size: 4e9 },
            status: { value: "loaded" },
          },
          { id: "plain", owned_by: "fixture" },
        ],
      }),
    );
    const h = harness();
    const id = await keyed(h, ep.base, { thinkingFormat: "qwen" });
    const { revision } = h.endpointOf(id)!;
    const pushed = h.state(id).pushes;
    assert.equal(await h.discover("u1", id), 2);
    assert.equal(ep.seen[0]!.headers.authorization, `Bearer ${K}`);
    const pushes = h.pushes.filter((push) => push.profile.id === id);
    assert.equal(pushes.length, pushed + 1);
    const stored = pushes.at(-1)!.profile.endpoint!;
    assert.equal(stored.revision, revision + 1);
    assert.deepEqual(stored.models, [
      {
        id: "qwen",
        name: "qwen",
        input: ["text"],
        contextWindow: 32_768,
        maxTokens: 16_384,
        reasoning: true,
        status: "loaded",
        parameterCount: 7e9,
        sizeBytes: 4e9,
      },
      {
        id: "plain",
        name: "plain",
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 16_384,
        reasoning: true,
        ownedBy: "fixture",
      },
    ]);
    assert.deepEqual(h.discoverySaves, [
      { accountId: id, models: { forRevision: revision, list: stored.models } },
    ]);
    assert.equal(h.upstream.current(id), undefined);
    h.custody();
  });
});

describe("D-T9/D-T10 slots and authority", () => {
  test("D-T9: one discovery per user; another user's proceeds", async () => {
    const answer = gate();
    const ep = await endpoint((_req, res) => {
      void answer.wait.then(() => sendJson(res, 200, modelList("m1")));
    });
    const quick = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const h = harness();
    const id = await keyed(h, ep.base);
    const other = await h.create("u2", { baseUrl: quick.base });
    const first = h.discover("u1", id);
    await until(
      () => ep.seen.length === 1,
      "the first discovery is collecting",
    );
    await refused(h, h.discover("u1", id), "integration_busy", id);
    assert.equal(await h.discover("u2", other), 1);
    answer.open();
    assert.equal(await first, 1);
    assert.equal(await h.discover("u1", id), 1);
  });

  test("D-T10: authority and key refusals send nothing", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const h = harness();
    const id = await keyed(h, ep.base);
    const record = h.vault.records.get("u1")!;
    const restore = () => {
      h.vault.records.set("u1", record);
      h.vault.setState("open");
    };
    // a: another user's account, with no vault read.
    const reads = h.vault.calls.length;
    await refused(h, h.discover("u2", id), "unknown_account", id);
    assert.equal(h.vault.calls.length, reads);
    // b: the entry is for another origin.
    h.vault.records.set(
      "u1",
      encodeCompatKeys({ [id]: { origin: "http://other.test", apiKey: K } }),
    );
    await refused(h, h.discover("u1", id), "compat_key_missing", id);
    // c: no record, and no entry in the record.
    h.vault.records.delete("u1");
    await refused(h, h.discover("u1", id), "compat_key_missing", id);
    h.vault.records.set("u1", encodeCompatKeys({}));
    await refused(h, h.discover("u1", id), "compat_key_missing", id);
    // d: a malformed record.
    h.vault.records.set("u1", "not a record");
    await refused(h, h.discover("u1", id), "compat_key_missing", id);
    // e: locked, unavailable.
    restore();
    h.vault.setState("locked");
    await refused(h, h.discover("u1", id), "vault_locked", id);
    h.vault.setState("unavailable");
    await refused(h, h.discover("u1", id), "vault_unavailable", id);
    restore();
    // f: no base URL.
    const bare = await h.create("u1");
    await refused(h, h.discover("u1", bare), "compat_invalid_url", bare);
    assert.equal(ep.seen.length, 0);
  });
});

describe("D-T11/D-T12 cancellation and the queued save", () => {
  test("D-T11a: an abort during the key read sends nothing", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const h = harness();
    const id = await keyed(h, ep.base);
    const held = h.vault.hold("get u1");
    const abort = new AbortController();
    const run = h.discover("u1", id, abort.signal);
    const read = await held;
    abort.abort();
    read.release();
    await cancelled(h, run, id);
    assert.equal(ep.seen.length, 0);
  });

  test("D-T11b: an abort after the collector and before the save saves nothing", async () => {
    const result = gate();
    const collected = gate();
    const collect = async (): Promise<CollectOutcome> => {
      collected.open();
      await result.wait;
      return {
        kind: "models",
        list: [
          {
            id: "m1",
            name: "m1",
            input: ["text"],
            contextWindow: 1,
            maxTokens: 1,
            reasoning: false,
          },
        ],
      };
    };
    const h = harness({ collect });
    const id = await h.create("u1", { baseUrl: "http://127.0.0.1:9/v1" });
    const abort = new AbortController();
    const run = h.discover("u1", id, abort.signal);
    await collected.wait;
    abort.abort();
    result.open();
    await cancelled(h, run, id);
    assert.deepEqual(h.discoverySaves, []);
  });

  test("D-T11c: an abort during the body closes the socket", async () => {
    const writing = gate();
    const ep = await endpoint((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
      writing.open();
    });
    const h = harness();
    const id = await keyed(h, ep.base);
    const abort = new AbortController();
    const run = h.discover("u1", id, abort.signal);
    await writing.wait;
    abort.abort();
    await cancelled(h, run, id);
    await until(
      () => ep.closedEarly === 1,
      "the fixture saw its socket closed",
    );
  });

  test("D-T12: a queued save outlives an abort, lands once, and holds the slot", async () => {
    const ep = await endpoint((_req, res) =>
      sendJson(res, 200, modelList("m1")),
    );
    const h = harness();
    const id = await keyed(h, ep.base);
    const otherId = await keyed(h, ep.base);
    const { revision } = h.endpointOf(id)!;
    const pushed = h.state(id).pushes;
    const otherPushed = h.state(otherId).pushes;
    // The user's lane: a keyed save of the other account, held in its write.
    const write = h.vault.hold("put u1");
    const laneSave = h.edit("u1", otherId, { apiKey: `${K}3` });
    const lane = await write;
    const abort = new AbortController();
    const run = h.discover("u1", id, abort.signal);
    await until(
      () => h.discoverySaves.length === 1,
      "the discovery's save is queued",
    );
    abort.abort();
    await refused(h, h.discover("u1", id), "integration_busy", id);
    lane.release();
    await laneSave;
    assert.equal(await run, 1);
    assert.equal(h.state(otherId).pushes, otherPushed + 1);
    const pushes = h.pushes.filter((push) => push.profile.id === id);
    assert.equal(pushes.length, pushed + 1);
    assert.equal(pushes.at(-1)!.profile.endpoint!.revision, revision + 1);
    assert.equal(await h.discover("u1", id), 1);
    h.custody();
  });
});

test("the collector never rejects and answers cancelled for an aborted signal", async () => {
  const abort = new AbortController();
  abort.abort();
  const outcome = await collectModels(
    {
      protocol: "http",
      hostname: "127.0.0.1",
      port: 9,
      host: "127.0.0.1:9",
      servername: undefined,
      basePath: "/v1",
      apiKey: K,
      apiKeyConfigured: true,
    },
    { signal: abort.signal, thinkingFormat: "none" },
  );
  assert.deepEqual(outcome, { kind: "cancelled" });
});
