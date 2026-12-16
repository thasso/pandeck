/**
 * Client mode's settings mirror over the wire (Task-1652 PR1, AC11-AC21): a
 * stub edge over a Unix socket serves `settings.subscribe` and
 * `settings.items` from an in-memory profile, or defers, refuses or never
 * answers them, pushes `settings.events`, and can announce an older version
 * on its next accept. The cache lives in the suite's temporary `DATA_DIR`.
 * Every value is fake; none may reach a log.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import type { Payload } from "./workerProtocol/codec.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-client-settings-home-"));
process.env.HOME = home;

const { DATA_DIR } = await import("./config.ts");
const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { WorkerConnection, WorkerMethodError } =
  await import("./workerProtocol/connection.ts");
const { socketEndpoint } =
  await import("./workerProtocol/unixSocketTransport.ts");
const { CLIENT_METHODS, GATEWAY_CLIENT_PROTOCOL, encodeClientMessage } =
  await import("./gateway/clientMethods.ts");
const { encodeLeaseGranted, encodeLeaseRevoked } =
  await import("./gateway/controlMethods.ts");

const CACHE = join(DATA_DIR, "settings", "gateway-settings.json");
const NS_A = "a".repeat(32);
const NS_B = "b".repeat(32);
const MARKER = "link-settings-value-marker";
const USER = "u-stub";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
  rmSync(CACHE, { recursive: true, force: true });
  rmSync(`${CACHE}.tmp`, { force: true });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

type Connection = InstanceType<typeof WorkerConnection>;
type Event =
  | { kind: "upsert"; id: string; revision: number; value: unknown }
  | { kind: "delete"; id: string; revision: number };

interface SettingsCall {
  method: string;
  json: Record<string, unknown>;
  connection: Connection;
  signal: AbortSignal;
}

/**
 * Answers a settings call itself, or `undefined` for the profile's own
 * answer. Never settling and ignoring the signal is an edge that ignores
 * cancel.
 */
type SettingsHook = (call: SettingsCall) => Promise<Payload> | undefined;

/**
 * Lets socket I/O run until `condition` holds, for up to 10 s of real time;
 * safe under faked timers, unlike `vi.waitFor`, which would advance them.
 */
async function until(condition: () => boolean, what = "condition") {
  const deadline = performance.now() + 10_000;
  while (!condition() && performance.now() < deadline)
    await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), `timed out waiting for ${what}`);
}

async function stubEdge(
  options: {
    namespace?: string;
    hook?: SettingsHook;
    /** Holds the account list, so the link stays unpublished. */
    accountsHeld?: Promise<void>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "stub-edge-settings-"));
  const socketPath = join(dir, "edge.sock");
  const profile = {
    namespace: options.namespace ?? NS_A,
    revision: 0,
    seq: 0,
    entries: new Map<string, { revision: number; value: unknown }>(),
  };
  const state = {
    version: "gateway-client/1.19",
    hook: options.hook,
    connections: [] as Connection[],
    settingsCalls: [] as SettingsCall[],
    serving: new Map<Connection, number>(),
    maxServing: 0,
    grants: 0,
    revokes: 0,
  };
  const events = (ids: Iterable<string>): Event[] =>
    [...ids].flatMap((id) => {
      const entry = profile.entries.get(id);
      return entry ? [{ kind: "upsert" as const, id, ...entry }] : [];
    });
  const answer = (call: SettingsCall): Payload => {
    if (call.method === CLIENT_METHODS.settingsItems)
      return encodeClientMessage({
        namespace: profile.namespace,
        events: events(call.json.ids as string[]),
      });
    if (call.json.digest === true)
      return encodeClientMessage({
        namespace: profile.namespace,
        seq: profile.seq,
        entries: [...profile.entries].map(([id, { revision }]) => ({
          id,
          revision,
        })),
      });
    return encodeClientMessage({
      namespace: profile.namespace,
      seq: profile.seq,
      events: events(profile.entries.keys()),
    });
  };
  /** A plain write: applied and pushed as one batch, then its revisions. */
  const answerWrite = async (call: SettingsCall): Promise<Payload> => {
    const events = call.json.events as { id: string; value: unknown }[];
    await write(events.map(({ id, value }) => [id, value]));
    return encodeClientMessage({
      revisions: events.map(({ id }) => ({ id, revision: profile.revision })),
    });
  };
  const server = net.createServer((socket) => {
    const connection: Connection = new WorkerConnection(
      socketEndpoint(socket),
      {
        protocol: { ...GATEWAY_CLIENT_PROTOCOL, version: state.version },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: () =>
            Promise.resolve(
              encodeClientMessage({ clientId: "c-stub", userId: USER }),
            ),
          [CLIENT_METHODS.listAccounts]: async () => {
            await options.accountsHeld;
            return encodeClientMessage({ accounts: [] });
          },
          [CLIENT_METHODS.reconcileWorker]: () =>
            Promise.resolve(encodeClientMessage({ revoked: [] })),
          [CLIENT_METHODS.grant]: () => {
            state.grants += 1;
            return Promise.resolve(
              encodeLeaseGranted({
                leaseId: `lease-${state.grants}`,
                token: "fake-token",
              }),
            );
          },
          [CLIENT_METHODS.revoke]: () => {
            state.revokes += 1;
            return Promise.resolve(encodeLeaseRevoked(true));
          },
          ...Object.fromEntries(
            [
              CLIENT_METHODS.settingsSubscribe,
              CLIENT_METHODS.settingsItems,
              CLIENT_METHODS.settingsWrite,
            ].map((method) => [
              method,
              async (payload: Payload, signal: AbortSignal) => {
                const call: SettingsCall = {
                  method,
                  json: payload.json as Record<string, unknown>,
                  connection,
                  signal,
                };
                state.settingsCalls.push(call);
                const serving = (state.serving.get(connection) ?? 0) + 1;
                state.serving.set(connection, serving);
                state.maxServing = Math.max(state.maxServing, serving);
                try {
                  return await (state.hook?.(call) ??
                    (method === CLIENT_METHODS.settingsWrite
                      ? answerWrite(call)
                      : answer(call)));
                } finally {
                  state.serving.set(
                    connection,
                    state.serving.get(connection)! - 1,
                  );
                }
              },
            ]),
          ),
        },
      },
    );
    state.connections.push(connection);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  open.push({
    close: async () => {
      for (const connection of state.connections) connection.end("closed");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  });
  /** One write batch: a revision, its events, and one frame per connection. */
  const write = async (changes: [string, unknown][]): Promise<void> => {
    profile.revision += 1;
    const touched: Event[] = changes.map(([id, value]) => {
      if (value === undefined) {
        profile.entries.delete(id);
        return { kind: "delete", id, revision: profile.revision };
      }
      profile.entries.set(id, { revision: profile.revision, value });
      return { kind: "upsert", id, revision: profile.revision, value };
    });
    profile.seq += 1;
    await push({
      namespace: profile.namespace,
      seq: profile.seq,
      events: touched,
    });
  };
  const push = async (frame: object): Promise<void> => {
    for (const connection of state.connections)
      if (!connection.isEnded)
        assert.deepEqual(
          (
            await connection.request(
              CLIENT_METHODS.settingsEvents,
              encodeClientMessage(frame),
            )
          ).json,
          {},
        );
  };
  return { socketPath, state, profile, answer, write, push };
}

function linkTo(socketPath: string, lines: string[]) {
  const link = startGatewayClientLink({
    socketPath,
    relayPort: 1,
    log: (line) => lines.push(line),
  });
  open.push(link);
  return link;
}

const cacheJson = (): {
  namespace: string;
  userId: string;
  entries: { id: string; revision: number; value: unknown }[];
} => JSON.parse(readFileSync(CACHE, "utf8"));

const writeCache = (
  entries: { id: string; revision: number; value: unknown }[],
  namespace = NS_A,
): void => {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(
    CACHE,
    JSON.stringify({
      v: 1,
      namespace,
      userId: USER,
      receivedAt: "2026-12-15T00:00:00.000Z",
      entries,
    }),
  );
};

const noMarker = (lines: string[]): void =>
  assert.ok(!lines.join("\n").includes(MARKER), lines.join("\n"));

test("a cold box mirrors a 1.19 edge after publication, applies its pushes and caches each complete copy", async () => {
  const edge = await stubEdge();
  await edge.write([
    ["@profile", { initialized: true }],
    ["ui.theme", MARKER],
  ]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => existsSync(CACHE), "the cache");
  assert.deepEqual(
    edge.state.settingsCalls.map((call) => [call.method, call.json]),
    [[CLIENT_METHODS.settingsSubscribe, {}]],
  );
  assert.equal(statSync(CACHE).mode & 0o777, 0o600);
  const { receivedAt, ...cached } = cacheJson() as ReturnType<
    typeof cacheJson
  > & { receivedAt: string };
  assert.ok(!Number.isNaN(Date.parse(receivedAt)));
  assert.deepEqual(cached, {
    v: 1,
    namespace: NS_A,
    userId: USER,
    entries: [
      { id: "@profile", revision: 1, value: { initialized: true } },
      { id: "ui.theme", revision: 1, value: MARKER },
    ],
  });

  // A push answers `{}` and lands in the cache; a gap takes a digest.
  await edge.write([["ui.theme", undefined]]);
  await until(() => cacheJson().entries.length === 1, "the delete");
  edge.profile.seq += 1; // a frame the box never saw
  await edge.write([["ui.lang", "de"]]);
  await until(
    () => edge.state.settingsCalls.length === 3,
    "the gap's digest and items",
  );
  assert.deepEqual(
    edge.state.settingsCalls.map((call) => call.json),
    [{}, { digest: true }, { ids: ["ui.lang"] }],
  );
  await until(
    () => cacheJson().entries.some((entry) => entry.id === "ui.lang"),
    "the fetched item",
  );
  assert.ok(lines.includes("the gateway's settings profile: supported"));
  noMarker(lines);
});

test("an older edge gets no settings call and no cache file", async () => {
  const edge = await stubEdge();
  edge.state.version = "gateway-client/1.18";
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() =>
    lines.includes("the gateway's settings profile: unsupported"),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edge.state.settingsCalls.length, 0);
  assert.equal(existsSync(CACHE), false);
});

test("a warm initialized cache survives 1.19 -> 1.18 -> 1.19: no call to the older edge, bytes and mtime kept, then a digest resumes", async () => {
  const edge = await stubEdge();
  await edge.write([
    ["@profile", { initialized: true }],
    ["x", 1],
  ]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => existsSync(CACHE), "the cache");
  const bytes = readFileSync(CACHE);
  const mtime = statSync(CACHE).mtimeMs;

  // Disconnect from a supported edge: the cache stays.
  edge.state.version = "gateway-client/1.18";
  edge.state.connections[0]!.end("rolled back");
  await until(() => edge.state.connections.length === 2, "the redial");
  await until(
    () => lines.includes("the gateway's settings profile: unsupported"),
    "the capability",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edge.state.settingsCalls.length, 1);
  assert.deepEqual(readFileSync(CACHE), bytes);
  assert.equal(statSync(CACHE).mtimeMs, mtime);

  // Forward again: a digest from the untouched cache, nothing to fetch.
  edge.state.version = "gateway-client/1.19";
  edge.state.connections[1]!.end("rolled forward");
  await until(() => edge.state.settingsCalls.length === 2, "the digest");
  assert.deepEqual(edge.state.settingsCalls[1]!.json, { digest: true });
  assert.ok(
    lines.filter((line) => line === "the gateway's settings profile: supported")
      .length === 2,
  );
});

test("a box booting with a warm cache against a 1.18 edge makes no call and leaves the cache untouched", async () => {
  writeCache([
    { id: "@profile", revision: 1, value: { initialized: true } },
    { id: "x", revision: 1, value: MARKER },
  ]);
  const bytes = readFileSync(CACHE);
  const mtime = statSync(CACHE).mtimeMs;
  const edge = await stubEdge();
  edge.state.version = "gateway-client/1.18";
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.ok(
    !lines.some((line) => line.startsWith("the gateway's settings profile")),
    "unknown until published",
  );
  assert.equal(await link.ready, true);
  await until(() =>
    lines.includes("the gateway's settings profile: unsupported"),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edge.state.settingsCalls.length, 0);
  assert.deepEqual(readFileSync(CACHE), bytes);
  assert.equal(statSync(CACHE).mtimeMs, mtime);
  noMarker(lines);
});

test("a warm cache from another gateway is replaced by this one's snapshot", async () => {
  writeCache([{ id: "x", revision: 1, value: 1 }], NS_A);
  const edge = await stubEdge({ namespace: NS_B });
  await edge.write([["x", 2]]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => cacheJson().namespace === NS_B, "the replaced cache");
  assert.deepEqual(cacheJson().entries, [{ id: "x", revision: 1, value: 2 }]);
  assert.deepEqual(
    edge.state.settingsCalls.map((call) => call.json),
    [{ digest: true }, {}],
  );
  assert.ok(
    lines.includes(
      "the cached gateway settings are another store's; taking a snapshot",
    ),
  );
});

test.each([
  ["an omitted item (deleted between digest and items)", "omit"],
  ["a refused items read", "refuse"],
])(
  "a digest catch-up with %s keeps the cache until the fallback snapshot rewrites it",
  async (_name, how) => {
    writeCache([{ id: "x", revision: 1, value: 1 }]);
    const before = readFileSync(CACHE, "utf8");
    let releaseSnapshot!: () => void;
    const snapshotHeld = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const edge = await stubEdge({
      hook: (call) => {
        if (call.method === CLIENT_METHODS.settingsItems) {
          if (how === "refuse")
            return Promise.reject(
              new WorkerMethodError(
                "settings_unavailable",
                "The gateway cannot read its settings profiles.",
              ),
            );
          // `y` goes before the items read answers.
          edge.profile.entries.delete("y");
          return undefined;
        }
        if (call.json.digest === true) return undefined;
        return snapshotHeld.then(() => edge.answer(call));
      },
    });
    await edge.write([["x", 0]]);
    await edge.write([
      ["x", 2],
      ["y", MARKER],
    ]);
    const lines: string[] = [];
    const link = linkTo(edge.socketPath, lines);
    assert.equal(await link.ready, true);
    await until(() => edge.state.settingsCalls.length === 3, "the fallback");
    assert.deepEqual(
      edge.state.settingsCalls.map((call) => call.json),
      [{ digest: true }, { ids: ["x", "y"] }, {}],
    );
    assert.equal(readFileSync(CACHE, "utf8"), before);
    releaseSnapshot();
    await until(() => readFileSync(CACHE, "utf8") !== before, "the rewrite");
    assert.deepEqual(
      cacheJson().entries,
      how === "omit"
        ? [{ id: "x", revision: 2, value: 2 }]
        : [
            { id: "x", revision: 2, value: 2 },
            { id: "y", revision: 2, value: MARKER },
          ],
    );
    assert.equal(statSync(CACHE).mode & 0o777, 0o600);
    noMarker(lines);
  },
);

test.each([
  ["corrupt", () => writeFileSync(CACHE, `{"v": 1, "entries": [${MARKER}`)],
  ["unreadable (a directory in its place)", () => mkdirSync(CACHE)],
])("a %s cache starts cold without failing link start", async (name, plant) => {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  plant();
  const edge = await stubEdge();
  await edge.write([["x", 1]]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => edge.state.settingsCalls.length === 1, "the snapshot");
  assert.deepEqual(edge.state.settingsCalls[0]!.json, {});
  if (name === "corrupt") {
    assert.ok(
      lines.includes("the gateway settings cache is malformed; starting cold"),
    );
    await until(() => !readFileSync(CACHE, "utf8").includes(MARKER));
    await until(() => cacheJson().entries.length === 1, "the rewrite");
  } else {
    assert.ok(
      lines.includes(
        "the gateway settings cache is unreadable (EISDIR); starting cold",
      ),
    );
    await until(
      () =>
        lines.some((line) =>
          line.startsWith("could not write the gateway settings cache"),
        ),
      "the write failure",
    );
  }
  noMarker(lines);
});

test("a push before the subscribe answer and one right after it apply above the answer's seq", async () => {
  const edge = await stubEdge({
    hook: (call) => {
      if (call.json.digest === true || edge.state.settingsCalls.length > 1)
        return undefined;
      // Pushed before the answer (seq 2, covered by it), then answered at
      // seq 2, then a delete pushed at once (seq 3).
      return (async () => {
        await edge.write([["y", 2]]);
        const answer = edge.answer(call);
        void (async () => {
          edge.profile.revision += 1;
          edge.profile.entries.delete("x");
          edge.profile.seq += 1;
          await edge.push({
            namespace: NS_A,
            seq: edge.profile.seq,
            events: [
              { kind: "delete", id: "x", revision: edge.profile.revision },
            ],
          });
        })();
        return answer;
      })();
    },
  });
  await edge.write([["x", MARKER]]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(
    () =>
      existsSync(CACHE) &&
      cacheJson().entries.length === 1 &&
      cacheJson().entries[0]!.id === "y",
    "the delete applied",
  );
  // The pushes followed seq: no gap, no other read.
  await edge.write([["z", 3]]);
  await until(() => cacheJson().entries.length === 2, "the next push");
  assert.equal(edge.state.settingsCalls.length, 1);
  noMarker(lines);
});

test("a disconnect during subscribe drops that generation; the redial subscribes afresh", async () => {
  const edge = await stubEdge({
    hook: (call) =>
      edge.state.settingsCalls.length === 1
        ? new Promise(() => {
            call.connection.end("dropped mid-read");
          })
        : undefined,
  });
  await edge.write([["x", 1]]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => existsSync(CACHE), "the second generation's copy");
  assert.equal(edge.state.settingsCalls.length, 2);
  assert.notEqual(
    edge.state.settingsCalls[0]!.connection,
    edge.state.settingsCalls[1]!.connection,
  );
});

test("close() during connect makes no settings call and writes no file", async () => {
  let releaseAccounts!: () => void;
  const accountsHeld = new Promise<void>((resolve) => {
    releaseAccounts = resolve;
  });
  const edge = await stubEdge({ accountsHeld });
  const lines: string[] = [];
  const link = startGatewayClientLink({
    socketPath: edge.socketPath,
    relayPort: 1,
    log: (line) => lines.push(line),
  });
  await until(() => edge.state.connections.length === 1, "the dial");
  // The account list is held: the link has not published yet.
  await link.close();
  releaseAccounts();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edge.state.settingsCalls.length, 0);
  assert.equal(existsSync(CACHE), false);
});

test.each(["answered", "reconnected"])(
  "a hung settings edge that ignores cancel holds one raw request across ten backoff periods while leases and control work; then it is %s",
  async (how) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    open.push({ close: () => vi.useRealTimers() });
    const hung: ((payload: Payload) => void)[] = [];
    const edge = await stubEdge({
      hook: (call) =>
        edge.state.settingsCalls.length === 1
          ? new Promise<Payload>((resolve) => {
              hung.push(resolve);
              void call;
            })
          : undefined,
    });
    await edge.write([
      ["@profile", { initialized: true }],
      ["x", MARKER],
    ]);
    const lines: string[] = [];
    const link = linkTo(edge.socketPath, lines);
    assert.equal(await link.ready, true, "ready never waits for settings");
    await until(() => edge.state.settingsCalls.length === 1, "the subscribe");
    const first = edge.state.settingsCalls[0]!;

    await vi.advanceTimersByTimeAsync(14_999);
    assert.equal(first.signal.aborted, false);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => first.signal.aborted, "the cancel");
    assert.ok(lines.includes("settings.subscribe: timeout"));

    // Ten periods well past 5 min: one settings request, model work goes on.
    for (let period = 0; period < 10; period++) {
      const grants = edge.state.grants;
      const lease = await link.grantEngineLease({
        workerId: undefined,
        profileId: "acct",
      });
      assert.equal(edge.state.grants, grants + 1);
      const revokes = edge.state.revokes;
      await link.revokeLease(lease.leaseId, "session-ended");
      assert.equal(edge.state.revokes, revokes + 1);
      await vi.advanceTimersByTimeAsync(300_000);
      assert.equal(edge.state.settingsCalls.length, 1);
      assert.equal(edge.state.maxServing, 1);
    }
    assert.equal(existsSync(CACHE), false);

    if (how === "answered") {
      // Retirement frees the guard; the overdue retry starts at once. The
      // late answer itself is never decoded or applied.
      hung[0]!(
        encodeClientMessage({
          namespace: NS_A,
          seq: 99,
          events: [{ kind: "upsert", id: "late", revision: 99, value: 1 }],
        }),
      );
      await until(() => edge.state.settingsCalls.length === 2, "the retry");
      assert.equal(edge.state.settingsCalls[1]!.connection, first.connection);
    } else {
      first.connection.end("the edge restarted");
      await until(
        () => lines.some((line) => line.startsWith("connection ended")),
        "the box to see the end",
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await until(() => edge.state.settingsCalls.length === 2, "the redial");
      assert.notEqual(
        edge.state.settingsCalls[1]!.connection,
        first.connection,
      );
    }
    assert.deepEqual(edge.state.settingsCalls[1]!.json, {});
    await until(() => existsSync(CACHE), "the copy");
    // The late first answer was never applied: the copy is the retry's.
    assert.deepEqual(cacheJson().entries, [
      { id: "@profile", revision: 1, value: { initialized: true } },
      { id: "x", revision: 1, value: MARKER },
    ]);
    noMarker(lines);
  },
);

// ---------------------------------------------------------------------------
// Task-1652 PR2: the box's plain `settings.write` (AC8, AC9).

const { SHARED_SETTING_OFFLINE_TEXT, SHARED_SETTING_REFUSED_TEXT } =
  await import("./gatewaySettingsResolution.ts");
const { saveSettings, settingsPatchForWrites } =
  await import("./settingsService.ts");

/** A linked box whose mirror holds an initialized profile, caught up. */
async function activeBox(hook?: SettingsHook) {
  const pa = await import("./permanentAssistant.ts");
  const rotate = vi
    .spyOn(pa, "rotatePermanentAssistantSession")
    .mockResolvedValue();
  open.push({ close: () => rotate.mockRestore() });
  const edge = await stubEdge(hook ? { hook } : {});
  await edge.write([
    ["@profile", { initialized: true }],
    ["permanentAssistant.name", "Gateway name"],
  ]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => existsSync(CACHE), "the caught-up copy");
  return { edge, lines };
}

const nameWrite = (name: string) =>
  saveSettings(
    settingsPatchForWrites([{ path: "permanentAssistant.name", value: name }]),
  );

const writeCalls = (edge: Awaited<ReturnType<typeof stubEdge>>) =>
  edge.state.settingsCalls.filter(
    (call) => call.method === CLIENT_METHODS.settingsWrite,
  );

test("a shared save sends one plain settings.write and returns the echoed value", async () => {
  const { edge, lines } = await activeBox();
  const saved = await nameWrite(MARKER);
  assert.equal(saved.permanentAssistant.name, MARKER);
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [
      {
        events: [
          { kind: "upsert", id: "permanentAssistant.name", value: MARKER },
        ],
      },
    ],
  );
  noMarker(lines);
});

test.each([
  ["settings_unavailable", SHARED_SETTING_REFUSED_TEXT],
  ["not_initialized", SHARED_SETTING_REFUSED_TEXT],
  ["STATE_WRITE_FAILED", SHARED_SETTING_REFUSED_TEXT],
  // The worker transport's serving-cap refusal is lowercase on the wire
  // (`workerProtocol/connection.ts`); any spelling of it is transport, S8.
  ["busy", SHARED_SETTING_OFFLINE_TEXT],
  ["BUSY", SHARED_SETTING_OFFLINE_TEXT],
  ["Busy", SHARED_SETTING_OFFLINE_TEXT],
])(
  "an edge answering %s shows only the fixed text and logs only the code",
  async (code, text) => {
    const { edge, lines } = await activeBox((call) =>
      call.method === CLIENT_METHODS.settingsWrite
        ? Promise.reject(new WorkerMethodError(code, MARKER))
        : undefined,
    );
    await assert.rejects(nameWrite(MARKER), (err: Error) => {
      assert.equal(err.message, text);
      return true;
    });
    assert.equal(writeCalls(edge).length, 1);
    assert.ok(
      lines.some((line) => line.includes(code)),
      lines.join("\n"),
    );
    noMarker(lines);
  },
);

test("an undecodable answer is G1", async () => {
  const { lines } = await activeBox((call) =>
    call.method === CLIENT_METHODS.settingsWrite
      ? Promise.resolve(encodeClientMessage({ revisions: "nope" }))
      : undefined,
  );
  await assert.rejects(
    nameWrite(MARKER),
    (err: Error) => err.message === SHARED_SETTING_REFUSED_TEXT,
  );
  assert.ok(lines.includes("settings.write: undecodable answer"));
  noMarker(lines);
});

test("a never-answering write is S8 after the bound and blocks the next until it retires; a late echo is not awaited past 5 s", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const hung: ((payload: Payload) => void)[] = [];
  let answers: "hang" | "no-echo" | "normal" = "hang";
  const { edge, lines } = await activeBox((call) => {
    if (call.method !== CLIENT_METHODS.settingsWrite) return undefined;
    if (answers === "hang")
      return new Promise<Payload>((resolve) => hung.push(resolve));
    if (answers === "no-echo")
      // Accepted at a revision the box will not see within the wait.
      return Promise.resolve(
        encodeClientMessage({
          revisions: [{ id: "permanentAssistant.name", revision: 999 }],
        }),
      );
    return undefined;
  });

  const first = nameWrite("First").then(
    () => undefined,
    (err: Error) => err.message,
  );
  await until(() => writeCalls(edge).length === 1, "the first write");
  await vi.advanceTimersByTimeAsync(15_000);
  assert.equal(await first, SHARED_SETTING_OFFLINE_TEXT);

  await assert.rejects(
    nameWrite("Second"),
    (err: Error) => err.message === SHARED_SETTING_OFFLINE_TEXT,
  );
  assert.equal(writeCalls(edge).length, 1, "no request while unretired");
  assert.ok(lines.includes("settings.write: an earlier write is unretired"));

  // The raw request settles: the next write goes out.
  answers = "no-echo";
  hung[0]!(encodeClientMessage({ revisions: [] }));
  // Socket I/O carries the late answer back; a refused third write below
  // would leave the edge at one request and time out the wait.
  for (let turn = 0; turn < 50; turn++)
    await new Promise((resolve) => setImmediate(resolve));
  const third = nameWrite("Third");
  await until(() => writeCalls(edge).length === 2, "the third write");
  await vi.advanceTimersByTimeAsync(5_000);
  // Accepted; the echo never came, so the copy still has the old name.
  assert.equal((await third).permanentAssistant.name, "Gateway name");
  noMarker(lines);
});
