/** Actual index.ts routes, disposable server/data/home, loopback discovery only. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { test, vi } from "vitest";
import WebSocket from "ws";
import type { CredentialProfileSummary } from "@assistant/shared";
import {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import {
  WorkerConnection,
  WorkerMethodError,
} from "./workerProtocol/connection.ts";
import { socketEndpoint } from "./workerProtocol/unixSocketTransport.ts";
import { serverSourceArgs, serverSourceEnv } from "./test/serverSourceChild.ts";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

function stop(child: ChildProcess): Promise<void> {
  if (!child.pid) return Promise.resolve();
  const ended =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : once(child, "exit").then(() => undefined);
  // The isolated app owns a broker/worker too. Clean its group even after an
  // early app exit. Never leave a fixture child behind after a boot failure.
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return ended;
}

test("HTTP endpoint accounts CRUD, metadata, Test and origin edit persist separately without secret responses", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "endpoint-http-fixture-"));
  const home = join(tmp, "home");
  const data = join(tmp, "data");
  mkdirSync(home);
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\nname = Fixture\nemail = fixture@example.invalid\n",
  );
  writeFileSync(join(tmp, "app.json"), JSON.stringify({ dataDir: data }));
  const token = "fixture-http-auth";
  const key = "fixture-endpoint-http-key";
  const discoveries: string[] = [];
  const upstream = createServer((req, res) => {
    discoveries.push(req.url ?? "");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "llama3" }] }));
  });
  const upstreamPort = await listen(upstream);
  // Reserve an ephemeral port, then give it to the fixture app. No production
  // port or environment identity is inherited.
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  let child: ChildProcess | undefined;
  let output = "";
  try {
    child = spawn(
      process.execPath,
      serverSourceArgs("tsx", resolve("src/index.ts")),
      {
        cwd: resolve("."),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: serverSourceEnv({
          PATH: process.env.PATH,
          HOME: home,
          LANG: "C.UTF-8",
          NODE_ENV: "test",
          ASSISTANT_CWD: tmp,
          DATA_DIR: data,
          ASSISTANT_CONFIG: join(tmp, "app.json"),
          ASSISTANT_TOKEN: token,
          ASSISTANT_HOST: "127.0.0.1",
          ASSISTANT_PORT: String(port),
          ASSISTANT_BACKGROUND_FETCH: "0",
          ASSISTANT_BACKGROUND_PR_SYNC: "0",
        }),
      },
    );
    const ready = new Promise<void>((done, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Fixture app did not listen: ${output}`)),
        25_000,
      );
      const capture = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("server listening on")) {
          clearTimeout(timeout);
          done();
        }
      };
      child!.stdout!.on("data", capture);
      child!.stderr!.on("data", capture);
      child!.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child!.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Fixture app exited ${code}: ${output}`));
      });
    });
    await ready;
    const request = async (path = "", method = "GET", body?: unknown) => {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/credential-profiles${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(5000),
        },
      );
      const text = await response.text();
      assert.equal(
        text.includes(key),
        false,
        "wire must not expose the endpoint key",
      );
      assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
      return JSON.parse(text) as {
        profile: CredentialProfileSummary;
        profiles: CredentialProfileSummary[];
        ok?: boolean;
      };
    };
    const a = (
      await request("", "POST", {
        name: "Endpoint Alpha",
        provider: "openai-compatible",
      })
    ).profile;
    const b = (
      await request("", "POST", {
        name: "Endpoint Beta",
        provider: "openai-compatible",
      })
    ).profile;
    assert.notEqual(a.id, b.id);
    for (const account of [a, b]) {
      assert.match(account.id, /^openai-compatible-[0-9a-f]{12}$/);
      await request(`/${account.id}/endpoint`, "PATCH", {
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: key,
        thinkingFormat: "none",
      });
      await request(`/${account.id}/endpoint/test`, "POST");
      const stored = JSON.parse(
        readFileSync(
          join(data, "credential-profiles", account.id, "endpoint.json"),
          "utf8",
        ),
      );
      assert.equal(stored.apiKey, key);
      assert.equal(stored.models[0].id, "llama3");
      assert.equal(
        statSync(join(data, "credential-profiles", account.id, "endpoint.json"))
          .mode & 0o777,
        0o600,
      );
    }
    await assert.rejects(
      request(`/${a.id}`, "PATCH", {
        name: "Must not land",
        enabled: false,
        priority: "high",
      }),
      /Priority must be an integer/,
    );
    const unchanged = (await request()).profiles.find((p) => p.id === a.id);
    assert.equal(unchanged?.name, a.name);
    assert.equal(unchanged?.enabled, a.enabled);
    const updated = (
      await request(`/${a.id}`, "PATCH", {
        name: "Renamed Alpha",
        enabled: false,
        enterprise: true,
        priority: 17,
      })
    ).profile;
    assert.equal(updated.name, "Renamed Alpha");
    assert.equal(updated.enabled, false);
    assert.equal(updated.enterprise, true);
    assert.equal(updated.priority, 17);
    let listed = (await request()).profiles;
    assert.deepEqual(
      listed.find((p) => p.id === a.id),
      updated,
    );
    assert.equal(
      listed.find((p) => p.id === b.id)?.endpoint?.apiKeyConfigured,
      true,
    );
    const changed = (
      await request(`/${a.id}/endpoint`, "PATCH", {
        baseUrl: "http://127.0.0.2:9/v1",
      })
    ).profile;
    assert.equal(changed.endpoint?.apiKeyConfigured, false);
    assert.deepEqual(changed.endpoint?.models, []);
    listed = (await request()).profiles;
    assert.equal(
      listed.find((p) => p.id === b.id)?.endpoint?.models[0]?.id,
      "llama3",
    );
    const registry = readFileSync(
      join(data, "credential-profiles", "profiles.json"),
      "utf8",
    );
    assert.equal(registry.includes(key), false);
    assert.equal(output.includes(key), false);
    assert.equal(discoveries.length, 2);
    await request(`/${a.id}`, "DELETE");
    await request(`/${b.id}`, "DELETE");
    assert.equal(
      (await request()).profiles.some((p) => p.id === a.id || p.id === b.id),
      false,
    );
  } finally {
    if (child) await stop(child);
    await new Promise<void>((done) => upstream.close(() => done()));
    rmSync(tmp, { recursive: true, force: true });
  }
}, 40_000);

/** Both mutation route fixtures use the real app and link with an isolated home/data dir. */
async function startClientProfileApp(tmp: string, token: string) {
  const home = join(tmp, "h");
  const data = join(tmp, "d");
  mkdirSync(home);
  mkdirSync(data);
  writeFileSync(join(tmp, "app.json"), JSON.stringify({ dataDir: data }));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  const child = spawn(
    process.execPath,
    serverSourceArgs("tsx", resolve("src/index.ts")),
    {
      cwd: resolve("."),
      detached: true,
      stdio: "ignore",
      env: serverSourceEnv({
        PATH: process.env.PATH,
        HOME: home,
        DATA_DIR: data,
        PI_OFFLINE: "1",
        NODE_ENV: "test",
        ASSISTANT_CWD: tmp,
        ASSISTANT_CONFIG: join(tmp, "app.json"),
        ASSISTANT_TOKEN: token,
        ASSISTANT_HOST: "127.0.0.1",
        ASSISTANT_PORT: String(port),
        ASSISTANT_GATEWAY_RELAY: `${join(tmp, "relay")},1`,
        ASSISTANT_BACKGROUND_FETCH: "0",
        ASSISTANT_BACKGROUND_PR_SYNC: "0",
      }),
    },
  );
  return { child, port };
}

test("HTTP Clear uses gateway 1.17, reconciles each attempt once and refuses a 1.16 peer", async () => {
  const tmp = mkdtempSync("/tmp/cc");
  const token = "fixture-account-clear-auth";
  const accountId = "claude-a";
  const account = {
    id: accountId,
    provider: "claude",
    name: "Gateway Claude",
    enabled: true,
    needsLogin: false,
  };
  let loginRunning = true;
  let version = GATEWAY_CLIENT_PROTOCOL.version;
  let publishedPeer: WorkerConnection | undefined;
  let listFails = false;
  let clearFails = false;
  let listCalls = 0;
  const clears: unknown[] = [];
  const peers = new Set<WorkerConnection>();
  const snapshot = () => ({
    accounts: [
      version === "gateway-client/1.16"
        ? account
        : { ...account, loginRunning },
    ],
  });
  const relay = createSocketServer((socket) => {
    const peer = new WorkerConnection(socketEndpoint(socket), {
      protocol: { ...GATEWAY_CLIENT_PROTOCOL, version },
      handshake: { role: "server", admit: () => undefined },
      handlers: {
        [CLIENT_METHODS.hello]: async () =>
          encodeClientMessage({ clientId: "c-fixture", userId: "u-fixture" }),
        [CLIENT_METHODS.reconcileWorker]: async () =>
          encodeClientMessage({ revoked: [] }),
        [CLIENT_METHODS.toolsList]: async () =>
          encodeClientMessage({ tools: [] }),
        [CLIENT_METHODS.integrationStatus]: async () => {
          // The real link asks for status only after it publishes the connection.
          publishedPeer = peer;
          return encodeClientMessage({
            connected: false,
            connectWith: "token",
          });
        },
        [CLIENT_METHODS.listAccounts]: async () => {
          listCalls++;
          if (listFails) throw new Error("fixture list failure");
          return encodeClientMessage(snapshot());
        },
        [CLIENT_METHODS.loginClear]: async ({ json }) => {
          clears.push(json);
          if ((json as { accountId?: string }).accountId !== accountId)
            throw new WorkerMethodError(
              "unknown_account",
              "fixture refusal text",
            );
          loginRunning = false;
          if (clearFails) throw new Error("fixture failure after Clear");
          return encodeClientMessage({});
        },
      },
    });
    peers.add(peer);
    void peer.ended.then(() => peers.delete(peer));
  });
  const peer = () => [...peers].at(-1)!;
  let child: ChildProcess | undefined;
  let browser: WebSocket | undefined;
  try {
    relay.listen(join(tmp, "relay"));
    await once(relay, "listening");
    const app = await startClientProfileApp(tmp, token);
    child = app.child;
    const request = async (path = "", method = "GET") => {
      const response = await fetch(
        `http://127.0.0.1:${app.port}/api/credential-profiles${path}`,
        {
          method,
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(6000),
        },
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          profiles?: CredentialProfileSummary[];
        },
      };
    };
    const clear = (id = accountId) => request(`/${id}/login/clear`, "POST");
    const running = async () =>
      (await request()).body.profiles?.find((p) => p.id === accountId)
        ?.gatewayLoginRunning;
    const pushAccounts = () =>
      peer().request(
        CLIENT_METHODS.accountsChanged,
        encodeClientMessage(snapshot()),
      );
    const restartLogin = async () => {
      loginRunning = true;
      await pushAccounts();
      assert.equal(await running(), true);
    };
    const failed = (error: string) => ({ status: 400, body: { error } });
    const s4 =
      "The credential gateway didn't confirm this change, so Settings may be out of date. Check the account before trying again.";
    const ok = { status: 200, body: { ok: true } };
    await vi.waitFor(async () => assert.equal(await running(), true), {
      timeout: 25_000,
    });
    assert.equal((await request(`/${accountId}/login/clear`)).status, 405);
    assert.deepEqual(clears, []);
    assert.equal(listCalls, 1);

    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    browser = socket;
    let invalidations = 0;
    let lastPong: string | undefined;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        type: string;
        id?: string;
      };
      if (message.type === "accountHealthChanged") invalidations++;
      if (message.type === "pong") lastPong = message.id;
    });
    await once(socket, "open");
    const drain = async (id: string) => {
      socket.send(JSON.stringify({ type: "ping", id }));
      await vi.waitFor(() => assert.equal(lastPong, id));
      const count = invalidations;
      invalidations = 0;
      return count;
    };
    await drain("before-clear");
    assert.deepEqual(await clear(), ok);
    assert.equal(await running(), undefined);
    assert.equal(listCalls, 2);
    assert.equal(await drain("after-clear"), 1);

    await restartLogin();
    assert.equal(await drain("after-restart"), 1);
    clearFails = true;
    assert.deepEqual(await clear(), failed(s4));
    assert.equal(await running(), undefined);
    assert.equal(listCalls, 3);

    await restartLogin();
    listFails = true;
    assert.deepEqual(await clear(), failed(s4));
    assert.equal(await running(), true);
    assert.equal(listCalls, 4);
    listFails = false;
    const lostPeer = peer();
    lostPeer.end("fixture redial");
    await vi.waitFor(
      async () => {
        assert.ok(publishedPeer && publishedPeer !== lostPeer);
        assert.equal(await running(), undefined);
      },
      { timeout: 8_000 },
    );
    assert.equal(listCalls, 5);

    await restartLogin();
    clearFails = false;
    listFails = true;
    assert.deepEqual(await clear(), ok);
    assert.equal(await running(), true);
    assert.equal(listCalls, 6);
    await pushAccounts();
    assert.equal(await running(), undefined);

    listFails = false;
    assert.deepEqual(
      await clear("claude-missing"),
      failed("Credential profile not found."),
    );
    assert.equal(listCalls, 7);
    assert.deepEqual(
      clears,
      [
        { accountId },
        { accountId },
        { accountId },
        { accountId },
        { accountId: "claude-missing" },
      ],
      "each click sends exactly one strict payload, even across a redial",
    );

    version = "gateway-client/1.16";
    const modernPeer = peer();
    modernPeer.end("fixture older peer");
    await vi.waitFor(
      () => assert.ok(publishedPeer && publishedPeer !== modernPeer),
      {
        timeout: 8_000,
      },
    );
    assert.deepEqual(
      await clear(),
      failed("the gateway does not support clearing a login yet; update it"),
    );
    assert.equal(clears.length, 5);
    assert.equal(listCalls, 8);
  } finally {
    browser?.terminate();
    if (child) await stop(child);
    for (const connection of peers) connection.end("fixture closed");
    await new Promise<void>((done) => relay.close(() => done()));
    rmSync(tmp, { recursive: true, force: true });
  }
}, 40_000);

test.each([
  "gateway-client/1.18",
  "gateway-client/1.17",
  "gateway-client/1.16",
  "gateway-client/1.15",
])(
  "HTTP metadata PATCH through a client link speaking to %s",
  async (version) => {
    // 1.18 (Task-1645) adds Enterprise and Priority to accounts.update.
    const routed = version === "gateway-client/1.18";
    const tmp = mkdtempSync("/tmp/cu");
    const socketPath = join(tmp, "relay");
    const accountId = "claude-a";
    const token = "fixture-account-patch-auth";
    let account: Record<string, unknown> = {
      id: accountId,
      provider: "claude",
      name: "Before",
      enabled: true,
      needsLogin: false,
    };
    let listFails = false;
    let accountListed = true;
    let updateFails = false;
    let listCalls = 0;
    const updates: unknown[] = [];
    const peers = new Set<WorkerConnection>();
    const reply = (json: object) => Promise.resolve(encodeClientMessage(json));
    const relay = createSocketServer((socket) => {
      const peer = new WorkerConnection(socketEndpoint(socket), {
        protocol: { ...GATEWAY_CLIENT_PROTOCOL, version },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: () =>
            reply({ clientId: "c-fixture", userId: "u-fixture" }),
          [CLIENT_METHODS.reconcileWorker]: () => reply({ revoked: [] }),
          [CLIENT_METHODS.toolsList]: () => reply({ tools: [] }),
          [CLIENT_METHODS.listAccounts]: async () => {
            listCalls++;
            if (listFails) throw new Error("fixture list failure");
            return reply({ accounts: accountListed ? [account] : [] });
          },
          [CLIENT_METHODS.updateAccount]: async ({ json }) => {
            updates.push(json);
            const { accountId: id, ...patch } = json as {
              accountId: string;
              name?: string;
              enabled?: boolean;
              enterprise?: boolean;
              priority?: number;
            };
            if (id !== accountId)
              throw new WorkerMethodError(
                "unknown_account",
                "fixture refusal text",
              );
            account = { ...account, ...patch };
            if (updateFails)
              throw new Error("fixture failure after applying metadata");
            return reply({});
          },
        },
      });
      peers.add(peer);
      void peer.ended.then(() => peers.delete(peer));
    });
    let child: ChildProcess | undefined;
    let browser: WebSocket | undefined;
    try {
      relay.listen(socketPath);
      await once(relay, "listening");
      const app = await startClientProfileApp(tmp, token);
      child = app.child;
      const { port } = app;
      const request = async (id?: string, patch?: object) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/credential-profiles${id ? `/${id}` : ""}`,
          {
            method: patch ? "PATCH" : "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            ...(patch ? { body: JSON.stringify(patch) } : {}),
            signal: AbortSignal.timeout(6000),
          },
        );
        return {
          status: response.status,
          body: (await response.json()) as {
            profiles?: CredentialProfileSummary[];
            profile?: CredentialProfileSummary | null;
            error?: string;
          },
        };
      };
      const patch = (body: object) => request(accountId, body);
      const mirrored = async () =>
        (await request()).body.profiles?.find((p) => p.id === accountId);
      const failed = (error: string) => ({ status: 400, body: { error } });
      const s4 =
        "The credential gateway didn't confirm this change, so Settings may be out of date. Check the account before trying again.";
      await vi.waitFor(
        async () => assert.equal((await mirrored())?.name, "Before"),
        { timeout: 25_000 },
      );
      assert.equal(listCalls, 1);
      // Type errors answer before anything is sent, on every version.
      assert.deepEqual(
        await patch({ name: "Rejected", enabled: "false" }),
        failed("Enabled must be a boolean."),
      );
      assert.deepEqual(
        await patch({ priority: 1.5 }),
        failed("Priority must be an integer."),
      );
      assert.deepEqual(
        await patch({ enterprise: "yes" }),
        failed("Enterprise must be a boolean."),
      );
      assert.deepEqual(updates, []);
      // An older edge gets no patch that carries Enterprise or Priority, not
      // even its name or enabled part.
      if (!routed) {
        for (const body of [
          { enterprise: true },
          { priority: 2 },
          { name: "X", priority: 2 },
          { enabled: false, enterprise: true },
        ])
          assert.deepEqual(
            await patch(body),
            failed(
              "Update the credential gateway to change Enterprise or Priority.",
            ),
          );
        assert.deepEqual(updates, []);
        assert.equal(listCalls, 1);
      }
      if (version === "gateway-client/1.15") {
        assert.deepEqual(
          await patch({ name: "Unsupported" }),
          failed(
            "Update the credential gateway to rename or disable accounts.",
          ),
        );
        assert.deepEqual(updates, []);
        assert.equal(listCalls, 1);
        return;
      }

      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      browser = socket;
      let cardInvalidations = 0;
      let lastPong: string | undefined;
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as {
          type: string;
          id?: string;
        };
        if (message.type === "accountHealthChanged") cardInvalidations++;
        if (message.type === "pong") lastPong = message.id;
      });
      await once(socket, "open");
      // A pong drains any earlier invalidation on this browser's connection.
      const drain = async (id: string) => {
        socket.send(JSON.stringify({ type: "ping", id }));
        await vi.waitFor(() => assert.equal(lastPong, id));
        const count = cardInvalidations;
        cardInvalidations = 0;
        return count;
      };

      const rename = await patch({ name: "After" });
      assert.equal(rename.status, 200);
      assert.equal(rename.body.profile?.name, "After");
      const toggle = await patch({ enabled: false });
      assert.equal(toggle.status, 200);
      assert.equal(toggle.body.profile?.enabled, false);
      assert.equal(toggle.body.profile?.name, "After");
      assert.deepEqual(updates, [
        { accountId, name: "After" },
        { accountId, enabled: false },
      ]);
      assert.equal(listCalls, 3);

      await drain("before-recovery");
      updateFails = true;
      assert.deepEqual(
        await patch({
          name: "Read back",
          enabled: true,
          ...(routed ? { priority: 3 } : {}),
        }),
        failed(s4),
      );
      assert.equal((await mirrored())?.name, "Read back");
      assert.equal((await mirrored())?.enabled, true);
      assert.equal((await mirrored())?.priority, routed ? 3 : 0);
      assert.equal(listCalls, 4);
      const reread = await drain("reread");

      listFails = true;
      assert.deepEqual(
        await patch({ name: "Read on reconnect", enabled: false }),
        failed(s4),
      );
      assert.equal((await mirrored())?.name, "Read back");
      assert.equal(listCalls, 5);
      listFails = false;
      const peer = [...peers][0]!;
      peer.end("fixture redial");
      await vi.waitFor(
        async () => assert.equal((await mirrored())?.name, "Read on reconnect"),
        { timeout: 8_000 },
      );
      assert.equal((await mirrored())?.enabled, false);
      assert.equal(listCalls, 6);
      const reconnect = await drain("reconnect");

      updateFails = false;
      listFails = true;
      const confirmed = await patch({ name: "Read from push", enabled: true });
      assert.equal(confirmed.status, 200);
      assert.equal((await mirrored())?.name, "Read on reconnect");
      assert.equal(listCalls, 7);
      const beforePush = await drain("before-push");
      const pushAccounts = () =>
        [...peers][0]!.request(
          CLIENT_METHODS.accountsChanged,
          encodeClientMessage({ accounts: [account] }),
        );
      await pushAccounts();
      assert.equal((await mirrored())?.name, "Read from push");
      assert.equal((await mirrored())?.enabled, true);
      const push = await drain("push");
      await pushAccounts();
      const duplicate = await drain("duplicate");
      assert.deepEqual(
        { reread, reconnect, beforePush, push, duplicate },
        { reread: 1, reconnect: 1, beforePush: 0, push: 1, duplicate: 0 },
      );

      listFails = false;
      assert.deepEqual(
        await request(
          "claude-missing",
          routed ? { enterprise: true } : { enabled: false },
        ),
        failed("Credential profile not found."),
      );
      assert.equal(listCalls, 8);
      assert.equal(updates.length, 6, "no mutation retries");

      if (routed) {
        // Each sends exactly its fields, once; the answer is the re-read.
        const priority = await patch({ priority: 2 });
        assert.equal(priority.status, 200);
        assert.equal(priority.body.profile?.priority, 2);
        assert.deepEqual(updates.at(-1), { accountId, priority: 2 });
        const enterprise = await patch({ enterprise: true });
        assert.equal(enterprise.status, 200);
        assert.equal(enterprise.body.profile?.enterprise, true);
        assert.equal(enterprise.body.profile?.priority, 2);
        assert.deepEqual(updates.at(-1), { accountId, enterprise: true });
        const mixed = await patch({ name: "Mixed", priority: 5 });
        assert.equal(mixed.status, 200);
        assert.equal(mixed.body.profile?.name, "Mixed");
        assert.equal(mixed.body.profile?.priority, 5);
        assert.equal(mixed.body.profile?.enterprise, true);
        assert.deepEqual(updates.at(-1), {
          accountId,
          name: "Mixed",
          priority: 5,
        });
        assert.equal(updates.length, 9);
        assert.equal(listCalls, 11);
      }

      // A concurrent removal can leave no summary even for a confirmed write.
      accountListed = false;
      assert.deepEqual(await patch({ enabled: true }), {
        status: 200,
        body: { profile: null },
      });
      assert.equal(await mirrored(), undefined);
    } finally {
      browser?.terminate();
      if (child) await stop(child);
      for (const peer of peers) peer.end("fixture closed");
      await new Promise<void>((done) => relay.close(() => done()));
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  40_000,
);

test("HTTP Clear the unfinished login: POST only, ok with the gateway off, refuses an unknown account, and no summary is login-stuck", async () => {
  // A short /tmp root holding every directory the app may write or read.
  const tmp = mkdtempSync("/tmp/lc");
  const home = join(tmp, "h");
  const data = join(tmp, "d");
  const isolated = {
    HOME: home,
    DATA_DIR: data,
    TMPDIR: join(tmp, "t"),
    CLAUDE_CONFIG_DIR: join(tmp, "c"),
    PI_CODING_AGENT_DIR: join(tmp, "p"),
  };
  assert.match(tmp, /^\/tmp\/lc[A-Za-z0-9]{6}$/);
  for (const dir of Object.values(isolated)) {
    assert.ok(dir.startsWith(`${tmp}/`));
    mkdirSync(dir);
  }
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\nname = Fixture\nemail = fixture@example.invalid\n",
  );
  writeFileSync(join(tmp, "app.json"), JSON.stringify({ dataDir: data }));
  const token = "fixture-http-auth";
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  let child: ChildProcess | undefined;
  let output = "";
  try {
    // No ASSISTANT_GATEWAY: the switch stays off, so no gateway starts.
    child = spawn(
      process.execPath,
      serverSourceArgs("tsx", resolve("src/index.ts")),
      {
        cwd: resolve("."),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: serverSourceEnv({
          PATH: process.env.PATH,
          ...isolated,
          PI_OFFLINE: "1",
          LANG: "C.UTF-8",
          NODE_ENV: "test",
          ASSISTANT_CWD: tmp,
          ASSISTANT_CONFIG: join(tmp, "app.json"),
          ASSISTANT_TOKEN: token,
          ASSISTANT_HOST: "127.0.0.1",
          ASSISTANT_PORT: String(port),
          ASSISTANT_BACKGROUND_FETCH: "0",
          ASSISTANT_BACKGROUND_PR_SYNC: "0",
        }),
      },
    );
    await new Promise<void>((done, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Fixture app did not listen: ${output}`)),
        25_000,
      );
      const capture = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("server listening on")) {
          clearTimeout(timeout);
          done();
        }
      };
      child!.stdout!.on("data", capture);
      child!.stderr!.on("data", capture);
      child!.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child!.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Fixture app exited ${code}: ${output}`));
      });
    });
    const request = async (path: string, method = "POST", body?: object) => {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/credential-profiles${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(5000),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    // A first run has no account at all, and listing makes none.
    assert.deepEqual(await request("", "GET"), {
      status: 200,
      body: { profiles: [] },
    });
    assert.deepEqual((await request("", "GET")).body, { profiles: [] });
    const created = async (provider: string) =>
      (
        (await request("", "POST", { name: provider, provider })).body as {
          profile: CredentialProfileSummary;
        }
      ).profile.id;
    const claude = await created("claude");
    const openai = await created("openai-codex");
    assert.deepEqual(await request(`/${claude}/login/clear`), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual(await request(`/${openai}/login/clear`), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual(await request(`/${claude}/login/clear`, "GET"), {
      status: 405,
      body: { error: "Method not allowed" },
    });
    assert.deepEqual(await request("/cp_missing/login/clear"), {
      status: 400,
      body: { error: "Credential profile not found." },
    });
    const listed = await request("", "GET");
    assert.equal(listed.status, 200);
    const summaries = (listed.body as { profiles: CredentialProfileSummary[] })
      .profiles;
    assert.deepEqual(
      summaries.map((profile) => profile.id),
      [claude, openai],
    );
    assert.ok(summaries.every((profile) => profile.loginStuck === undefined));
  } finally {
    if (child) await stop(child);
    rmSync(tmp, { recursive: true, force: true });
  }
}, 40_000);
