/**
 * Client mode's settings mirror over the wire (Task-1652 PR1, AC11-AC21): a
 * stub edge over a Unix socket serves `settings.subscribe` and
 * `settings.items` from an in-memory profile, or (`modes`) from the edge's
 * real `settingsProfiles` store, or defers, refuses or never answers them,
 * pushes `settings.events`, and can announce an older version on its next
 * accept. The cache lives in the suite's temporary `DATA_DIR`.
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
import { makeShortSocketDir } from "./test/shortSocketDir.ts";
import type { Payload } from "./workerProtocol/codec.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-client-settings-home-"));
process.env.HOME = home;

const { DATA_DIR } = await import("./config.ts");
const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { WorkerConnection, WorkerMethodError } =
  await import("./workerProtocol/connection.ts");
const { socketEndpoint } =
  await import("./workerProtocol/unixSocketTransport.ts");
const {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
  decodeSettingsWrite,
  encodeClientMessage,
} = await import("./gateway/clientMethods.ts");
const { openSettingsProfiles } = await import("./gateway/settingsProfiles.ts");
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
    /** The user `client.hello` names. */
    userId?: string;
    /**
     * Whether the edge's real `settingsProfiles` store, in a temporary state
     * directory, answers every settings call as the listener does: the real
     * write decoder, compare-and-set `initialize`, `replace`, canonical
     * no-ops, bounds and persistence, then one push of the touched events to
     * the user's connections before the answer. Otherwise the in-memory
     * profile answers, and every mode write is refused as
     * `already_initialized`, as when another box won the race.
     */
    modes?: boolean;
  } = {},
) {
  const dir = makeShortSocketDir();
  const socketPath = join(dir, "edge.sock");
  const storeLines: string[] = [];
  let storeDirs = 0;
  /** A fresh store: a new namespace, as after the edge lost its state. */
  const openStore = () => {
    const stateDir = join(dir, `state-${storeDirs++}`);
    mkdirSync(stateDir, { mode: 0o700 });
    return openSettingsProfiles(stateDir, (line) => storeLines.push(line));
  };
  /** The user each connection's `client.hello` named. */
  const userOf = new Map<Connection, string>();
  const real = {
    store: options.modes ? openStore() : undefined,
    /** The listener's per-user push sequence, reset with the store. */
    seq: new Map<string, number>(),
    /** While set, store pushes wait for `releaseEchoes()`. */
    holding: false,
    held: [] as { userId: string; frame: object }[],
  };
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
  const refusedBy = (code: string): never => {
    throw new WorkerMethodError(code, "refused");
  };
  /** The store's answer for the calling connection's user. */
  const storeAnswer = (call: SettingsCall): Payload => {
    const store = real.store!;
    const userId = userOf.get(call.connection)!;
    if (call.method === CLIENT_METHODS.settingsItems) {
      const items = store.items(userId, call.json.ids as string[]);
      if (!items.ok) return refusedBy(items.code);
      return encodeClientMessage({
        namespace: items.namespace,
        events: items.events,
      });
    }
    const seq = real.seq.get(userId) ?? 0;
    if (call.json.digest === true) {
      const digest = store.digest(userId);
      if (!digest.ok) return refusedBy(digest.code);
      return encodeClientMessage({
        namespace: digest.namespace,
        seq,
        entries: digest.entries,
      });
    }
    const snapshot = store.snapshot(userId);
    if (!snapshot.ok) return refusedBy(snapshot.code);
    return encodeClientMessage({
      namespace: snapshot.namespace,
      seq,
      events: snapshot.events,
    });
  };
  const answer = (call: SettingsCall): Payload => {
    if (real.store) return storeAnswer(call);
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
  /**
   * The listener's write: the real decoder, then `apply`, one push of the
   * touched events to the user's connections, then their revisions.
   */
  const storeWrite = async (
    userId: string,
    events: Parameters<NonNullable<typeof real.store>["apply"]>[1],
    mode?: "initialize" | "replace",
  ): Promise<{ id: string; revision: number }[]> => {
    const applied = real.store!.apply(userId, events, mode);
    if (!applied.ok) return refusedBy(applied.code);
    const { namespace, touched } = applied;
    if (touched.length > 0) {
      const seq = (real.seq.get(userId) ?? 0) + 1;
      real.seq.set(userId, seq);
      const frame = { namespace, seq, events: touched };
      if (real.holding) real.held.push({ userId, frame });
      else await pushTo(userId, frame);
    }
    return touched.map(({ id, revision }) => ({ id, revision }));
  };
  /**
   * A write: applied and pushed as one batch, then its revisions. Without
   * the store every mode write is refused.
   */
  const answerWrite = async (call: SettingsCall): Promise<Payload> => {
    if (real.store) {
      const { events, mode } = decodeSettingsWrite({
        json: call.json,
        streams: [],
      } as unknown as Payload);
      return encodeClientMessage({
        revisions: await storeWrite(userOf.get(call.connection)!, events, mode),
      });
    }
    const events = call.json.events as { id: string; value: unknown }[];
    if (call.json.mode !== undefined)
      throw new WorkerMethodError("already_initialized", "refused");
    const changes: [string, unknown][] = events.map(({ id, value }) => [
      id,
      value,
    ]);
    if (changes.length > 0) await write(changes);
    return encodeClientMessage({
      revisions: changes.map(([id]) => ({ id, revision: profile.revision })),
    });
  };
  const server = net.createServer((socket) => {
    const connection: Connection = new WorkerConnection(
      socketEndpoint(socket),
      {
        protocol: { ...GATEWAY_CLIENT_PROTOCOL, version: state.version },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: () => {
            const userId = options.userId ?? USER;
            userOf.set(connection, userId);
            return Promise.resolve(
              encodeClientMessage({ clientId: "c-stub", userId }),
            );
          },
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
  let closed: Promise<void> | undefined;
  /** Ends every connection and stops listening, so no redial succeeds. */
  const close = (): Promise<void> =>
    (closed ??= (async () => {
      for (const connection of state.connections) connection.end("closed");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    })());
  open.push({ close });
  /**
   * One write batch: a revision, its events, and one frame per connection.
   * With the store, `@profile` among `changes` initializes the user's
   * profile with the rest; otherwise they are one plain write.
   */
  const write = async (
    changes: [string, unknown][],
    userId = options.userId ?? USER,
  ): Promise<void> => {
    if (real.store) {
      const initialize = changes.some(([id]) => id === "@profile");
      await storeWrite(
        userId,
        changes
          .filter(([id]) => id !== "@profile")
          .map(([id, value]) =>
            value === undefined
              ? { kind: "delete" as const, id }
              : { kind: "upsert" as const, id, value },
          ),
        initialize ? "initialize" : undefined,
      );
      return;
    }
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
  const pushTo = async (
    userId: string | undefined,
    frame: object,
  ): Promise<void> => {
    for (const connection of state.connections)
      if (
        !connection.isEnded &&
        (userId === undefined || userOf.get(connection) === userId)
      )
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
  const push = (frame: object): Promise<void> => pushTo(undefined, frame);
  /** The store's live entries for `userId`, by id. */
  const stored = (
    userId = options.userId ?? USER,
  ): Map<string, { revision: number; value: unknown }> => {
    const snapshot = real.store!.snapshot(userId);
    assert.ok(snapshot.ok);
    return new Map(
      snapshot.events.map((event) => [
        event.id,
        {
          revision: event.revision,
          value: event.kind === "upsert" ? event.value : undefined,
        },
      ]),
    );
  };
  /** The store's namespace. */
  const namespace = (): string => {
    const snapshot = real.store!.snapshot(USER);
    assert.ok(snapshot.ok);
    return snapshot.namespace;
  };
  /**
   * Swaps in a fresh store (another namespace, as after the edge lost its
   * state) and commits `changes` there for `userId`, pushed at once even
   * while echoes are held; the listener's sequence starts over.
   */
  const replaceStore = async (
    changes: [string, unknown][] = [],
    userId = options.userId ?? USER,
  ): Promise<void> => {
    real.store = openStore();
    real.seq.clear();
    const holding = real.holding;
    real.holding = false;
    try {
      if (changes.length > 0) await write(changes, userId);
    } finally {
      real.holding = holding;
    }
  };
  /** Pushes every held store frame, in order. */
  const releaseEchoes = async (): Promise<void> => {
    real.holding = false;
    for (const { userId, frame } of real.held.splice(0))
      await pushTo(userId, frame);
  };
  return {
    socketPath,
    state,
    profile,
    real,
    storeLines,
    answer,
    answerWrite,
    write,
    push,
    stored,
    namespace,
    replaceStore,
    releaseEchoes,
    close,
  };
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
  userId = USER,
): void => {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(
    CACHE,
    JSON.stringify({
      v: 1,
      namespace,
      userId,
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
  // One read; the uninitialized profile's initialize lost (PR3 AC6).
  assert.deepEqual(
    edge.state.settingsCalls.map((call) => call.method),
    [CLIENT_METHODS.settingsSubscribe, CLIENT_METHODS.settingsWrite],
  );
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

test("F005 live: two overlapping path writes to one section each send only their own leaf, and both survive the echoes", async () => {
  const { edge, lines } = await activeBox();
  // Both patches are built before either task runs, as two concurrent
  // settings_update calls do.
  const first = saveSettings(
    settingsPatchForWrites([{ path: "permanentAssistant.name", value: "One" }]),
  );
  const second = saveSettings(
    settingsPatchForWrites([
      { path: "permanentAssistant.additionalInstructions", value: "Two" },
    ]),
  );
  await Promise.all([first, second]);
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [
      {
        events: [
          { kind: "upsert", id: "permanentAssistant.name", value: "One" },
        ],
      },
      {
        events: [
          {
            kind: "upsert",
            id: "permanentAssistant.additionalInstructions",
            value: "Two",
          },
        ],
      },
    ],
  );
  const { permanentAssistant } = getSettings();
  assert.equal(permanentAssistant.name, "One");
  assert.equal(permanentAssistant.additionalInstructions, "Two");
  noMarker(lines);
});

test.each([
  ["settings_unavailable", SHARED_SETTING_REFUSED_TEXT],
  ["not_initialized", SHARED_SETTING_REFUSED_TEXT],
  ["STATE_WRITE_FAILED", SHARED_SETTING_REFUSED_TEXT],
  ["settings_too_large", SHARED_SETTING_REFUSED_TEXT],
  ["invalid_params", SHARED_SETTING_REFUSED_TEXT],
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

test("a failed pre-check is G1 with no request and no value in the log", async () => {
  const { edge, lines } = await activeBox();
  // Larger than one gateway settings value may be.
  const huge = MARKER + "x".repeat(70 * 1024);
  await assert.rejects(
    saveSettings({
      permanentAssistant: {
        ...getSettings().permanentAssistant,
        additionalInstructions: huge,
      },
    }),
    (err: Error) => err.message === SHARED_SETTING_REFUSED_TEXT,
  );
  assert.equal(writeCalls(edge).length, 0);
  assert.ok(lines.includes("settings.write: refused before sending"));
  noMarker(lines);
});

// ---------------------------------------------------------------------------
// Task-1652 PR2 on the live link and mirror: offline refusal (AC7), effects
// (AC10), activation switches (AC11), the user switch (AC18) and cache
// invalidation (AC4). The mirror applies a push before it notifies, so these
// show what a fake port cannot: reads already resolve a push before its
// queued reconcile starts.

const sync = await import("./gatewaySettingsSync.ts");
const resolution = await import("./gatewaySettingsResolution.ts");
const { getSettings } = await import("./settings.ts");
const { announceSettingsWritten, onSettingsChanged } =
  await import("./settingsService.ts");
const { subscribeIntegrationToolChanges } =
  await import("./integrationToolChanges.ts");
const { APP_SETTINGS_PATH } = await import("./appSettingsFile.ts");
const { userDisplayName } = await import("./userProfile.ts");
const { knowledgeBaseEnabled } = await import("./knowledgeBaseSettings.ts");
const settingsUpdate = (await import("./tools/settings/settingsTools.ts"))
  .settingsTools[1]!;
const permanentAssistant = await import("./permanentAssistant.ts");
const packageProxy = await import("./packageProxy/packageProxy.ts");

type Edge = Awaited<ReturnType<typeof stubEdge>>;
const OVERRIDES = join(DATA_DIR, "settings", "box-overrides.json");
const GOOGLE = join(DATA_DIR, "settings", "google.json");
const INITIALIZED = { initialized: true };
const UNSUPPORTED = "the gateway's settings profile: unsupported";

/** Local files for one test, removed after its links closed. */
function liveFiles(
  files: {
    app?: object;
    overrides?: Record<string, unknown>;
    google?: object;
  } = {},
): void {
  open.push({
    close: () => {
      for (const path of [APP_SETTINGS_PATH, OVERRIDES, GOOGLE])
        rmSync(path, { force: true });
    },
  });
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  if (files.app) writeFileSync(APP_SETTINGS_PATH, JSON.stringify(files.app));
  if (files.overrides)
    writeFileSync(
      OVERRIDES,
      JSON.stringify({ v: 1, overrides: files.overrides }),
    );
  if (files.google) writeFileSync(GOOGLE, JSON.stringify(files.google));
}

/** PA restarts, announcements and session-tool notices, from now on. */
function observe() {
  const rotations = vi
    .spyOn(permanentAssistant, "rotatePermanentAssistantSession")
    .mockResolvedValue();
  const heard: string[][] = [];
  const stopHeard = onSettingsChanged((change) =>
    heard.push([...change.sections]),
  );
  let tools = 0;
  const stopTools = subscribeIntegrationToolChanges(() => tools++);
  open.push({
    close: () => {
      rotations.mockRestore();
      stopHeard();
      stopTools();
    },
  });
  return {
    rotations,
    heard,
    tools: () => tools,
    announced: (section: string) =>
      heard.filter((sections) => sections.includes(section)).length,
    /**
     * What effects announced: every entry with sections. A state-only
     * announcement (PR3 AC3) names none and runs no effect.
     */
    effects: () => heard.filter((sections) => sections.length > 0),
    reset() {
      rotations.mockClear();
      heard.length = 0;
      tools = 0;
    },
  };
}

/** A linked box caught up with an edge holding `entries`. */
async function liveBox(
  entries: [string, unknown][],
  options: Parameters<typeof stubEdge>[0] = {},
) {
  const edge = await stubEdge(options);
  if (entries.length > 0) await edge.write(entries);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => existsSync(CACHE), "the caught-up copy");
  return { edge, lines, link };
}

/** Waits for every queued task (an active no-op announce). */
const drain = (): Promise<void> => announceSettingsWritten([]);

/** Lets socket I/O and queued work run for a while. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn++)
    await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Holds the queue on a deferred effect of an active announcement (the
 * package proxy reconcile of `github`). Answers the release.
 */
function holdQueue(): Promise<() => Promise<void>> {
  let open_!: () => void;
  const gate = new Promise<void>((resolve) => (open_ = resolve));
  const effect = vi
    .spyOn(packageProxy, "reconcilePackageProxy")
    .mockImplementation(() => gate.then(() => ({}) as never));
  open.push({ close: () => effect.mockRestore() });
  // Enqueued synchronously: a caller inside a notification holds the queue
  // ahead of the reconcile that notification asks for.
  const held = announceSettingsWritten(["github"]);
  return until(() => effect.mock.calls.length === 1, "the held effect").then(
    () => async () => {
      open_();
      await held;
    },
  );
}

/**
 * The edge accepts writes without pushing them; `echo()` pushes them later,
 * at the revisions it answered.
 */
function withholdEchoes(edge: Edge) {
  const pending: [string, unknown][][] = [];
  edge.state.hook = (call) => {
    if (call.method !== CLIENT_METHODS.settingsWrite) return undefined;
    const events = call.json.events as { id: string; value: unknown }[];
    pending.push(events.map(({ id, value }) => [id, value]));
    const revision = edge.profile.revision + pending.length;
    return Promise.resolve(
      encodeClientMessage({
        revisions: events.map(({ id }) => ({ id, revision })),
      }),
    );
  };
  return {
    async echo() {
      edge.state.hook = undefined;
      for (const batch of pending.splice(0)) await edge.write(batch);
    },
  };
}

/** Advances faked time until `promise` settles (the 5 s echo wait). */
async function settleWithTime<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  for (let step = 0; step < 20 && !done; step++) {
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return promise;
}

const model = () => getSettings().permanentAssistant.modelId;
const modelWrite = (modelId: string) =>
  saveSettings(
    settingsPatchForWrites([
      { path: "permanentAssistant.modelId", value: modelId },
    ]),
  );
const isOffline = (err: Error) => err.message === SHARED_SETTING_OFFLINE_TEXT;
/** An override and a box leaf, in one save. */
const localWrite = () =>
  saveSettings(
    settingsPatchForWrites([
      { path: "appearance.turnStatsRow", value: false },
      { path: "browserTools.headed", value: true },
    ]),
  );
const assertLocalWrite = (): void => {
  assert.deepEqual(JSON.parse(readFileSync(OVERRIDES, "utf8")), {
    v: 1,
    overrides: { "appearance.turnStatsRow": false },
  });
  assert.equal(
    JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).browserTools.headed,
    true,
  );
};
const appSections = () => {
  const { permanentAssistant, appearance, memory } = getSettings();
  return { permanentAssistant, appearance, memory };
};

// AC7: offline refusal on the live link.

test("AC7 live: in the boot window a shared write is S8 with no request, while an override and a box leaf write", async () => {
  liveFiles({ overrides: { "appearance.turnStatsRow": true } });
  writeCache([
    { id: "@profile", revision: 1, value: INITIALIZED },
    { id: "permanentAssistant.name", revision: 1, value: "Gateway name" },
  ]);
  observe();
  let publish!: () => void;
  const edge = await stubEdge({
    accountsHeld: new Promise<void>((resolve) => (publish = resolve)),
  });
  const lines: string[] = [];
  linkTo(edge.socketPath, lines);
  assert.equal(resolution.settingsResolutionActive(), true);
  assert.equal(getSettings().permanentAssistant.name, "Gateway name");
  await assert.rejects(nameWrite(MARKER), isOffline);
  await localWrite();
  assertLocalWrite();
  assert.equal(edge.state.settingsCalls.length, 0);
  publish();
  noMarker(lines);
});

test("AC7 live: disconnected, a shared write is S8 with no request, while an override and a box leaf write", async () => {
  liveFiles({ overrides: { "appearance.turnStatsRow": true } });
  const { edge, lines } = await activeBox();
  await edge.close();
  await until(
    () => lines.some((line) => line.startsWith("connection ended")),
    "the box to see the end",
  );
  const calls = edge.state.settingsCalls.length;
  assert.equal(resolution.settingsResolutionActive(), true);
  await assert.rejects(nameWrite(MARKER), isOffline);
  await localWrite();
  assertLocalWrite();
  assert.equal(edge.state.settingsCalls.length, calls);
  noMarker(lines);
});

test("AC7 live: during a catch-up a shared write is S8 with no request, while an override and a box leaf write", async () => {
  liveFiles({ overrides: { "appearance.turnStatsRow": true } });
  let heldDigest = false;
  const { edge, lines } = await activeBox((call) =>
    call.method === CLIENT_METHODS.settingsSubscribe &&
    call.json.digest === true
      ? new Promise<Payload>(() => (heldDigest = true))
      : undefined,
  );
  edge.state.connections[0]!.end("dropped");
  await until(() => heldDigest, "the redial's held digest");
  assert.equal(resolution.settingsResolutionActive(), true);
  await assert.rejects(nameWrite(MARKER), isOffline);
  await localWrite();
  assertLocalWrite();
  assert.equal(writeCalls(edge).length, 0);
  noMarker(lines);
});

test("AC7 live: the state is checked again at the moment of sending", async () => {
  liveFiles();
  const { edge, lines } = await activeBox();
  const send = resolution.writeGatewaySettings;
  const planned = vi
    .spyOn(resolution, "writeGatewaySettings")
    .mockImplementation(async (upserts) => {
      // Planned while current; the edge goes away before the send.
      await edge.close();
      await until(
        () => lines.some((line) => line.startsWith("connection ended")),
        "the box to see the end",
      );
      return send(upserts);
    });
  open.push({ close: () => planned.mockRestore() });
  await assert.rejects(nameWrite(MARKER), isOffline);
  assert.equal(planned.mock.calls.length, 1);
  assert.equal(writeCalls(edge).length, 0);
  noMarker(lines);
});

// AC10: effects, on the live mirror.

test("AC10 (i) live: an own google.enabled write echoed during the save notifies session tools and announces google once", async () => {
  liveFiles({ google: { enabled: false } });
  const googleBytes = readFileSync(GOOGLE);
  const seen = observe();
  const { edge, lines } = await liveBox([
    ["@profile", INITIALIZED],
    ["google.enabled", false],
  ]);
  await drain();
  seen.reset();
  const saved = await saveSettings(
    settingsPatchForWrites([{ path: "google.enabled", value: true }]),
  );
  assert.equal(saved.google.enabled, true, "the echo landed in the save");
  await drain();
  assert.equal(seen.tools(), 1);
  assert.equal(seen.announced("google"), 1);
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [{ events: [{ kind: "upsert", id: "google.enabled", value: true }] }],
  );
  assert.deepEqual(readFileSync(GOOGLE), googleBytes);
  noMarker(lines);
});

test("AC10 (ii) live: an own google.enabled write echoed after the 5 s bound runs its effects once, from the later push", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles({ google: { enabled: false } });
  const googleBytes = readFileSync(GOOGLE);
  const seen = observe();
  const { edge } = await liveBox([
    ["@profile", INITIALIZED],
    ["google.enabled", false],
  ]);
  await drain();
  seen.reset();
  const late = withholdEchoes(edge);
  const saved = await settleWithTime(
    saveSettings(
      settingsPatchForWrites([{ path: "google.enabled", value: true }]),
    ),
  );
  assert.equal(saved.google.enabled, false, "returned without the echo");
  await drain();
  assert.equal(seen.tools(), 0);
  assert.equal(seen.announced("google"), 0);
  await late.echo();
  assert.equal(getSettings().google.enabled, true);
  await drain();
  assert.equal(seen.tools(), 1);
  assert.equal(seen.announced("google"), 1);
  assert.equal(writeCalls(edge).length, 1);
  assert.deepEqual(readFileSync(GOOGLE), googleBytes);
});

test("AC10 (iii) live: an own slot write echoed during the save restarts the PA once", async () => {
  liveFiles();
  const seen = observe();
  await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-a"],
  ]);
  await drain();
  seen.reset();
  assert.equal(
    (await modelWrite("model-b")).permanentAssistant.modelId,
    "model-b",
  );
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.equal(seen.announced("permanentAssistant"), 1);
});

test("AC10 (v-b) live: a late own PA echo, already read before its reconcile starts, restarts the PA once in total", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles();
  const seen = observe();
  const { edge } = await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-a"],
  ]);
  await drain();
  seen.reset();
  const late = withholdEchoes(edge);
  const saved = await settleWithTime(modelWrite("model-b"));
  assert.equal(saved.permanentAssistant.modelId, "model-a");
  assert.equal(seen.rotations.mock.calls.length, 0);
  const release = await holdQueue();
  await late.echo();
  // The reconcile has not started, yet reads already resolve the echo.
  assert.equal(model(), "model-b");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.equal(seen.announced("permanentAssistant"), 0);
  await release();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.equal(seen.announced("permanentAssistant"), 1);
});

test("AC10 (iv) live: a second push while the first's restart is held runs once after it", async () => {
  liveFiles();
  const seen = observe();
  const { edge } = await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-a"],
  ]);
  await drain();
  seen.reset();
  let restarted!: () => void;
  seen.rotations.mockImplementationOnce(
    () => new Promise<void>((resolve) => (restarted = resolve)),
  );
  await edge.write([["permanentAssistant.modelId", "model-b"]]);
  await until(() => seen.rotations.mock.calls.length === 1, "the restart");
  await edge.write([["permanentAssistant.thinkingLevel", "high"]]);
  assert.equal(getSettings().permanentAssistant.thinkingLevel, "high");
  assert.equal(seen.rotations.mock.calls.length, 1);
  restarted();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 2, "one restart per change");
  assert.equal(seen.announced("permanentAssistant"), 2);
});

test("AC10 (v) live: a foreign PA push, already read before its reconcile starts, restarts the PA once", async () => {
  liveFiles();
  const seen = observe();
  const { edge } = await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-a"],
  ]);
  await drain();
  seen.reset();
  const release = await holdQueue();
  await edge.write([["permanentAssistant.modelId", "model-b"]]);
  assert.equal(model(), "model-b");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.equal(seen.announced("permanentAssistant"), 0);
  await release();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.equal(seen.announced("permanentAssistant"), 1);
});

test("AC10 (v-c) / AC11 (c) live: @profile arriving while connected activates, is read before its reconcile starts, and announces exactly what changed with one restart", async () => {
  liveFiles({
    app: {
      permanentAssistant: { modelId: "model-a" },
      memory: { loadingEnabled: false },
    },
  });
  const seen = observe();
  // Subscribed ahead of resolution's own listener, so the notification that
  // activates resolution holds the queue before it asks for the reconcile.
  let held: Promise<() => Promise<void>> | undefined;
  const install = sync.installGatewaySettings;
  const spy = vi
    .spyOn(sync, "installGatewaySettings")
    .mockImplementation((port) => {
      port.subscribe(() => {
        if (!held && resolution.settingsResolutionActive()) held = holdQueue();
      });
      return install(port);
    });
  open.push({ close: () => spy.mockRestore() });
  const { edge } = await liveBox([
    ["permanentAssistant.modelId", "model-b"],
    ["memory.loadingEnabled", false],
  ]);
  assert.equal(resolution.settingsResolutionActive(), false);
  assert.equal(model(), "model-a");
  seen.reset();
  await edge.write([["@profile", INITIALIZED]]);
  assert.ok(held, "held in the activating notification");
  const release = await held;
  assert.equal(model(), "model-b");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.equal(seen.announced("permanentAssistant"), 0);
  await release();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.deepEqual(
    seen.heard.filter((sections) => !sections.includes("github")),
    [["permanentAssistant"]],
  );
});

test("AC10 (v-d) live: a reconnect to 1.18 reads local A before its reconcile starts and restarts the PA once", async () => {
  liveFiles({ app: { permanentAssistant: { modelId: "model-a" } } });
  const seen = observe();
  const { edge, lines } = await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-b"],
  ]);
  await drain();
  assert.equal(model(), "model-b");
  seen.reset();
  const release = await holdQueue();
  edge.state.version = "gateway-client/1.18";
  edge.state.connections[0]!.end("rolled back");
  await until(() => lines.includes(UNSUPPORTED), "the downgrade");
  assert.equal(model(), "model-a", "local A before the reconcile starts");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.equal(seen.announced("permanentAssistant"), 0);
  await release();
  await until(() => seen.rotations.mock.calls.length === 1, "the restart");
  await settle();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.equal(seen.announced("permanentAssistant"), 1);
});

test("AC10 (vi) live: a disconnect and digest catch-up run no effect", async () => {
  liveFiles();
  const seen = observe();
  const { edge } = await liveBox([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-a"],
  ]);
  await drain();
  seen.reset();
  edge.state.connections[0]!.end("dropped");
  await until(() => edge.state.settingsCalls.length === 2, "the digest");
  await settle();
  await drain();
  assert.deepEqual(edge.state.settingsCalls[1]!.json, { digest: true });
  // Settings effects always announce sections, so none ran. (The
  // reconnect's own gateway tool list notifies session tools apart from
  // settings.) Clients heard the offline and live states (PR3 AC3).
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.effects(), []);
  assert.ok(seen.heard.length > 0, "the state changes were announced");
});

test("AC10 (vii) live: booting on a warm cache unlike app.json runs no effect", async () => {
  liveFiles({ app: { permanentAssistant: { modelId: "model-a" } } });
  const seen = observe();
  const edge = await stubEdge();
  await edge.write([
    ["@profile", INITIALIZED],
    ["permanentAssistant.modelId", "model-b"],
  ]);
  writeCache([
    { id: "@profile", revision: 1, value: INITIALIZED },
    { id: "permanentAssistant.modelId", revision: 1, value: "model-b" },
  ]);
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(model(), "model-b", "resolved from the cache at boot");
  assert.equal(await link.ready, true);
  await until(() => edge.state.settingsCalls.length === 1, "the digest");
  await settle();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.effects(), []);
});

// AC11: activation switches on PR1's warm-cache fixtures.

const GATEWAY_PROFILE: [string, unknown][] = [
  ["@profile", INITIALIZED],
  ["permanentAssistant.modelId", "gateway-model"],
  ["appearance.turnStatsRow", false],
  // Equal to app.json's: its section is not announced.
  ["memory.loadingEnabled", false],
];
const LOCAL_APP = {
  permanentAssistant: { modelId: "local-model" },
  memory: { loadingEnabled: false },
};

/** After a switch to local mode: today's reads and writes, no settings call. */
async function assertLocalMode(
  edge: Edge,
  local: ReturnType<typeof appSections>,
  cache: { bytes: Buffer; mtime: number },
): Promise<void> {
  const calls = edge.state.settingsCalls.length;
  assert.deepEqual(appSections(), local, "reads equal local mode's");
  assert.equal(resolution.settingsResolutionActive(), false);
  await saveSettings({
    appearance: { ...getSettings().appearance, turnStatsRow: false },
  });
  await settingsUpdate.execute(
    { changes: [{ path: "permanentAssistant.name", value: "Local name" }] },
    {} as never,
  );
  const disk = JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8"));
  assert.equal(disk.appearance.turnStatsRow, false);
  assert.equal(disk.permanentAssistant.name, "Local name");
  assert.equal(disk.permanentAssistant.modelId, "local-model");
  await settle();
  assert.equal(edge.state.settingsCalls.length, calls, "no settings call");
  assert.deepEqual(readFileSync(CACHE), cache.bytes);
  assert.equal(statSync(CACHE).mtimeMs, cache.mtime);
}

test("AC11 (a) live: a 1.19 -> 1.18 reconnect announces exactly the changed sections, restarts the PA once, then reads and writes app.json as local mode", async () => {
  liveFiles({ app: LOCAL_APP });
  const local = appSections();
  const seen = observe();
  const { edge, lines } = await liveBox(GATEWAY_PROFILE);
  await drain();
  assert.equal(model(), "gateway-model");
  assert.equal(getSettings().appearance.turnStatsRow, false);
  const cache = {
    bytes: readFileSync(CACHE),
    mtime: statSync(CACHE).mtimeMs,
  };
  seen.reset();
  edge.state.version = "gateway-client/1.18";
  edge.state.connections[0]!.end("rolled back");
  await until(() => lines.includes(UNSUPPORTED), "the downgrade");
  await until(() => seen.rotations.mock.calls.length === 1, "the restart");
  await settle();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.deepEqual(
    seen.effects().map((sections) => [...sections].sort()),
    [["appearance", "permanentAssistant"]],
  );
  await assertLocalMode(edge, local, cache);
});

test("AC11 (b) live: booting on a warm cache against 1.18 refuses shared writes before publication, then announces exactly the changed sections, restarts the PA once, and acts as local mode", async () => {
  liveFiles({ app: LOCAL_APP });
  const local = appSections();
  writeCache(
    GATEWAY_PROFILE.map(([id, value]) => ({ id, revision: 1, value })),
  );
  const cache = {
    bytes: readFileSync(CACHE),
    mtime: statSync(CACHE).mtimeMs,
  };
  const seen = observe();
  let publish!: () => void;
  const edge = await stubEdge({
    accountsHeld: new Promise<void>((resolve) => (publish = resolve)),
  });
  edge.state.version = "gateway-client/1.18";
  const lines: string[] = [];
  linkTo(edge.socketPath, lines);
  // The boot window: the cache resolves, nothing runs, shared writes wait.
  assert.equal(model(), "gateway-model");
  await assert.rejects(nameWrite(MARKER), isOffline);
  await settle();
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.heard, []);
  publish();
  await until(() => lines.includes(UNSUPPORTED), "the publication");
  await until(() => seen.rotations.mock.calls.length === 1, "the restart");
  await settle();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.deepEqual(
    seen.heard.map((sections) => [...sections].sort()),
    [["appearance", "permanentAssistant"]],
  );
  assert.equal(edge.state.settingsCalls.length, 0);
  await assertLocalMode(edge, local, cache);
  noMarker(lines);
});

// AC18: a published user switch.

for (const [name, initialized, expected] of [
  ["holds @profile", true, "New user name"],
  ["holds none", false, "Local name"],
] as const)
  test(`AC18 live: after a user switch the previous user's copy is ignored until the new user's snapshot commits, then it resolves iff that profile ${name}`, async () => {
    liveFiles({ app: { permanentAssistant: { name: "Local name" } } });
    writeCache(
      [
        { id: "@profile", revision: 1, value: INITIALIZED },
        { id: "permanentAssistant.name", revision: 1, value: "Old user name" },
      ],
      NS_A,
      "u-old",
    );
    observe();
    let answerSnapshot: (() => void) | undefined;
    const edge: Edge = await stubEdge({
      hook: (call) =>
        call.method === CLIENT_METHODS.settingsSubscribe
          ? new Promise<Payload>(
              (resolve) => (answerSnapshot = () => resolve(edge.answer(call))),
            )
          : undefined,
    });
    await edge.write([
      ...(initialized ? [["@profile", INITIALIZED] as [string, unknown]] : []),
      ["permanentAssistant.name", "New user name"],
    ]);
    const lines: string[] = [];
    const link = linkTo(edge.socketPath, lines);
    // Before any publication the cached user stands (the boot window).
    assert.equal(getSettings().permanentAssistant.name, "Old user name");
    assert.equal(await link.ready, true);
    await until(() => answerSnapshot !== undefined, "the snapshot request");
    assert.equal(resolution.settingsResolutionActive(), false);
    assert.equal(getSettings().permanentAssistant.name, "Local name");
    answerSnapshot!();
    await until(() => cacheJson().userId === USER, "the new user's copy");
    assert.equal(resolution.settingsResolutionActive(), initialized);
    assert.equal(getSettings().permanentAssistant.name, expected);
  });

// AC4: caches of resolved values.

test("AC4 live: the user profile and Knowledge Base caches follow install, a push and uninstall", async () => {
  liveFiles({
    app: {
      profile: { displayName: "Local person" },
      knowledgeBase: { enabled: true },
    },
  });
  observe();
  assert.equal(userDisplayName(), "Local person");
  assert.equal(knowledgeBaseEnabled(), true);
  const { edge, link } = await liveBox([
    ["@profile", INITIALIZED],
    ["profile.displayName", "Gateway person"],
  ]);
  assert.equal(userDisplayName(), "Gateway person");
  await edge.write([
    ["profile.displayName", "Pushed person"],
    ["knowledgeBase.enabled", false],
  ]);
  assert.equal(userDisplayName(), "Pushed person");
  assert.equal(knowledgeBaseEnabled(), false);
  await link.close();
  assert.equal(userDisplayName(), "Local person");
  assert.equal(knowledgeBaseEnabled(), true);
});

// PR3: automatic initialization (AC6), the write fence (AC7) and Replace
// (AC8) on the live link, against the stub edge's store semantics.

const modeCalls = (edge: Edge) =>
  writeCalls(edge).filter((call) => call.json.mode !== undefined);
const edgeValues = (edge: Edge, userId?: string) =>
  Object.fromEntries(
    [...(edge.real.store ? edge.stored(userId) : edge.profile.entries)].map(
      ([id, { value }]) => [id, value],
    ),
  );
const upsertEvent = (id: string, value: unknown) => ({
  kind: "upsert",
  id,
  value,
});

/** Every `[gateway-settings]` line the sync layer logs from now on. */
function syncLog(): string[] {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  open.push({ close: () => spy.mockRestore() });
  return lines;
}

/** Waits for every task queued so far, active or not (an empty clear). */
const queued = () => sync.clearSettingOverrides([]).catch(() => {});

/** The settings port each link installs from now on. */
function capturePorts() {
  const ports: Parameters<typeof sync.installGatewaySettings>[0][] = [];
  const original = sync.installGatewaySettings;
  const spy = vi
    .spyOn(sync, "installGatewaySettings")
    .mockImplementation((port) => {
      ports.push(port);
      return original(port);
    });
  open.push({ close: () => spy.mockRestore() });
  return ports;
}

test("PR3 AC6 live: an uninitialized edge gets one initialize of the raw local values; the box activates with no effect or restart", async () => {
  liveFiles({ app: { profile: { displayName: "Local person" } } });
  const seen = observe();
  const { edge } = await liveBox([], { modes: true });
  await until(() => resolution.settingsResolutionActive(), "activation");
  await settle();
  await drain();
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [
      {
        mode: "initialize",
        events: [upsertEvent("profile.displayName", "Local person")],
      },
    ],
  );
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "Local person",
  });
  assert.equal(getSettings().profile.displayName, "Local person");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.effects(), []);
});

test("PR3 AC6 live: a fresh box initializes with zero values", async () => {
  liveFiles();
  const { edge } = await liveBox([], { modes: true });
  await until(() => resolution.settingsResolutionActive(), "activation");
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [{ mode: "initialize", events: [] }],
  );
  assert.deepEqual(edgeValues(edge), { "@profile": INITIALIZED });
});

test("PR3 AC6 live: a box that loses the race activates on the winner's profile and does not retry", async () => {
  liveFiles({ app: { profile: { displayName: "Loser" } } });
  syncLog();
  const edge: Edge = await stubEdge({
    modes: true,
    hook: (call) =>
      call.method === CLIENT_METHODS.settingsWrite && call.json.mode
        ? (async () => {
            // The winner's initialize commits first; the store refuses this.
            await edge.write([
              ["@profile", INITIALIZED],
              ["profile.displayName", "Winner"],
            ]);
            return edge.answerWrite(call);
          })()
        : undefined,
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => resolution.settingsResolutionActive(), "activation");
  await settle();
  await drain();
  assert.equal(getSettings().profile.displayName, "Winner");
  assert.equal(modeCalls(edge).length, 1);
  assert.ok(
    lines.includes("settings.write: already_initialized"),
    lines.join("\n"),
  );
});

test("PR3 AC6 live: an unreadable app.json sends nothing and logs once; after the fix, the next connection seeds", async () => {
  liveFiles();
  writeFileSync(APP_SETTINGS_PATH, "null");
  const logged = syncLog();
  const { edge } = await liveBox([], { modes: true });
  await settle();
  await queued();
  assert.equal(writeCalls(edge).length, 0);
  const reason = (line: string) => line.includes("not initializing");
  assert.deepEqual(logged.filter(reason), [
    "[gateway-settings] not initializing the settings profile: app.json is not a JSON object",
  ]);
  writeFileSync(APP_SETTINGS_PATH, "{}");
  edge.state.connections[0]!.end("dropped");
  await until(() => resolution.settingsResolutionActive(), "activation");
  assert.deepEqual(
    writeCalls(edge).map((call) => call.json),
    [{ mode: "initialize", events: [] }],
  );
  assert.equal(logged.filter(reason).length, 1);
});

test("PR3 AC6 live: a refused initialize is not retried on the same connection, and once on the next", async () => {
  liveFiles();
  syncLog();
  const { edge } = await liveBox([]);
  await until(() => modeCalls(edge).length === 1, "the initialize");
  await edge.write([["profile.displayName", "Pushed"]]);
  await settle();
  await queued();
  assert.equal(modeCalls(edge).length, 1);
  edge.state.connections[0]!.end("dropped");
  await until(() => modeCalls(edge).length === 2, "the next initialize");
  await settle();
  await queued();
  assert.equal(modeCalls(edge).length, 2);
  assert.notEqual(
    modeCalls(edge)[0]!.connection,
    modeCalls(edge)[1]!.connection,
  );
});

test("PR3 AC6 live: a local save during the initialize reaches the profile as one fenced follow-up", async () => {
  liveFiles({ app: { profile: { displayName: "Before" } } });
  syncLog();
  let release: (() => void) | undefined;
  const edge: Edge = await stubEdge({
    modes: true,
    hook: (call) =>
      call.method === CLIENT_METHODS.settingsWrite && call.json.mode
        ? new Promise<Payload>(
            (resolve) => (release = () => resolve(edge.answerWrite(call))),
          )
        : undefined,
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => release !== undefined, "the initialize");
  const saving = saveSettings({
    profile: { ...getSettings().profile, displayName: "During" },
  });
  assert.equal(
    JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).profile.displayName,
    "During",
  );
  release!();
  await saving;
  await until(() => writeCalls(edge).length === 2, "the follow-up");
  await settle();
  await drain();
  assert.deepEqual(writeCalls(edge)[1]!.json, {
    events: [upsertEvent("profile.displayName", "During")],
  });
  assert.equal(writeCalls(edge).length, 2);
  assert.equal(edgeValues(edge)["profile.displayName"], "During");
  assert.equal(getSettings().profile.displayName, "During");
});

test("PR3 AC6 live (R1 c): an initialize whose echo never comes sends no follow-up, even after a local save", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles({ app: { profile: { displayName: "Before" } } });
  const logged = syncLog();
  // Answered at revisions it never pushes.
  const edge: Edge = await stubEdge({
    modes: true,
    hook: (call) =>
      call.method === CLIENT_METHODS.settingsWrite && call.json.mode
        ? Promise.resolve(
            encodeClientMessage({
              revisions: [
                { id: "@profile", revision: 1 },
                { id: "profile.displayName", revision: 1 },
              ],
            }),
          )
        : undefined,
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => modeCalls(edge).length === 1, "the initialize");
  await saveSettings({
    profile: { ...getSettings().profile, displayName: "During" },
  });
  const done = () =>
    logged.some((line) => line.includes("initialized the settings profile"));
  for (let step = 0; step < 20 && !done(); step++) {
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  assert.ok(done(), logged.join("\n"));
  await settle();
  assert.equal(writeCalls(edge).length, 1);
  assert.equal(resolution.settingsResolutionActive(), false);
});

test("PR3 AC6 live: an initialized edge, warm cache or not, is never initialized", async () => {
  liveFiles({ app: { profile: { displayName: "Local" } } });
  writeCache([{ id: "@profile", revision: 1, value: INITIALIZED }]);
  const { edge } = await liveBox([["@profile", INITIALIZED]], { modes: true });
  await settle();
  await drain();
  assert.equal(writeCalls(edge).length, 0);
});

test("PR3 AC7 live: a write fenced to an earlier connection or another namespace is offline, with no request", async () => {
  liveFiles();
  const ports = capturePorts();
  const { edge, lines } = await liveBox([["@profile", INITIALIZED]]);
  const port = ports.at(-1)!;
  const planned = port.view();
  const fence = {
    generation: planned.generation,
    namespace: planned.namespace!,
    userId: planned.userId!,
  };
  edge.state.connections[0]!.end("dropped");
  await until(
    () =>
      port.view().generation !== fence.generation &&
      port.view().state === "current",
    "the next copy",
  );
  const offline = (err: unknown) =>
    err instanceof resolution.GatewaySettingsWriteError &&
    err.kind === "offline";
  await assert.rejects(
    port.write([{ id: "profile.displayName", value: "x" }], { fence }),
    offline,
  );
  await assert.rejects(
    port.write([{ id: "profile.displayName", value: "x" }], {
      fence: { ...fence, generation: port.view().generation, namespace: NS_B },
    }),
    offline,
  );
  assert.equal(writeCalls(edge).length, 0);
  assert.equal(
    lines.filter((line) => line.includes("changed since the write was planned"))
      .length,
    2,
  );
});

test("PR3 AC8 live: Replace leaves the edge with exactly this box's raw values and @profile, keeps overrides, and runs effects once", async () => {
  liveFiles({
    app: { profile: { displayName: "Local" } },
    overrides: { "permanentAssistant.name": "Box name" },
  });
  syncLog();
  const seen = observe();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Gateway"],
      ["models.order", ["openai:x"]],
      ["permanentAssistant.name", "Gateway name"],
    ],
    { modes: true },
  );
  const overrides = readFileSync(OVERRIDES, "utf8");
  await drain();
  seen.reset();
  await sync.replaceGatewaySettings();
  await settle();
  await drain();
  assert.deepEqual(modeCalls(edge).at(-1)!.json, {
    mode: "replace",
    events: [upsertEvent("profile.displayName", "Local")],
  });
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "Local",
  });
  assert.equal(getSettings().profile.displayName, "Local");
  assert.equal(getSettings().permanentAssistant.name, "Box name");
  assert.equal(readFileSync(OVERRIDES, "utf8"), overrides);
  assert.equal(seen.effects().length, 1);
});

test("PR3 AC8 live: a replace deleting 512 paths for one confirms from its echo", async () => {
  liveFiles();
  const ports = capturePorts();
  const many: [string, unknown][] = Array.from({ length: 512 }, (_, i) => [
    `test.leaf${i}`,
    i,
  ]);
  const { edge } = await liveBox([["@profile", INITIALIZED], ...many], {
    modes: true,
  });
  const port = ports.at(-1)!;
  const view = port.view();
  const result = await port.write(
    [{ id: "profile.displayName", value: "Only" }],
    {
      mode: "replace",
      fence: {
        generation: view.generation,
        namespace: view.namespace!,
        userId: view.userId!,
      },
    },
  );
  assert.deepEqual(result, { applied: true });
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "Only",
  });
  assert.deepEqual([...port.view().entries.keys()].sort(), [
    "@profile",
    "profile.displayName",
  ]);
});

// PR3 races through the edge's real store: R1 (a), a never-answering
// initialize, Replace's fence before the send, its request timeout (C4), an
// accepted replace whose echo is late, and namespace and user switches.

/** What each `write` of the newest link's port answered, in order. */
function recordWrites(
  ports: Parameters<typeof sync.installGatewaySettings>[0][],
): ({ applied: boolean } | Error)[] {
  const port = ports.at(-1)!;
  const results: ({ applied: boolean } | Error)[] = [];
  const write = port.write;
  const spy = vi
    .spyOn(port, "write")
    .mockImplementation(async (upserts, options) => {
      try {
        const result = await write(upserts, options);
        results.push(result);
        return result;
      } catch (err) {
        results.push(err as Error);
        throw err;
      }
    });
  open.push({ close: () => spy.mockRestore() });
  return results;
}

const displayName = () =>
  JSON.parse(readFileSync(APP_SETTINGS_PATH, "utf8")).profile.displayName;

test("PR3 AC6 live (R1 a): a held initialize echo across a namespace committed on the same connection is applied: false; no follow-up, and the box follows the new profile", async () => {
  liveFiles({ app: { profile: { displayName: "Before" } } });
  syncLog();
  const ports = capturePorts();
  const edge = await stubEdge({ modes: true });
  edge.real.holding = true;
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  const results = recordWrites(ports);
  assert.equal(await link.ready, true);
  await until(() => edge.real.held.length === 1, "the committed initialize");
  const first = edge.namespace();
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "Before",
  });
  // Not active yet: a save in the window stays in `app.json`.
  await saveSettings({
    profile: { ...getSettings().profile, displayName: "During" },
  });
  assert.equal(displayName(), "During");
  await edge.replaceStore([
    ["@profile", INITIALIZED],
    ["profile.displayName", "New profile"],
  ]);
  const second = edge.namespace();
  assert.notEqual(second, first);
  const port = ports.at(-1)!;
  await until(
    () => port.view().namespace === second && port.view().state === "current",
    "the other namespace's copy",
  );
  await edge.releaseEchoes();
  await until(() => results.length === 1, "the initialize's outcome");
  await settle();
  await queued();
  await drain();
  assert.deepEqual(results, [{ applied: false }]);
  assert.equal(writeCalls(edge).length, 1, "no follow-up reaches the edge");
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "New profile",
  });
  assert.equal(edge.stored().get("profile.displayName")!.revision, 1);
  assert.equal(resolution.settingsResolutionActive(), true);
  assert.equal(getSettings().profile.displayName, "New profile");
  assert.equal(displayName(), "During");
});

test("PR3 AC6 live: a never-answering initialize times out once, is not retried under the same identity, and once on the next connection", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles();
  const logged = syncLog();
  let silent = true;
  const edge = await stubEdge({
    modes: true,
    hook: (call) =>
      silent && call.method === CLIENT_METHODS.settingsWrite
        ? new Promise<Payload>(() => {})
        : undefined,
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  await until(() => modeCalls(edge).length === 1, "the first initialize");
  const failed = () =>
    logged.filter((line) =>
      line.includes("initializing the settings profile failed (timeout)"),
    ).length;
  for (let step = 0; step < 20 && failed() === 0; step++) {
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  assert.equal(failed(), 1, logged.join("\n"));
  // Another notification of the same identity queues nothing.
  await edge.push({
    namespace: edge.namespace(),
    seq: 1,
    events: [{ kind: "upsert", id: "test.wake", revision: 1, value: 1 }],
  });
  await settle();
  await queued();
  assert.equal(modeCalls(edge).length, 1);
  silent = false;
  edge.state.connections[0]!.end("dropped");
  for (let step = 0; step < 20 && modeCalls(edge).length < 2; step++) {
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  await until(() => resolution.settingsResolutionActive(), "activation");
  assert.equal(modeCalls(edge).length, 2);
  assert.notEqual(
    modeCalls(edge)[0]!.connection,
    modeCalls(edge)[1]!.connection,
  );
  assert.deepEqual(edgeValues(edge), { "@profile": INITIALIZED });
});

test("PR3 AC8 live: a Replace whose namespace changes before the send is C2, and nothing is sent", async () => {
  liveFiles({ app: { profile: { displayName: "Local" } } });
  syncLog();
  const ports = capturePorts();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Gateway"],
    ],
    { modes: true },
  );
  const port = ports.at(-1)!;
  const write = port.write;
  const spy = vi
    .spyOn(port, "write")
    .mockImplementation(async (upserts, options) => {
      await edge.replaceStore([
        ["@profile", INITIALIZED],
        ["profile.displayName", "Other"],
      ]);
      const next = edge.namespace();
      await until(
        () => port.view().namespace === next && port.view().state === "current",
        "the other namespace's copy",
      );
      return write(upserts, options);
    });
  open.push({ close: () => spy.mockRestore() });
  await assert.rejects(sync.replaceGatewaySettings(), {
    message: resolution.REPLACE_OFFLINE_TEXT,
  });
  assert.equal(writeCalls(edge).length, 0);
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "profile.displayName": "Other",
  });
});

test("PR3 AC8 live: a Replace the edge never answers is C4 after the request bound, with no effect", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles({ app: { profile: { displayName: "Local" } } });
  const logged = syncLog();
  const seen = observe();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Gateway"],
    ],
    { modes: true },
  );
  await drain();
  seen.reset();
  edge.state.hook = (call) =>
    call.method === CLIENT_METHODS.settingsWrite
      ? new Promise<Payload>(() => {})
      : undefined;
  await assert.rejects(settleWithTime(sync.replaceGatewaySettings()), {
    message: resolution.REPLACE_REFUSED_TEXT,
  });
  assert.ok(
    logged.includes(
      "[gateway-settings] replacing the settings profile failed (timeout)",
    ),
    logged.join("\n"),
  );
  assert.equal(writeCalls(edge).length, 1);
  assert.equal(edgeValues(edge)["profile.displayName"], "Gateway");
  assert.equal(getSettings().profile.displayName, "Gateway");
  assert.deepEqual(seen.effects(), []);
});

test.each(["busy", "BUSY"])(
  "PR3 AC8 live (F001): a Replace the edge refuses as %s is C4, logged as busy, with no effect",
  async (code) => {
    liveFiles({ app: { profile: { displayName: "Local" } } });
    const logged = syncLog();
    const seen = observe();
    const { edge } = await liveBox(
      [
        ["@profile", INITIALIZED],
        ["profile.displayName", "Gateway"],
      ],
      { modes: true },
    );
    await drain();
    seen.reset();
    edge.state.hook = (call) =>
      call.method === CLIENT_METHODS.settingsWrite
        ? Promise.reject(new WorkerMethodError(code, "Busy."))
        : undefined;
    await assert.rejects(sync.replaceGatewaySettings(), {
      message: resolution.REPLACE_REFUSED_TEXT,
    });
    assert.ok(
      logged.includes(
        "[gateway-settings] replacing the settings profile failed (busy)",
      ),
      logged.join("\n"),
    );
    assert.equal(writeCalls(edge).length, 1);
    assert.equal(edgeValues(edge)["profile.displayName"], "Gateway");
    assert.deepEqual(seen.effects(), []);
  },
);

test("PR3 AC8 live (F001): a Replace whose connection ends after the send, unanswered, is C4", async () => {
  liveFiles({ app: { profile: { displayName: "Local" } } });
  const logged = syncLog();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Gateway"],
    ],
    { modes: true },
  );
  await drain();
  let reached = false;
  edge.state.hook = (call) => {
    if (call.method !== CLIENT_METHODS.settingsWrite) return undefined;
    reached = true;
    return new Promise<Payload>(() => {});
  };
  const rejected = assert.rejects(sync.replaceGatewaySettings(), {
    message: resolution.REPLACE_REFUSED_TEXT,
  });
  await until(() => reached, "the write at the edge");
  edge.state.connections[0]!.end("dropped");
  await rejected;
  assert.ok(
    logged.includes(
      "[gateway-settings] replacing the settings profile failed (ended)",
    ),
    logged.join("\n"),
  );
  assert.equal(writeCalls(edge).length, 1);
});

test("PR3 AC8 live: an accepted Replace whose echo comes after the 5 s wait succeeds, runs no effect before the echo, and runs them once when it commits", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  liveFiles({ app: { permanentAssistant: { modelId: "local-seed-model" } } });
  syncLog();
  const seen = observe();
  const ports = capturePorts();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["permanentAssistant.modelId", "old-profile-model"],
    ],
    { modes: true },
  );
  await drain();
  seen.reset();
  assert.equal(model(), "old-profile-model");
  const results = recordWrites(ports);
  edge.real.holding = true;
  await settleWithTime(sync.replaceGatewaySettings());
  assert.deepEqual(results, [{ applied: false }]);
  assert.deepEqual(edgeValues(edge), {
    "@profile": INITIALIZED,
    "permanentAssistant.modelId": "local-seed-model",
  });
  await settle();
  await queued();
  assert.equal(model(), "old-profile-model");
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.effects(), []);

  await edge.releaseEchoes();
  await until(() => model() === "local-seed-model", "the echo");
  await settle();
  await drain();
  assert.equal(seen.rotations.mock.calls.length, 1);
  assert.deepEqual(seen.effects(), [["permanentAssistant"]]);
  assert.equal(writeCalls(edge).length, 1);
});

test("PR3 AC8 live: a Replace onto a profile already holding exactly the seed touches nothing at the edge and succeeds with no effect", async () => {
  liveFiles({ app: { profile: { displayName: "Same" } } });
  syncLog();
  const seen = observe();
  const ports = capturePorts();
  const { edge } = await liveBox(
    [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Same"],
    ],
    { modes: true },
  );
  await drain();
  seen.reset();
  const results = recordWrites(ports);
  const before = edge.stored();
  await sync.replaceGatewaySettings();
  await settle();
  await drain();
  // The store's canonical no-op: no revision, no push, no revisions.
  assert.deepEqual(results, [{ applied: true }]);
  assert.deepEqual(edge.stored(), before);
  assert.equal(edge.real.seq.get(USER), 1);
  assert.equal(seen.rotations.mock.calls.length, 0);
  assert.deepEqual(seen.effects(), []);
});

for (const switched of ["namespace", "user"] as const) {
  test(`PR3 AC8 live: a Replace accepted before a ${switched} change succeeds; its seed never becomes an effect or a write under the new identity`, async () => {
    liveFiles({ app: { permanentAssistant: { modelId: "local-seed-model" } } });
    syncLog();
    const options = { modes: true, userId: USER };
    const seen = observe();
    const ports = capturePorts();
    const { edge } = await liveBox(
      [
        ["@profile", INITIALIZED],
        ["permanentAssistant.modelId", "old-profile-model"],
      ],
      options,
    );
    const next: [string, unknown][] = [
      ["@profile", INITIALIZED],
      ["permanentAssistant.modelId", "new-profile-model"],
    ];
    if (switched === "user") await edge.write(next, "u-next");
    await drain();
    seen.reset();
    const rotated: string[] = [];
    seen.rotations.mockImplementation(async () => {
      rotated.push(model());
    });
    const results = recordWrites(ports);
    edge.real.holding = true;
    const replacing = sync.replaceGatewaySettings();
    await until(() => edge.real.held.length === 1, "the accepted replace");
    assert.equal(
      edgeValues(edge, USER)["permanentAssistant.modelId"],
      "local-seed-model",
    );
    if (switched === "namespace") await edge.replaceStore(next);
    else {
      options.userId = "u-next";
      edge.state.connections[0]!.end("dropped");
    }
    await replacing;
    assert.deepEqual(results, [{ applied: false }]);
    const port = ports.at(-1)!;
    const current = () =>
      port.view().state === "current" &&
      (switched === "namespace"
        ? port.view().namespace === edge.namespace()
        : port.view().userId === "u-next");
    await until(current, "the new identity's copy");
    await settle();
    await queued();
    await drain();
    // The old identity's echo, released now, reaches nothing current.
    await edge.releaseEchoes();
    await settle();
    await queued();
    await drain();
    assert.equal(model(), "new-profile-model");
    assert.equal(writeCalls(edge).length, 1, "nothing written afterwards");
    if (switched === "user")
      // The accepted replace stays the old user's, committed there.
      assert.equal(
        edgeValues(edge, USER)["permanentAssistant.modelId"],
        "local-seed-model",
      );
    const fresh = edge.stored(switched === "user" ? "u-next" : USER);
    assert.equal(
      fresh.get("permanentAssistant.modelId")!.value,
      "new-profile-model",
    );
    assert.equal(fresh.get("permanentAssistant.modelId")!.revision, 1);
    if (switched === "namespace")
      assert.deepEqual(rotated, ["new-profile-model"]);
    else {
      // Losing the old user may pass through local mode's values first.
      assert.ok(rotated.length <= 2, rotated.join());
      assert.equal(rotated.at(-1), "new-profile-model");
      assert.ok(
        rotated.every((value) =>
          ["local-seed-model", "new-profile-model"].includes(value),
        ),
        rotated.join(),
      );
    }
  });

  test(`PR3 AC8 live: a Replace not accepted before a ${switched} change never succeeds and writes nothing`, async () => {
    liveFiles({ app: { profile: { displayName: "Local" } } });
    syncLog();
    const options = { modes: true, userId: USER };
    const ports = capturePorts();
    const { edge } = await liveBox(
      [
        ["@profile", INITIALIZED],
        ["profile.displayName", "Gateway"],
      ],
      options,
    );
    const next: [string, unknown][] = [
      ["@profile", INITIALIZED],
      ["profile.displayName", "Next"],
    ];
    if (switched === "user") await edge.write(next, "u-next");
    let refuse: (() => void) | undefined;
    edge.state.hook = (call) =>
      call.method === CLIENT_METHODS.settingsWrite
        ? new Promise<Payload>((_resolve, reject) => {
            refuse = () =>
              reject(new WorkerMethodError("settings_unavailable", "refused"));
          })
        : undefined;
    const rejected = assert.rejects(sync.replaceGatewaySettings(), {
      // Sent, then refused or ended before an answer (F001): C4 either way.
      message: resolution.REPLACE_REFUSED_TEXT,
    });
    await until(() => refuse !== undefined, "the write at the edge");
    const port = ports.at(-1)!;
    if (switched === "namespace") {
      await edge.replaceStore(next);
      await until(
        () =>
          port.view().namespace === edge.namespace() &&
          port.view().state === "current",
        "the other namespace's copy",
      );
    } else {
      options.userId = "u-next";
      edge.state.connections[0]!.end("dropped");
    }
    refuse!();
    await rejected;
    await until(
      () =>
        port.view().state === "current" &&
        (switched === "namespace" || port.view().userId === "u-next"),
      "the new identity's copy",
    );
    await settle();
    await drain();
    assert.equal(writeCalls(edge).length, 1);
    assert.equal(
      edge
        .stored(switched === "user" ? "u-next" : USER)
        .get("profile.displayName")!.revision,
      1,
    );
    if (switched === "user")
      assert.equal(edgeValues(edge, USER)["profile.displayName"], "Gateway");
    assert.equal(getSettings().profile.displayName, "Next");
  });
}
