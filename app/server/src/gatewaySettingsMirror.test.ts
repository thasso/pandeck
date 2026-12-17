/**
 * The box's settings mirror as a state machine (Task-1652 PR1, AC12-AC16,
 * AC20, AC21), against a fake port whose reads the test answers, times out
 * or retires by hand. `gatewayClientLinkSettings.test.ts` covers the same
 * rules over the wire. Every value is fake; none may reach a log.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { decodeSettingsSubscribeAnswer } from "./gateway/clientMethods.ts";
import { createGatewaySettingsMirror } from "./gatewaySettingsMirror.ts";
import {
  installSettingsResolutionPort,
  settingsResolutionActive,
  sharedSettingsProjection,
} from "./gatewaySettingsResolution.ts";

const NS_A = "a".repeat(32);
const NS_B = "b".repeat(32);
const MARKER = "mirror-value-marker";

type Event =
  | { kind: "upsert"; id: string; revision: number; value: unknown }
  | { kind: "delete"; id: string; revision: number };
type Conn = { name: string };

interface Call {
  method: "snapshot" | "digest" | "items";
  connection: Conn;
  ids: string[] | undefined;
  /** The edge answers: the raw request retires, then the answer arrives. */
  answer(value: unknown): void;
  /** The logical read failed or timed out; the raw request stays unretired. */
  stop(): void;
  /** The raw request retires (a late answer dropped, or the connection ended). */
  retire(): void;
}

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

const upsert = (id: string, revision: number, value: unknown): Event => ({
  kind: "upsert",
  id,
  revision,
  value,
});
const del = (id: string, revision: number): Event => ({
  kind: "delete",
  id,
  revision,
});
const profile = (revision: number): Event =>
  upsert("@profile", revision, { initialized: true });

function harness(options: { cache?: unknown; cacheText?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "settings-mirror-"));
  dirs.push(dir);
  const cachePath = join(dir, "settings", "gateway-settings.json");
  if (options.cache !== undefined || options.cacheText !== undefined) {
    mkdirSync(join(dir, "settings"));
    writeFileSync(
      cachePath,
      options.cacheText ?? JSON.stringify(options.cache),
      "utf8",
    );
  }
  const calls: Call[] = [];
  const ended = new Set<Conn>();
  const lines: string[] = [];
  const views: {
    capability: string;
    state: string;
    namespace: string | undefined;
    entries: Record<string, unknown>;
  }[] = [];
  const read = (method: Call["method"], connection: Conn, ids?: string[]) => {
    let resolveAnswer!: (value: unknown) => void;
    let resolveRetired!: () => void;
    const answer = new Promise<unknown>((resolve) => (resolveAnswer = resolve));
    const retired = new Promise<void>((resolve) => (resolveRetired = resolve));
    calls.push({
      method,
      connection,
      ids,
      answer: (value) => {
        resolveRetired();
        resolveAnswer(value);
      },
      stop: () => resolveAnswer(undefined),
      retire: () => resolveRetired(),
    });
    return { answer, retired } as {
      answer: Promise<never>;
      retired: Promise<void>;
    };
  };
  const mirror = createGatewaySettingsMirror<Conn>({
    cachePath,
    port: {
      snapshot: (connection) => read("snapshot", connection),
      digest: (connection) => read("digest", connection),
      items: (connection, ids) => read("items", connection, ids),
      ended: (connection) => ended.has(connection),
    },
    decodeSnapshot: (json) => decodeSettingsSubscribeAnswer({ json }, false),
    log: (line) => lines.push(line),
    onChange: (view) =>
      views.push({
        capability: view.capability,
        state: view.state,
        namespace: view.namespace,
        entries: Object.fromEntries(
          [...view.entries].map(([id, entry]) => [id, entry.value]),
        ),
      }),
  });
  cleanups.push(() => mirror.close());
  const end = (connection: Conn): void => {
    ended.add(connection);
    for (const call of calls) if (call.connection === connection) call.retire();
    mirror.disconnected(connection);
  };
  const cache = (): { namespace: string; userId: string; entries: unknown } =>
    JSON.parse(readFileSync(cachePath, "utf8"));
  const view = () => views.at(-1);
  return { mirror, calls, lines, views, view, end, cachePath, cache };
}

const frame = (namespace: string, seq: number, events: Event[]) => ({
  namespace,
  seq,
  events,
});

const warmCache = (
  entries: { id: string; revision: number; value: unknown }[],
) => ({
  v: 1,
  namespace: NS_A,
  userId: "u1",
  receivedAt: "2026-12-15T00:00:00.000Z",
  entries,
});

test("a cold box takes a snapshot, persists it 0600 and applies pushes in order", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  assert.equal(h.views.length, 0, "capability stays unknown until published");
  h.mirror.connected(c1, "u1", true);
  assert.equal(h.view()?.capability, "supported");
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot"],
  );
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 3,
    events: [profile(1), upsert("ui.theme", 2, MARKER)],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.equal(statSync(h.cachePath).mode & 0o777, 0o600);
  assert.deepEqual(h.cache().entries, [
    { id: "@profile", revision: 1, value: { initialized: true } },
    { id: "ui.theme", revision: 2, value: MARKER },
  ]);

  // seq 4 applies; a duplicate 4 and an older 3 change nothing.
  h.mirror.frame(c1, frame(NS_A, 4, [upsert("ui.theme", 5, "dark")]));
  h.mirror.frame(c1, frame(NS_A, 4, [upsert("ui.theme", 6, "lost")]));
  h.mirror.frame(c1, frame(NS_A, 3, [del("ui.theme", 7)]));
  assert.deepEqual(h.view()?.entries, {
    "@profile": { initialized: true },
    "ui.theme": "dark",
  });
  assert.deepEqual(h.cache().entries, [
    { id: "@profile", revision: 1, value: { initialized: true } },
    { id: "ui.theme", revision: 5, value: "dark" },
  ]);
  assert.equal(h.calls.length, 1);
  assert.ok(!h.lines.join("\n").includes(MARKER), h.lines.join("\n"));
});

test("an unsupported edge gets no call and leaves the cache bytes and mtime alone", async () => {
  const h = harness({
    cache: warmCache([
      { id: "@profile", revision: 1, value: { initialized: true } },
    ]),
  });
  const before = readFileSync(h.cachePath);
  const mtime = statSync(h.cachePath).mtimeMs;
  const c1 = { name: "c1" };
  h.mirror.frame(c1, frame(NS_A, 1, [upsert("x", 2, 1)]));
  h.mirror.connected(c1, "u1", false);
  await flush();
  assert.equal(h.view()?.capability, "unsupported");
  assert.equal(h.calls.length, 0);
  assert.deepEqual(readFileSync(h.cachePath), before);
  assert.equal(statSync(h.cachePath).mtimeMs, mtime);
  // The disconnect keeps the capability; a supported reconnect resumes by digest.
  h.end(c1);
  assert.equal(h.view()?.capability, "unsupported");
  const c2 = { name: "c2" };
  h.mirror.connected(c2, "u1", true);
  assert.equal(h.view()?.capability, "supported");
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest"],
  );
});

test("a digest fetches only changed and new ids, drops absent ones, and an items answer never moves the seq baseline", async () => {
  const h = harness({
    cache: warmCache([
      { id: "@profile", revision: 1, value: { initialized: true } },
      { id: "a", revision: 2, value: "a2" },
      { id: "b", revision: 3, value: "b3" },
      { id: "gone", revision: 3, value: "g" },
    ]),
  });
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    entries: [
      { id: "@profile", revision: 1 },
      { id: "a", revision: 2 },
      { id: "b", revision: 6 },
      { id: "new", revision: 5 },
    ],
  });
  await flush();
  assert.deepEqual(h.calls[1]!.ids, ["b", "new"]);
  // Pushed while the items read is in flight: seq 11 deletes `new`, 12
  // upserts `a`. Held, then applied by revision after the answer.
  h.mirror.frame(c1, frame(NS_A, 11, [del("new", 7)]));
  h.mirror.frame(c1, frame(NS_A, 12, [upsert("a", 8, "a8")]));
  h.calls[1]!.answer({
    namespace: NS_A,
    events: [upsert("b", 6, "b6"), upsert("new", 5, "n5")],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, {
    "@profile": { initialized: true },
    a: "a8",
    b: "b6",
  });
  // The baseline is the digest's 10 advanced by the held 11 and 12, so 13
  // applies and 15 is a gap.
  h.mirror.frame(c1, frame(NS_A, 13, [upsert("c", 9, "c9")]));
  assert.equal(h.calls.length, 2);
  assert.equal(h.view()?.entries.c, "c9");
  h.mirror.frame(c1, frame(NS_A, 15, [upsert("d", 11, "d")]));
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "items", "digest"],
  );
});

test("an incomplete items answer is never persisted and falls back to a snapshot", async () => {
  const cached = warmCache([
    { id: "@profile", revision: 1, value: { initialized: true } },
    { id: "a", revision: 2, value: "a2" },
  ]);
  const h = harness({ cache: cached });
  const before = readFileSync(h.cachePath, "utf8");
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 4,
    entries: [
      { id: "@profile", revision: 1 },
      { id: "a", revision: 3 },
      { id: "b", revision: 4 },
    ],
  });
  await flush();
  // `b` was deleted between the digest and the items read.
  h.calls[1]!.answer({ namespace: NS_A, events: [upsert("a", 3, "a3")] });
  await flush();
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "items", "snapshot"],
  );
  h.calls[2]!.answer({
    namespace: NS_A,
    seq: 5,
    events: [profile(1), upsert("a", 3, "a3")],
  });
  await flush();
  assert.deepEqual(h.cache().entries, [
    { id: "@profile", revision: 1, value: { initialized: true } },
    { id: "a", revision: 3, value: "a3" },
  ]);
});

test.each([
  [
    "a rewound revision",
    { namespace: NS_A, entries: [{ id: "a", revision: 1 }] },
  ],
  [
    "another namespace",
    { namespace: NS_B, entries: [{ id: "a", revision: 2 }] },
  ],
  [
    "more than 512 changed ids",
    {
      namespace: NS_A,
      entries: Array.from({ length: 513 }, (_, i) => ({
        id: `k${i}`,
        revision: 3,
      })),
    },
  ],
])("a digest with %s takes a snapshot", async (_name, digest) => {
  const h = harness({ cache: warmCache([{ id: "a", revision: 2, value: 1 }]) });
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ seq: 1, ...digest });
  await flush();
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "snapshot"],
  );
});

test("a delete pushed before the snapshot's continuation is not resurrected", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  // A push heard before publication waits for the answer's baseline.
  h.mirror.frame(c1, frame(NS_A, 1, [upsert("early", 1, "e")]));
  h.mirror.connected(c1, "u1", true);
  // The edge answered seq 2 and then pushed seq 3; the push is decoded
  // before the answer's continuation runs.
  h.mirror.frame(c1, frame(NS_A, 3, [del("x", 4)]));
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 2,
    events: [upsert("early", 1, "e"), upsert("x", 3, "stale")],
  });
  await flush();
  assert.deepEqual(h.view()?.entries, { early: "e" });
  assert.deepEqual(h.cache().entries, [
    { id: "early", revision: 1, value: "e" },
  ]);
  // Baseline 3 now: 4 applies.
  h.mirror.frame(c1, frame(NS_A, 4, [upsert("x", 5, "fresh")]));
  assert.equal(h.view()?.entries.x, "fresh");
});

/** The states `onChange` reported from view `from` on. */
const statesSince = (views: { state: string }[], from: number): string[] =>
  views.slice(from).map((view) => view.state);

test("a delete held behind a gap is never reported current or cached with the answer it masks", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  // seq 3 never arrives; 4 deletes `x` while the snapshot is in flight.
  h.mirror.frame(c1, frame(NS_A, 4, [del("x", 4)]));
  const seen = h.views.length;
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 2,
    events: [upsert("x", 2, MARKER), upsert("y", 1, "y")],
  });
  await flush();
  // seq 3 may have changed `y`: the answer is discarded, not announced. A
  // cold box has no copy to digest against, so it takes another snapshot.
  assert.ok(
    !statesSince(h.views, seen).includes("current"),
    h.lines.join("\n"),
  );
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot", "snapshot"],
  );
  assert.equal(h.view()?.state, "syncing");
  assert.deepEqual(h.view()?.entries, {});
  assert.equal(existsSync(h.cachePath), false);
  h.calls[1]!.answer({
    namespace: NS_A,
    seq: 4,
    events: [upsert("y", 3, "y3")],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { y: "y3" });
  assert.deepEqual(h.cache().entries, [{ id: "y", revision: 3, value: "y3" }]);
  assert.ok(!h.lines.join("\n").includes(MARKER));
});

test("a digest's items answer behind a held gap keeps the last complete copy and digests again", async () => {
  const h = harness({
    cache: warmCache([
      { id: "x", revision: 1, value: "x1" },
      { id: "y", revision: 1, value: "y1" },
    ]),
  });
  const before = readFileSync(h.cachePath, "utf8");
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 2,
    entries: [
      { id: "x", revision: 2 },
      { id: "y", revision: 1 },
    ],
  });
  await flush();
  assert.deepEqual(h.calls[1]!.ids, ["x"]);
  // seq 3 never arrives; 4 deletes `x` while the items read is in flight.
  h.mirror.frame(c1, frame(NS_A, 4, [del("x", 4)]));
  const seen = h.views.length;
  h.calls[1]!.answer({ namespace: NS_A, events: [upsert("x", 2, MARKER)] });
  await flush();
  assert.ok(
    !statesSince(h.views, seen).includes("current"),
    h.lines.join("\n"),
  );
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "items", "digest"],
  );
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
  h.calls[2]!.answer({
    namespace: NS_A,
    seq: 4,
    entries: [{ id: "y", revision: 3 }],
  });
  await flush();
  h.calls[3]!.answer({ namespace: NS_A, events: [upsert("y", 3, "y3")] });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { y: "y3" });
  assert.deepEqual(h.cache().entries, [{ id: "y", revision: 3, value: "y3" }]);
  assert.ok(!h.lines.join("\n").includes(MARKER));
});

for (const when of ["before publication", "during the read"] as const)
  test(`a held push from another namespace ${when} neither masks the answer nor lets it go current`, async () => {
    const h = harness();
    const c1 = { name: "c1" };
    const foreign = frame(NS_B, 1, [del("x", 100)]);
    if (when === "before publication") h.mirror.frame(c1, foreign);
    h.mirror.connected(c1, "u1", true);
    if (when === "during the read") h.mirror.frame(c1, foreign);
    const seen = h.views.length;
    // B's seq 1 is below A's baseline: only the namespace says it matters.
    h.calls[0]!.answer({
      namespace: NS_A,
      seq: 10,
      events: [upsert("x", 10, MARKER)],
    });
    await flush();
    assert.ok(!statesSince(h.views, seen).includes("current"));
    assert.deepEqual(
      h.calls.map((call) => call.method),
      ["snapshot", "snapshot"],
    );
    assert.equal(existsSync(h.cachePath), false);
    h.calls[1]!.answer({
      namespace: NS_A,
      seq: 10,
      events: [upsert("x", 10, MARKER)],
    });
    await flush();
    // B's revision 100 never compared against A's revision 10.
    assert.equal(h.view()?.state, "current");
    assert.deepEqual(h.view()?.entries, { x: MARKER });
    assert.deepEqual(h.cache().entries, [
      { id: "x", revision: 10, value: MARKER },
    ]);
  });

test("a held push from another namespace during an items read keeps the last copy and takes a snapshot", async () => {
  const h = harness({ cache: warmCache([{ id: "x", revision: 5, value: 5 }]) });
  const before = readFileSync(h.cachePath, "utf8");
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    entries: [{ id: "x", revision: 10 }],
  });
  await flush();
  h.mirror.frame(c1, frame(NS_B, 1, [del("x", 100)]));
  const seen = h.views.length;
  h.calls[1]!.answer({ namespace: NS_A, events: [upsert("x", 10, 10)] });
  await flush();
  assert.ok(!statesSince(h.views, seen).includes("current"));
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "items", "snapshot"],
  );
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
});

test("an older generation's late answers change nothing", async () => {
  const h = harness({ cache: warmCache([{ id: "a", revision: 2, value: 1 }]) });
  const before = readFileSync(h.cachePath, "utf8");
  const c1 = { name: "c1" };
  const c2 = { name: "c2" };
  h.mirror.connected(c1, "u1", true);
  const old = h.calls[0]!;
  h.mirror.disconnected(c1);
  h.mirror.connected(c2, "u1", true);
  old.answer({ namespace: NS_A, seq: 9, entries: [{ id: "a", revision: 9 }] });
  await flush();
  assert.deepEqual(
    h.calls.map((call) => [call.method, call.connection.name]),
    [
      ["digest", "c1"],
      ["digest", "c2"],
    ],
  );
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
  // A frame from the ended connection is ignored too.
  h.mirror.frame(c1, frame(NS_A, 10, [upsert("a", 10, 10)]));
  h.calls[1]!.answer({
    namespace: NS_A,
    seq: 1,
    entries: [{ id: "a", revision: 2 }],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { a: 1 });
  // close() during a read: its answer is dropped.
  h.mirror.frame(c2, frame(NS_A, 3, [upsert("b", 3, 1)]));
  assert.equal(h.calls.at(-1)!.method, "digest");
  h.mirror.close();
  h.calls.at(-1)!.answer({ namespace: NS_A, seq: 3, entries: [] });
  await flush();
  assert.deepEqual(h.cache().entries, [{ id: "a", revision: 2, value: 1 }]);
});

test("a burst of gaps during a catch-up runs one follow-up, snapshot over digest", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ namespace: NS_A, seq: 1, events: [] });
  await flush();
  h.mirror.frame(c1, frame(NS_A, 5, [upsert("a", 5, 1)]));
  assert.equal(h.calls.at(-1)!.method, "digest");
  // While the digest is in flight: two gaps and an undecodable frame.
  h.mirror.frame(c1, frame(NS_A, 9, [upsert("a", 9, 1)]));
  h.mirror.frame(c1, undefined);
  h.mirror.frame(c1, frame(NS_A, 12, [upsert("a", 12, 1)]));
  const seen = h.views.length;
  h.calls[1]!.answer({ namespace: NS_A, seq: 12, entries: [] });
  await flush();
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot", "digest", "snapshot"],
  );
  // The undecodable frame may be newer than the answer: not current.
  assert.ok(!statesSince(h.views, seen).includes("current"));
});

test("an overflow of held frames drops them and takes a snapshot", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  for (let seq = 1; seq <= 257; seq++)
    h.mirror.frame(c1, frame(NS_A, seq, [upsert("a", seq, seq)]));
  h.calls[0]!.answer({ namespace: NS_A, seq: 0, events: [] });
  await flush();
  assert.ok(h.lines.some((line) => line.includes("overflowed")));
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot", "snapshot"],
  );
  assert.equal(h.view()?.state, "syncing");
  h.calls[1]!.answer({
    namespace: NS_A,
    seq: 257,
    events: [upsert("a", 257, 257)],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { a: 257 });
});

test("a push from another namespace takes a snapshot that replaces the copy", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ namespace: NS_A, seq: 1, events: [upsert("a", 1, 1)] });
  await flush();
  h.mirror.frame(c1, frame(NS_B, 2, [upsert("a", 2, 2)]));
  assert.equal(h.calls.at(-1)!.method, "snapshot");
  h.calls[1]!.answer({ namespace: NS_B, seq: 2, events: [upsert("b", 1, 1)] });
  await flush();
  assert.equal(h.cache().namespace, NS_B);
  assert.deepEqual(h.view()?.entries, { b: 1 });
});

test("a live push from another namespace takes a snapshot even at an equal or lower seq", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    events: [upsert("a", 10, 1)],
  });
  await flush();
  h.mirror.frame(c1, frame(NS_B, 1, [del("a", 100)]));
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot", "snapshot"],
  );
  assert.equal(h.view()?.state, "syncing");
  assert.deepEqual(h.view()?.entries, { a: 1 });
  h.calls[1]!.answer({ namespace: NS_B, seq: 10, events: [upsert("b", 1, 1)] });
  await flush();
  assert.equal(h.view()?.state, "current");
  // Back on B: A's equal seq 10 is still another store's.
  h.mirror.frame(c1, frame(NS_A, 10, [upsert("a", 11, 2)]));
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["snapshot", "snapshot", "snapshot"],
  );
  assert.deepEqual(h.view()?.entries, { b: 1 });
});

test("a snapshot that establishes another namespace starts its own lower baseline and replaces the copy whole", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    events: [upsert("onlyA", 10, "a"), upsert("shared", 9, "sharedA")],
  });
  await flush();
  h.mirror.frame(c1, frame(NS_B, 1, [upsert("x", 1, "stray")]));
  assert.equal(h.calls.at(-1)!.method, "snapshot");
  const seen = h.views.length;
  h.calls[1]!.answer({
    namespace: NS_B,
    seq: 1,
    events: [upsert("x", 1, "x1"), upsert("shared", 1, "sharedB")],
  });
  await flush();
  // One change, already complete and wholly B's.
  assert.deepEqual(h.views.slice(seen), [
    {
      capability: "supported",
      state: "current",
      namespace: NS_B,
      entries: { x: "x1", shared: "sharedB" },
    },
  ]);
  assert.equal(h.cache().namespace, NS_B);
  assert.deepEqual(h.cache().entries, [
    { id: "shared", revision: 1, value: "sharedB" },
    { id: "x", revision: 1, value: "x1" },
  ]);
  // B's seq 2 follows B's baseline 1, not A's 10; a repeated 1 is skipped.
  h.mirror.frame(c1, frame(NS_B, 2, [upsert("x", 2, "x2")]));
  h.mirror.frame(c1, frame(NS_B, 1, [upsert("x", 3, "lost")]));
  assert.deepEqual(h.view()?.entries, { x: "x2", shared: "sharedB" });
  assert.deepEqual(h.cache().entries, [
    { id: "shared", revision: 1, value: "sharedB" },
    { id: "x", revision: 2, value: "x2" },
  ]);
  assert.equal(h.calls.length, 2);
});

test("a delete held while the switching snapshot is in flight stays deleted and its seq counts", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ namespace: NS_A, seq: 10, events: [upsert("a", 1, 1)] });
  await flush();
  h.mirror.frame(c1, frame(NS_B, 1, []));
  // B's seq 2 deletes `x` before the snapshot's continuation runs.
  h.mirror.frame(c1, frame(NS_B, 2, [del("x", 2)]));
  h.calls[1]!.answer({
    namespace: NS_B,
    seq: 1,
    events: [upsert("x", 1, "x1"), upsert("y", 1, "y1")],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { y: "y1" });
  // The held 2 moved B's baseline to 2: 3 applies without a read.
  h.mirror.frame(c1, frame(NS_B, 3, [upsert("x", 3, "x3")]));
  assert.deepEqual(h.view()?.entries, { x: "x3", y: "y1" });
  assert.equal(h.calls.length, 2);
});

test("a foreign lower-seq push alone changes neither the namespace, the copy nor the baseline", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ namespace: NS_A, seq: 10, events: [upsert("a", 1, 1)] });
  await flush();
  const before = readFileSync(h.cachePath, "utf8");
  h.mirror.frame(c1, frame(NS_B, 1, [upsert("b", 1, 1)]));
  assert.equal(h.view()?.namespace, NS_A);
  assert.deepEqual(h.view()?.entries, { a: 1 });
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
  // The edge still answers A: A's baseline stays 10.
  h.calls[1]!.answer({ namespace: NS_A, seq: 10, events: [upsert("a", 1, 1)] });
  await flush();
  h.mirror.frame(c1, frame(NS_A, 2, [upsert("a", 20, "lost")]));
  h.mirror.frame(c1, frame(NS_A, 11, [upsert("a", 11, 11)]));
  assert.deepEqual(h.view()?.entries, { a: 11 });
  assert.equal(h.calls.length, 2);
});

test("within one namespace a lower snapshot seq never moves the baseline backwards", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    events: [upsert("a", 10, 10)],
  });
  await flush();
  h.mirror.frame(c1, undefined);
  h.calls[1]!.answer({
    namespace: NS_A,
    seq: 8,
    events: [upsert("a", 10, 10)],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  h.mirror.frame(c1, frame(NS_A, 9, [upsert("a", 20, "lost")]));
  h.mirror.frame(c1, frame(NS_A, 11, [upsert("a", 11, 11)]));
  assert.deepEqual(h.view()?.entries, { a: 11 });
  assert.equal(h.calls.length, 2);
});

test("a digest and its items answer neither lower the baseline nor establish another namespace", async () => {
  const h = harness({ cache: warmCache([{ id: "a", revision: 1, value: 1 }]) });
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 10,
    entries: [{ id: "a", revision: 1 }],
  });
  await flush();
  // A gap takes a digest that answers a lower seq 8 with a changed id.
  h.mirror.frame(c1, frame(NS_A, 12, [upsert("a", 12, "lost")]));
  h.calls[1]!.answer({
    namespace: NS_A,
    seq: 8,
    entries: [{ id: "a", revision: 2 }],
  });
  await flush();
  h.calls[2]!.answer({ namespace: NS_A, events: [upsert("a", 2, 2)] });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.deepEqual(h.view()?.entries, { a: 2 });
  // Still 10: 11 applies.
  h.mirror.frame(c1, frame(NS_A, 11, [upsert("a", 11, 11)]));
  assert.deepEqual(h.view()?.entries, { a: 11 });
  assert.deepEqual(
    h.calls.map((call) => call.method),
    ["digest", "digest", "items"],
  );
  // An items answer of another namespace changes nothing; a snapshot follows.
  const before = readFileSync(h.cachePath, "utf8");
  h.mirror.frame(c1, frame(NS_A, 14, []));
  h.calls[3]!.answer({
    namespace: NS_A,
    seq: 14,
    entries: [{ id: "a", revision: 14 }],
  });
  await flush();
  h.calls[4]!.answer({ namespace: NS_B, events: [upsert("a", 14, 14)] });
  await flush();
  assert.equal(h.calls.at(-1)!.method, "snapshot");
  assert.equal(h.view()?.namespace, NS_A);
  assert.deepEqual(h.view()?.entries, { a: 11 });
  assert.equal(readFileSync(h.cachePath, "utf8"), before);
});

test("a timed-out read keeps the raw guard: due retries wait for its retirement and back off 5 s, 30 s, 2 min, then 5 min", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => vi.useRealTimers());
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.stop();
  await flush();
  assert.equal(h.view()?.state, "stale");
  // Ten periods past every bound: the unretired request holds the guard.
  for (let i = 0; i < 10; i++) {
    await vi.advanceTimersByTimeAsync(300_000);
    assert.equal(h.calls.length, 1);
  }
  // Retirement starts the overdue retry at once.
  h.calls[0]!.retire();
  await flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.view()?.state, "syncing");

  // Failed reads that retire at once: the schedule alone spaces them.
  const failNext = async (): Promise<void> => {
    const call = h.calls.at(-1)!;
    call.retire();
    call.stop();
    await flush();
  };
  await failNext(); // second failure: 30 s
  for (const delay of [30_000, 120_000, 300_000, 300_000]) {
    const sent: number = h.calls.length;
    await vi.advanceTimersByTimeAsync(delay - 1);
    assert.equal(h.calls.length, sent, `not before ${delay} ms`);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(h.calls.length, sent + 1, `at ${delay} ms`);
    await failNext();
  }
  // A success resets the schedule; a disconnect drops the timer.
  h.end(c1);
  await vi.advanceTimersByTimeAsync(600_000);
  const count = h.calls.length;
  const c2 = { name: "c2" };
  h.mirror.connected(c2, "u1", true);
  assert.equal(h.calls.length, count + 1, "a new generation starts free");
  assert.equal(
    h.lines.filter((line) => line.includes("retrying in 5 s")).length,
    1,
  );
});

test.each([
  ["invalid JSON", "{not json"],
  ["another version", JSON.stringify({ ...warmCache([]), v: 2 })],
  ["an extra key", JSON.stringify({ ...warmCache([]), extra: 1 })],
  ["a bad namespace", JSON.stringify({ ...warmCache([]), namespace: "x" })],
  [
    "a value too deep",
    JSON.stringify(
      warmCache([
        {
          id: "a",
          revision: 1,
          value: JSON.parse(`${"[".repeat(33)}"${MARKER}"${"]".repeat(33)}`),
        },
      ]),
    ),
  ],
  [
    "a malformed @profile",
    JSON.stringify(warmCache([{ id: "@profile", revision: 1, value: MARKER }])),
  ],
  [
    "a duplicate id",
    JSON.stringify(
      warmCache([
        { id: "a", revision: 1, value: 1 },
        { id: "a", revision: 2, value: 2 },
      ]),
    ),
  ],
])("a cache with %s counts as no cache", async (_name, cacheText) => {
  const h = harness({ cacheText });
  assert.deepEqual(h.lines, [
    "the gateway settings cache is malformed; starting cold",
  ]);
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  assert.equal(h.calls[0]!.method, "snapshot");
  h.calls[0]!.answer({ namespace: NS_A, seq: 0, events: [upsert("a", 1, 1)] });
  await flush();
  assert.deepEqual(h.cache().entries, [{ id: "a", revision: 1, value: 1 }]);
  assert.ok(!h.lines.join("\n").includes(MARKER));
});

test("an unreadable cache starts cold without failing, and a failed cache write is logged by code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-mirror-unreadable-"));
  dirs.push(dir);
  // A directory where the file belongs: reading and writing both fail.
  const cachePath = join(dir, "gateway-settings.json");
  mkdirSync(cachePath);
  const lines: string[] = [];
  const calls: Call["method"][] = [];
  let answer!: (value: unknown) => void;
  const mirror = createGatewaySettingsMirror<Conn>({
    cachePath,
    port: {
      snapshot: () => {
        calls.push("snapshot");
        return {
          answer: new Promise((resolve) => (answer = resolve)),
          retired: Promise.resolve(),
        } as never;
      },
      digest: () => assert.fail("no digest without a cache"),
      items: () => assert.fail("no items"),
      ended: () => false,
    },
    decodeSnapshot: (json) => decodeSettingsSubscribeAnswer({ json }, false),
    log: (line) => lines.push(line),
  });
  cleanups.push(() => mirror.close());
  assert.deepEqual(lines, [
    "the gateway settings cache is unreadable (EISDIR); starting cold",
  ]);
  mirror.connected({ name: "c1" }, "u1", true);
  answer({ namespace: NS_A, seq: 0, events: [upsert("a", 1, MARKER)] });
  await flush();
  assert.deepEqual(calls, ["snapshot"]);
  assert.ok(
    lines.some((line) =>
      /^could not write the gateway settings cache \(E[A-Z]+\)$/.test(line),
    ),
    lines.join("\n"),
  );
  assert.ok(!lines.join("\n").includes(MARKER));
});

test("a cache with mode 000 starts cold where the platform honours it", async (context) => {
  const h0 = harness({
    cache: warmCache([{ id: "a", revision: 1, value: 1 }]),
  });
  chmodSync(h0.cachePath, 0o000);
  let readable = true;
  try {
    readFileSync(h0.cachePath);
  } catch {
    readable = false;
  }
  if (readable) {
    chmodSync(h0.cachePath, 0o600);
    context.skip();
  }
  const lines: string[] = [];
  const mirror = createGatewaySettingsMirror<Conn>({
    cachePath: h0.cachePath,
    port: {
      snapshot: () =>
        ({
          answer: new Promise(() => {}),
          retired: new Promise(() => {}),
        }) as never,
      digest: () => assert.fail("no digest without a readable cache"),
      items: () => assert.fail("no items"),
      ended: () => false,
    },
    decodeSnapshot: (json) => decodeSettingsSubscribeAnswer({ json }, false),
    log: (line) => lines.push(line),
  });
  cleanups.push(() => mirror.close());
  assert.deepEqual(lines, [
    "the gateway settings cache is unreadable (EACCES); starting cold",
  ]);
  mirror.connected({ name: "c1" }, "u1", true);
  chmodSync(h0.cachePath, 0o600);
});

test("a cache of another user is replaced by a snapshot", async () => {
  const h = harness({
    cache: { ...warmCache([{ id: "a", revision: 1, value: 1 }]), userId: "u9" },
  });
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  assert.equal(h.calls[0]!.method, "snapshot");
  assert.ok(
    h.lines.includes(
      "the cached gateway settings are another user's; taking a snapshot",
    ),
  );
  h.calls[0]!.answer({ namespace: NS_A, seq: 0, events: [upsert("b", 1, 2)] });
  await flush();
  assert.equal(h.cache().userId, "u1");
  assert.deepEqual(h.cache().entries, [{ id: "b", revision: 1, value: 2 }]);
});

test("Task-1652 PR2: the write fence holds only on a current, supported live generation, and its echo wait ends on the echo, a disconnect or the bound", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  let notified = 0;
  const unsubscribe = h.mirror.subscribe(() => notified++);
  cleanups.push(unsubscribe);
  assert.equal(h.mirror.writeFence(), undefined, "no generation");
  h.mirror.connected(c1, "u1", true);
  assert.equal(h.mirror.view().connectedUserId, "u1");
  assert.equal(h.mirror.writeFence(), undefined, "still syncing");
  h.calls[0]!.answer({ namespace: NS_A, seq: 1, events: [profile(1)] });
  await flush();
  assert.ok(notified > 0);
  const target = h.mirror.writeFence();
  assert.ok(target);
  assert.equal(target.connection, c1);

  // The echo satisfies the wait; another namespace's higher revision never does.
  const echoed = h.mirror.awaitRevisions(
    target.fence,
    [{ id: "ui.theme", revision: 5 }],
    5_000,
  );
  h.mirror.frame(c1, frame(NS_A, 2, [upsert("ui.theme", 5, MARKER)]));
  assert.equal(await echoed, true);

  const foreign = h.mirror.awaitRevisions(
    target.fence,
    [{ id: "ui.lang", revision: 9 }],
    5_000,
  );
  let foreignSettled = false;
  void foreign.then(() => (foreignSettled = true));
  h.mirror.frame(c1, frame(NS_B, 1, [upsert("ui.lang", 50, "x")]));
  await flush();
  assert.equal(foreignSettled, false, "another namespace never satisfies it");
  // A disconnect ends the wait at once, as not applied.
  h.end(c1);
  assert.equal(await foreign, false);
  assert.equal(h.mirror.writeFence(), undefined);

  // The bound: nothing arrives.
  const c2 = { name: "c2" };
  h.mirror.connected(c2, "u1", true);
  const digest = h.calls.at(-1)!;
  digest.answer({
    namespace: NS_A,
    seq: 2,
    entries: [
      { id: "@profile", revision: 1 },
      { id: "ui.theme", revision: 5 },
    ],
  });
  await flush();
  const live = h.mirror.writeFence();
  assert.ok(live);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const bounded = h.mirror.awaitRevisions(
      live.fence,
      [{ id: "ui.theme", revision: 6 }],
      5_000,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(await bounded, false);
  } finally {
    vi.useRealTimers();
  }
  assert.ok(!h.lines.join("\n").includes(MARKER));
});

test("Task-1652 PR2 (AC9): the fenced echo wait ends as not applied on a namespace change, a user change or close(), well before its bound", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({ namespace: NS_A, seq: 1, events: [profile(1)] });
  await flush();
  const first = h.mirror.writeFence();
  assert.ok(first);
  const settled = (promise: Promise<boolean>) => {
    const state: { value?: boolean } = {};
    void promise.then((value) => (state.value = value));
    return state;
  };

  // Another namespace's snapshot, within the same generation: the wait asks
  // for revisions in A, so B's copy, even with a higher revision, ends it.
  const byNamespace = h.mirror.awaitRevisions(
    first.fence,
    [{ id: "ui.theme", revision: 3 }],
    60_000,
  );
  const namespaceState = settled(byNamespace);
  h.mirror.frame(c1, frame(NS_B, 2, [upsert("ui.theme", 9, "x")]));
  await flush();
  assert.equal(namespaceState.value, undefined, "still waiting while syncing");
  h.calls.at(-1)!.answer({
    namespace: NS_B,
    seq: 2,
    events: [profile(1), upsert("ui.theme", 9, "x")],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.equal(await byNamespace, false);

  // Another user: the connection is replaced, so the user only ever changes
  // together with the generation; the wait ends on the new publication.
  const second = h.mirror.writeFence();
  assert.ok(second);
  assert.equal(second.fence.namespace, NS_B);
  const byUser = h.mirror.awaitRevisions(
    second.fence,
    [{ id: "ui.theme", revision: 10 }],
    60_000,
  );
  const c2 = { name: "c2" };
  h.mirror.connected(c2, "u2", true);
  assert.equal(await byUser, false);
  assert.equal(h.mirror.view().connectedUserId, "u2");
  assert.equal(h.mirror.writeFence(), undefined);

  // close() ends a pending wait too. (An id the copy lacks at a revision
  // it already includes counts as deleted, so the wait asks for a later one.)
  h.calls.at(-1)!.answer({ namespace: NS_B, seq: 3, events: [profile(1)] });
  await flush();
  const third = h.mirror.writeFence();
  assert.ok(third);
  assert.equal(third.fence.userId, "u2");
  const byClose = h.mirror.awaitRevisions(
    third.fence,
    [{ id: "ui.theme", revision: 2 }],
    60_000,
  );
  h.mirror.close();
  assert.equal(await byClose, false);
});

// ---------------------------------------------------------------------------
// Task-1652 PR3: the view's generation and receivedAt (AC2), and the
// deletion-aware echo through committed revisions only (AC7).

const settled = (promise: Promise<boolean>) => {
  const state: { value?: boolean } = {};
  void promise.then((value) => (state.value = value));
  return state;
};

test("PR3 AC2: receivedAt is the warm cache's until a complete copy is persisted, then that copy's; generation is what a fence names", async () => {
  const h = harness({
    cache: warmCache([
      { id: "@profile", revision: 1, value: { initialized: true } },
    ]),
  });
  assert.equal(h.mirror.view().receivedAt, "2026-12-15T00:00:00.000Z");
  const before = h.mirror.view().generation;
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  assert.notEqual(h.mirror.view().generation, before);
  assert.equal(h.mirror.view().receivedAt, "2026-12-15T00:00:00.000Z");
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 1,
    entries: [{ id: "@profile", revision: 1 }],
  });
  await flush();
  const { receivedAt, generation } = h.mirror.view();
  assert.notEqual(receivedAt, "2026-12-15T00:00:00.000Z");
  assert.equal(
    (h.cache() as unknown as { receivedAt: string }).receivedAt,
    receivedAt,
  );
  assert.equal(h.mirror.writeFence()?.fence.generation, generation);
  // A cold box has none until its first complete copy.
  const cold = harness();
  assert.equal(cold.mirror.view().receivedAt, undefined);
});

test("PR3 AC7: a deleted id confirms once the committed copy includes its revision; an absent id below it confirms at once", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 1,
    events: [profile(1), upsert("x", 1, MARKER)],
  });
  await flush();
  const { fence } = h.mirror.writeFence()!;
  assert.equal(h.mirror.view().appliedRevision, 1);
  // A replace answered: x deleted and y upserted at revision 2.
  const wait = h.mirror.awaitRevisions(
    fence,
    [
      { id: "x", revision: 2 },
      { id: "y", revision: 2 },
    ],
    60_000,
  );
  const state = settled(wait);
  await flush();
  assert.equal(state.value, undefined, "x is still there");
  h.mirror.frame(c1, frame(NS_A, 2, [del("x", 2), upsert("y", 2, 1)]));
  assert.equal(await wait, true);
  assert.equal(h.mirror.view().appliedRevision, 2);
  // An id never in the copy, at a revision the copy includes.
  assert.equal(
    await h.mirror.awaitRevisions(fence, [{ id: "gone", revision: 2 }], 60_000),
    true,
  );
});

test("PR3 AC7: held frames confirm only when their catch-up commits; frames a failed read discarded never do", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => vi.useRealTimers());
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 1,
    events: [profile(1), upsert("x", 1, MARKER), upsert("z", 1, MARKER)],
  });
  await flush();
  const { fence } = h.mirror.writeFence()!;

  // A gap takes a digest; a delete of x arriving meanwhile is held.
  const held = settled(
    h.mirror.awaitRevisions(fence, [{ id: "x", revision: 3 }], 60_000),
  );
  h.mirror.frame(c1, frame(NS_A, 3, [upsert("w", 2, 1)]));
  await flush();
  assert.equal(h.calls.at(-1)!.method, "digest");
  h.mirror.frame(c1, frame(NS_A, 4, [del("x", 3)]));
  await flush();
  assert.equal(held.value, undefined, "held, not yet committed");
  assert.equal(h.mirror.view().appliedRevision, 1);
  h.calls.at(-1)!.answer({
    namespace: NS_A,
    seq: 3,
    entries: [
      { id: "@profile", revision: 1 },
      { id: "x", revision: 1 },
      { id: "z", revision: 1 },
      { id: "w", revision: 2 },
    ],
  });
  await flush();
  h.calls.at(-1)!.answer({
    namespace: NS_A,
    events: [upsert("w", 2, 1)],
  });
  await flush();
  assert.equal(h.view()?.state, "current");
  assert.equal(held.value, true, "confirmed by the committed held frame");
  assert.equal(h.mirror.view().appliedRevision, 3);

  // Now a read fails: the delete of z it held is dropped, and confirms
  // nothing even though its revision is above the copy's.
  const dropped = settled(
    h.mirror.awaitRevisions(fence, [{ id: "z", revision: 9 }], 60_000),
  );
  h.mirror.frame(c1, frame(NS_A, 9, [upsert("v", 8, 1)]));
  await flush();
  h.mirror.frame(c1, frame(NS_A, 10, [del("z", 9)]));
  await flush();
  h.calls.at(-1)!.stop();
  await flush();
  assert.equal(h.view()?.state, "stale");
  assert.equal(h.mirror.view().appliedRevision, 3);
  assert.ok(h.mirror.view().entries.has("z"));
  assert.equal(dropped.value, undefined);
});

test("PR3 AC7: a user switch starts the applied revision from the new user's committed copy, never the old user's", async () => {
  const h = harness();
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 5,
    events: [profile(1), upsert("x", 7, MARKER)],
  });
  await flush();
  assert.equal(h.mirror.view().appliedRevision, 7);
  const old = h.mirror.writeFence()!.fence;
  const c2 = { name: "c2" };
  h.mirror.connected(c2, "u2", true);
  // Until u2's copy commits, nothing confirms, not even for an id u2 lacks.
  assert.equal(
    await h.mirror.awaitRevisions(old, [{ id: "y", revision: 1 }], 60_000),
    false,
  );
  h.calls.at(-1)!.answer({
    namespace: NS_A,
    seq: 2,
    events: [profile(1), upsert("y", 2, MARKER)],
  });
  await flush();
  assert.equal(h.mirror.view().userId, "u2");
  assert.equal(h.mirror.view().appliedRevision, 2);
  const { fence } = h.mirror.writeFence()!;
  const above = settled(
    h.mirror.awaitRevisions(fence, [{ id: "x", revision: 3 }], 60_000),
  );
  await flush();
  assert.equal(above.value, undefined, "u1's revision 7 is not u2's evidence");
  assert.equal(
    await h.mirror.awaitRevisions(fence, [{ id: "x", revision: 2 }], 60_000),
    true,
  );
});

test("receivedAt stays the last persisted copy's time when writing a new copy fails", async () => {
  const h = harness({
    cache: warmCache([
      { id: "@profile", revision: 1, value: { initialized: true } },
    ]),
  });
  const before = h.mirror.view().receivedAt;
  assert.equal(before, "2026-12-15T00:00:00.000Z");
  // The private writer's temporary file cannot be created.
  mkdirSync(`${h.cachePath}.tmp`);
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 1,
    entries: [{ id: "@profile", revision: 1 }],
  });
  await flush();
  assert.equal(h.mirror.view().state, "current");
  assert.ok(h.lines.some((line) => line.includes("could not write")));
  assert.equal(
    (JSON.parse(readFileSync(h.cachePath, "utf8")) as { receivedAt: string })
      .receivedAt,
    before,
  );
  assert.equal(h.mirror.view().receivedAt, before);

  // The next copy that does land on disk advances it.
  rmSync(`${h.cachePath}.tmp`, { recursive: true });
  h.mirror.frame(c1, frame(NS_A, 2, [upsert("x", 2, 1)]));
  await flush();
  const after = h.mirror.view().receivedAt;
  assert.notEqual(after, before);
  assert.equal(
    (JSON.parse(readFileSync(h.cachePath, "utf8")) as { receivedAt: string })
      .receivedAt,
    after,
  );
});

// S7b's trigger (F014): the web renders this projection as the time-less note
// (`settingSourceAdornment.test.tsx`).
test("a cold box whose first cache write fails stays active, and offline after a disconnect, with no receivedAt", async () => {
  const h = harness();
  mkdirSync(dirname(h.cachePath), { recursive: true });
  // The private writer's temporary file cannot be created.
  mkdirSync(`${h.cachePath}.tmp`);
  cleanups.push(
    installSettingsResolutionPort(
      {
        view: () => h.mirror.view(),
        subscribe: (listener) => h.mirror.subscribe(listener),
        write: () => Promise.reject(new Error("unexpected write")),
      },
      () => {},
    ),
  );
  const c1 = { name: "c1" };
  h.mirror.connected(c1, "u1", true);
  h.calls[0]!.answer({
    namespace: NS_A,
    seq: 1,
    events: [profile(1), upsert("profile.displayName", 2, MARKER)],
  });
  await flush();
  assert.ok(h.lines.some((line) => line.includes("could not write")));
  assert.equal(existsSync(h.cachePath), false);
  assert.equal(h.mirror.view().receivedAt, undefined);
  assert.equal(settingsResolutionActive(), true);
  assert.deepEqual(sharedSettingsProjection().sharedSettings, {
    state: "live",
  });

  h.end(c1);
  await flush();
  assert.equal(h.mirror.view().state, "stale");
  assert.equal(h.mirror.view().receivedAt, undefined);
  assert.equal(settingsResolutionActive(), true);
  const projection = sharedSettingsProjection();
  assert.deepEqual(projection.sharedSettings, { state: "offline" });
  assert.equal(projection.settingSources?.["profile.displayName"], "gateway");
  assert.ok(!h.lines.join("\n").includes(MARKER), h.lines.join("\n"));
});
