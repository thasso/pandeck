/**
 * Each gateway user's settings profile store (Task-1652 PR1 AC2-AC4, AC6,
 * AC7, AC18): the document and its namespace across a reopen, the one
 * stamp-and-return seam with `@profile`, initialize/replace/plain writes,
 * per-user isolation, every bound at and one past it, the strict whole-file
 * refusal of an unreadable or malformed store, and a failed write. Every
 * state directory is under the test's temp `DATA_DIR`; no log line may show
 * a value.
 */
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "vitest";
import { DATA_DIR } from "../config.ts";
import { StateWriteError } from "./state.ts";
import {
  SETTINGS_BATCH_MAX,
  SETTINGS_ENTRIES_MAX,
  SETTINGS_PROFILE_ID,
  SETTINGS_VALUE_MAX_BYTES,
  SETTINGS_VALUE_MAX_DEPTH,
  boundedSettingsValue,
  openSettingsProfiles,
  type SettingsProfiles,
  type SettingsWriteEvent,
} from "./settingsProfiles.ts";

const FILE = "settingsProfiles.json";
/** In every value a test writes; no log line may contain it. */
const MARKER = "value-marker-7f3c";

async function stateDir(): Promise<string> {
  await mkdir(DATA_DIR, { recursive: true });
  return mkdtemp(join(DATA_DIR, "settings-profiles-"));
}

function open(dir: string, lines: string[] = []): SettingsProfiles {
  return openSettingsProfiles(dir, (line) => lines.push(line));
}

function applied(
  store: SettingsProfiles,
  userId: string,
  events: SettingsWriteEvent[],
  mode?: "initialize" | "replace",
) {
  const outcome = store.apply(userId, events, mode);
  assert.ok(outcome.ok, `refused: ${outcome.ok ? "" : outcome.code}`);
  return outcome.touched;
}

function refusal(
  store: SettingsProfiles,
  userId: string,
  events: SettingsWriteEvent[],
  mode?: "initialize" | "replace",
): string {
  const outcome = store.apply(userId, events, mode);
  assert.equal(outcome.ok, false);
  return outcome.ok ? "" : outcome.code;
}

function snapshotOf(store: SettingsProfiles, userId: string) {
  const answer = store.snapshot(userId);
  assert.ok(answer.ok);
  return answer;
}

const upsert = (id: string, value: unknown): SettingsWriteEvent => ({
  kind: "upsert",
  id,
  value,
});

function assertNoMarker(lines: string[]): void {
  for (const line of lines) assert.ok(!line.includes(MARKER), line);
}

test("non-finite numbers are rejected at every depth while finite numbers remain valid", async () => {
  const store = open(await stateDir());
  applied(store, "u1", [], "initialize");
  for (const value of [
    Infinity,
    -Infinity,
    NaN,
    { nested: [1, { n: Infinity }] },
  ]) {
    assert.equal(boundedSettingsValue(value), undefined);
    assert.equal(
      refusal(store, "u1", [upsert("number.value", value)]),
      "settings_too_large",
    );
  }
  assert.notEqual(
    boundedSettingsValue({ nested: [1, { n: 1e300 }] }),
    undefined,
  );
  assert.deepEqual(
    snapshotOf(store, "u1").events.map((event) => event.id),
    [SETTINGS_PROFILE_ID],
  );
});

test("a missing file is an empty store whose namespace is persisted at once, 0600, and survives a reopen", async () => {
  const dir = await stateDir();
  const lines: string[] = [];
  const store = open(dir, lines);
  const first = snapshotOf(store, "u1");
  assert.match(first.namespace, /^[0-9a-f]{32}$/);
  assert.deepEqual(first.events, []);
  const stored = JSON.parse(await readFile(join(dir, FILE), "utf8"));
  assert.deepEqual(stored, { v: 1, storeId: first.namespace, users: [] });
  assert.equal((await stat(join(dir, FILE))).mode & 0o777, 0o600);
  assert.equal(snapshotOf(open(dir), "u1").namespace, first.namespace);
  // Another store has another namespace.
  assert.notEqual(
    snapshotOf(open(await stateDir()), "u1").namespace,
    first.namespace,
  );
  assert.deepEqual(lines, []);
});

test("initialize stamps @profile and its entries in one revision; everything survives a reopen; users never see each other's ids", async () => {
  const dir = await stateDir();
  const store = open(dir);
  const touched = applied(
    store,
    "u1",
    [upsert("ui.theme", `dark-${MARKER}`), upsert("memory.enabled", true)],
    "initialize",
  );
  assert.deepEqual(touched, [
    {
      kind: "upsert",
      id: SETTINGS_PROFILE_ID,
      revision: 1,
      value: { initialized: true },
    },
    { kind: "upsert", id: "ui.theme", revision: 1, value: `dark-${MARKER}` },
    { kind: "upsert", id: "memory.enabled", revision: 1, value: true },
  ]);
  assert.deepEqual(
    applied(store, "u1", [upsert("ui.theme", "light")]).map(
      (event) => event.revision,
    ),
    [2],
  );
  const reopened = open(dir);
  const after = snapshotOf(reopened, "u1");
  assert.deepEqual(after.events, [
    {
      kind: "upsert",
      id: SETTINGS_PROFILE_ID,
      revision: 1,
      value: { initialized: true },
    },
    { kind: "upsert", id: "ui.theme", revision: 2, value: "light" },
    { kind: "upsert", id: "memory.enabled", revision: 1, value: true },
  ]);
  // The counter itself persisted: the next batch is revision 3.
  assert.deepEqual(applied(reopened, "u1", [upsert("memory.enabled", false)]), [
    { kind: "upsert", id: "memory.enabled", revision: 3, value: false },
  ]);
  const digest = reopened.digest("u1");
  assert.ok(digest.ok);
  assert.deepEqual(digest.entries, [
    { id: SETTINGS_PROFILE_ID, revision: 1 },
    { id: "ui.theme", revision: 2 },
    { id: "memory.enabled", revision: 3 },
  ]);
  const items = reopened.items("u1", ["ui.theme", "no.such", "@profile"]);
  assert.ok(items.ok);
  assert.deepEqual(
    items.events.map((event) => event.id),
    ["ui.theme", SETTINGS_PROFILE_ID],
  );
  // u2 shares the namespace, never the ids.
  assert.deepEqual(snapshotOf(reopened, "u2").events, []);
  const u2Digest = reopened.digest("u2");
  assert.ok(u2Digest.ok);
  assert.deepEqual(u2Digest.entries, []);
  const u2Items = reopened.items("u2", ["ui.theme", SETTINGS_PROFILE_ID]);
  assert.ok(u2Items.ok);
  assert.deepEqual(u2Items.events, []);
  assert.equal(
    refusal(reopened, "u2", [upsert("ui.theme", 1)]),
    "not_initialized",
  );
});

test("an empty initialize still touches @profile; a second initialize is refused and changes nothing", async () => {
  const dir = await stateDir();
  const store = open(dir);
  assert.deepEqual(applied(store, "u1", [], "initialize"), [
    {
      kind: "upsert",
      id: SETTINGS_PROFILE_ID,
      revision: 1,
      value: { initialized: true },
    },
  ]);
  const before = await readFile(join(dir, FILE), "utf8");
  assert.equal(
    refusal(store, "u1", [upsert("ui.theme", "x")], "initialize"),
    "already_initialized",
  );
  assert.equal(await readFile(join(dir, FILE), "utf8"), before);
  assert.deepEqual(
    snapshotOf(store, "u1").events.map((event) => event.id),
    [SETTINGS_PROFILE_ID],
  );
});

test("a plain write before initialize is refused; equal values touch nothing and bump nothing, whatever their key order", async () => {
  const dir = await stateDir();
  const store = open(dir);
  assert.equal(
    refusal(store, "u1", [upsert("ui.theme", "x")]),
    "not_initialized",
  );
  assert.deepEqual(snapshotOf(store, "u1").events, []);
  applied(
    store,
    "u1",
    [upsert("tools.google", { a: 1, b: [1, { c: 2 }] })],
    "initialize",
  );
  const before = await readFile(join(dir, FILE), "utf8");
  const mtime = (await stat(join(dir, FILE))).mtimeMs;
  assert.deepEqual(
    applied(store, "u1", [upsert("tools.google", { b: [1, { c: 2 }], a: 1 })]),
    [],
  );
  // A delete of an absent path touches nothing either.
  assert.deepEqual(
    applied(store, "u1", [{ kind: "delete", id: "no.such" }]),
    [],
  );
  assert.deepEqual(applied(store, "u1", []), []);
  assert.equal(await readFile(join(dir, FILE), "utf8"), before);
  assert.equal((await stat(join(dir, FILE))).mtimeMs, mtime);
  // The next touching batch is revision 2, not 4.
  assert.deepEqual(
    applied(store, "u1", [
      upsert("tools.google", { a: 2 }),
      { kind: "delete", id: "no.such" },
    ]).map((event) => [event.kind, event.revision]),
    [["upsert", 2]],
  );
  assert.deepEqual(
    applied(store, "u1", [{ kind: "delete", id: "tools.google" }]),
    [{ kind: "delete", id: "tools.google", revision: 3 }],
  );
});

test("replace upserts what it names and deletes every other path in one revision; an equal replace is a no-op", async () => {
  const store = open(await stateDir());
  applied(
    store,
    "u1",
    [upsert("a", 1), upsert("b", 2), upsert("c", 3)],
    "initialize",
  );
  assert.deepEqual(
    applied(store, "u1", [upsert("a", 1), upsert("b", 20)], "replace"),
    [
      { kind: "upsert", id: "b", revision: 2, value: 20 },
      { kind: "delete", id: "c", revision: 2 },
    ],
  );
  assert.deepEqual(
    applied(store, "u1", [upsert("a", 1), upsert("b", 20)], "replace"),
    [],
  );
  // On an uninitialized profile it initializes, @profile in the same revision.
  assert.deepEqual(applied(store, "u2", [upsert("a", 1)], "replace"), [
    {
      kind: "upsert",
      id: SETTINGS_PROFILE_ID,
      revision: 1,
      value: { initialized: true },
    },
    { kind: "upsert", id: "a", revision: 1, value: 1 },
  ]);
  // An empty replace keeps only @profile.
  assert.deepEqual(applied(store, "u1", [], "replace"), [
    { kind: "delete", id: "a", revision: 3 },
    { kind: "delete", id: "b", revision: 3 },
  ]);
  assert.deepEqual(
    snapshotOf(store, "u1").events.map((event) => event.id),
    [SETTINGS_PROFILE_ID],
  );
});

test("the seam never stores @profile, a malformed path, a duplicate or a replace delete", async () => {
  const store = open(await stateDir());
  applied(store, "u1", [], "initialize");
  for (const [events, mode] of [
    [[upsert(SETTINGS_PROFILE_ID, { initialized: true })], undefined],
    [[{ kind: "delete", id: SETTINGS_PROFILE_ID }], undefined],
    [[upsert("1bad", 1)], undefined],
    [[upsert("a.b.c.d.e.f", 1)], undefined],
    [[upsert("a", 1), upsert("a", 2)], undefined],
    [[{ kind: "delete", id: "a" }], "replace"],
  ] as [SettingsWriteEvent[], "replace" | undefined][])
    assert.throws(() => store.apply("u1", events, mode), /malformed/);
  assert.equal(snapshotOf(store, "u1").events.length, 1);
});

test("bounds: a value's size and depth, the entry count and the profile size, each at and one past the bound; nothing is written on refusal", async () => {
  const dir = await stateDir();
  const store = open(dir);
  applied(store, "u1", [], "initialize");
  // A JSON string's canonical text is the quotes plus its characters.
  const atSize = "x".repeat(SETTINGS_VALUE_MAX_BYTES - 2);
  applied(store, "u1", [upsert("big", atSize)]);
  let before = await readFile(join(dir, FILE), "utf8");
  assert.equal(
    refusal(store, "u1", [upsert("big", `${atSize}y`)]),
    "settings_too_large",
  );
  const nested = (depth: number): unknown =>
    depth === 0 ? MARKER : [nested(depth - 1)];
  applied(store, "u1", [upsert("deep", nested(SETTINGS_VALUE_MAX_DEPTH))]);
  before = await readFile(join(dir, FILE), "utf8");
  assert.equal(
    refusal(store, "u1", [
      upsert("deep", nested(SETTINGS_VALUE_MAX_DEPTH + 1)),
    ]),
    "settings_too_large",
  );
  assert.equal(await readFile(join(dir, FILE), "utf8"), before);

  const many = await stateDir();
  const counted = open(many);
  const paths = Array.from({ length: SETTINGS_ENTRIES_MAX }, (_, i) =>
    upsert(`p${i}`, i),
  );
  assert.equal(paths.length, SETTINGS_BATCH_MAX);
  applied(counted, "u1", paths, "initialize");
  const full = await readFile(join(many, FILE), "utf8");
  assert.equal(
    refusal(counted, "u1", [upsert("onemore", 1)]),
    "settings_too_large",
  );
  assert.equal(await readFile(join(many, FILE), "utf8"), full);
  // Replacing one path keeps the count at the bound.
  applied(counted, "u1", [{ kind: "delete", id: "p0" }]);
  applied(counted, "u1", [upsert("onemore", 1)]);

  const sized = await stateDir();
  const large = open(sized);
  const value = "z".repeat(SETTINGS_VALUE_MAX_BYTES - 2);
  // 15 values of 64 KiB fit in 1 MiB with their framing; a 16th does not.
  applied(
    large,
    "u1",
    Array.from({ length: 15 }, (_, i) => upsert(`v${i}`, value)),
    "initialize",
  );
  const fifteen = await readFile(join(sized, FILE), "utf8");
  assert.equal(
    refusal(large, "u1", [upsert("v15", value)]),
    "settings_too_large",
  );
  assert.equal(await readFile(join(sized, FILE), "utf8"), fifteen);
  assert.equal(snapshotOf(large, "u1").events.length, 16);
});

const VALID_ID = "0123456789abcdef0123456789abcdef";
const goodUser = {
  userId: "u1",
  profile: "default",
  revision: 2,
  entries: [
    { id: SETTINGS_PROFILE_ID, revision: 1, value: { initialized: true } },
    { id: "ui.theme", revision: 2, value: MARKER },
  ],
};

const MALFORMED: [string, string][] = [
  ["invalid JSON", "{"],
  ["another version", JSON.stringify({ v: 2, storeId: VALID_ID, users: [] })],
  ["no storeId", JSON.stringify({ v: 1, users: [] })],
  [
    "an ill-formed storeId",
    JSON.stringify({ v: 1, storeId: "ABC", users: [] }),
  ],
  [
    "an extra key",
    JSON.stringify({ v: 1, storeId: VALID_ID, users: [], x: 1 }),
  ],
  ["users not a list", JSON.stringify({ v: 1, storeId: VALID_ID, users: {} })],
  [
    "a duplicate user",
    JSON.stringify({ v: 1, storeId: VALID_ID, users: [goodUser, goodUser] }),
  ],
  [
    "another profile name",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [{ ...goodUser, profile: "work" }],
    }),
  ],
  [
    "a malformed path",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        {
          ...goodUser,
          entries: [
            ...goodUser.entries,
            { id: "bad path", revision: 1, value: 1 },
          ],
        },
      ],
    }),
  ],
  [
    "a duplicate entry",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        { ...goodUser, entries: [...goodUser.entries, goodUser.entries[1]] },
      ],
    }),
  ],
  [
    "an entry newer than its user",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [{ ...goodUser, revision: 1 }],
    }),
  ],
  [
    "a zero revision",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        {
          ...goodUser,
          entries: [...goodUser.entries, { id: "x", revision: 0, value: 1 }],
        },
      ],
    }),
  ],
  [
    "an entry without a value",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        {
          ...goodUser,
          entries: [...goodUser.entries, { id: "x", revision: 1 }],
        },
      ],
    }),
  ],
  [
    "a malformed @profile",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        {
          ...goodUser,
          entries: [{ id: SETTINGS_PROFILE_ID, revision: 1, value: true }],
        },
      ],
    }),
  ],
  [
    "a value past its bound",
    JSON.stringify({
      v: 1,
      storeId: VALID_ID,
      users: [
        {
          ...goodUser,
          entries: [
            ...goodUser.entries,
            {
              id: "x",
              revision: 1,
              value: "x".repeat(SETTINGS_VALUE_MAX_BYTES),
            },
          ],
        },
      ],
    }),
  ],
];

test("revision exhaustion preserves no-op behavior and refuses touching writes without corrupting the store", async () => {
  const dir = await stateDir();
  const document = {
    v: 1,
    storeId: VALID_ID,
    users: [
      {
        userId: "u1",
        profile: "default",
        revision: Number.MAX_SAFE_INTEGER,
        entries: [
          {
            id: SETTINGS_PROFILE_ID,
            revision: 1,
            value: { initialized: true },
          },
          {
            id: "ui.theme",
            revision: Number.MAX_SAFE_INTEGER,
            value: MARKER,
          },
        ],
      },
    ],
  };
  const bytes = JSON.stringify(document);
  await writeFile(join(dir, FILE), bytes, { mode: 0o600 });
  const store = open(dir);
  assert.deepEqual(applied(store, "u1", [upsert("ui.theme", MARKER)]), []);
  assert.equal(await readFile(join(dir, FILE), "utf8"), bytes);
  assert.equal(
    refusal(store, "u1", [upsert("ui.theme", "changed")]),
    "settings_too_large",
  );
  assert.equal(await readFile(join(dir, FILE), "utf8"), bytes);
  assert.deepEqual(snapshotOf(store, "u1").events[1], {
    kind: "upsert",
    id: "ui.theme",
    revision: Number.MAX_SAFE_INTEGER,
    value: MARKER,
  });
  const reopened = open(dir);
  assert.deepEqual(snapshotOf(reopened, "u1").events[1], {
    kind: "upsert",
    id: "ui.theme",
    revision: Number.MAX_SAFE_INTEGER,
    value: MARKER,
  });
  assert.deepEqual(
    applied(reopened, "u2", [upsert("ui.theme", "other")], "initialize").map(
      (event) => event.revision,
    ),
    [1, 1],
  );
});

test("the strict loader rejects overflowing JSON numbers as malformed without altering bytes", async () => {
  const dir = await stateDir();
  const bytes = `{"v":1,"storeId":"${VALID_ID}","users":[{"userId":"u1","profile":"default","revision":1,"entries":[{"id":"bad.number","revision":1,"value":{"n":[1e400]}}]}]}`;
  await writeFile(join(dir, FILE), bytes, { mode: 0o600 });
  const lines: string[] = [];
  await assertUnavailable(dir, lines);
  assert.equal(await readFile(join(dir, FILE), "utf8"), bytes);
  assertNoMarker(lines);
});

async function assertUnavailable(
  dir: string,
  lines: string[],
  path = join(dir, FILE),
): Promise<void> {
  const before = await readFile(path).catch(() => undefined);
  const store = open(dir, lines);
  assert.deepEqual(store.snapshot("u1"), {
    ok: false,
    code: "settings_unavailable",
  });
  assert.deepEqual(store.digest("u1"), {
    ok: false,
    code: "settings_unavailable",
  });
  assert.deepEqual(store.items("u1", ["ui.theme"]), {
    ok: false,
    code: "settings_unavailable",
  });
  for (const mode of ["initialize", "replace", undefined] as const)
    assert.deepEqual(store.apply("u2", [upsert("ui.theme", MARKER)], mode), {
      ok: false,
      code: "settings_unavailable",
    });
  assert.deepEqual(await readFile(path).catch(() => undefined), before);
  // Logged once, naming the file only.
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^settingsProfiles\.json /);
  assert.ok(!lines[0]!.includes(dir));
  assertNoMarker(lines);
}

test.each(MALFORMED)(
  "a store with %s is unavailable as a whole, left untouched and logged once",
  async (_name, text) => {
    const dir = await stateDir();
    await writeFile(join(dir, FILE), text, { mode: 0o600 });
    await assertUnavailable(dir, []);
  },
);

test("the well-formed baseline of those cases loads", async () => {
  const dir = await stateDir();
  await writeFile(
    join(dir, FILE),
    JSON.stringify({ v: 1, storeId: VALID_ID, users: [goodUser] }),
    { mode: 0o600 },
  );
  const answer = snapshotOf(open(dir), "u1");
  assert.equal(answer.namespace, VALID_ID);
  assert.equal(answer.events.length, 2);
});

test("a read failure is unavailable, never empty: the file a directory (EISDIR) or the state directory a file (ENOTDIR)", async () => {
  const dir = await stateDir();
  await mkdir(join(dir, FILE));
  await assertUnavailable(dir, [], join(dir, FILE, "absent"));
  const parent = await stateDir();
  const notDir = join(parent, "state-file");
  await writeFile(notDir, "not a directory");
  await assertUnavailable(notDir, [], notDir);
});

test("a store whose first write fails stays unavailable until restart", async () => {
  const dir = await stateDir();
  // The private writer's temp path, taken by a directory.
  await mkdir(join(dir, `${FILE}.tmp`));
  const lines: string[] = [];
  const store = open(dir, lines);
  assert.deepEqual(store.snapshot("u1"), {
    ok: false,
    code: "settings_unavailable",
  });
  assert.deepEqual(store.apply("u1", [], "initialize"), {
    ok: false,
    code: "settings_unavailable",
  });
  assert.deepEqual(lines, [
    "settingsProfiles.json could not be created; settings unavailable",
  ]);
  await assert.rejects(readFile(join(dir, FILE)), { code: "ENOENT" });
});

test("a failed write throws a fixed StateWriteError and leaves the profile and its counter as they were", async () => {
  const dir = await stateDir();
  const lines: string[] = [];
  const store = open(dir, lines);
  applied(store, "u1", [upsert("ui.theme", "a")], "initialize");
  const before = await readFile(join(dir, FILE), "utf8");
  await mkdir(join(dir, `${FILE}.tmp`));
  let thrown: unknown;
  try {
    store.apply("u1", [upsert("ui.theme", `b-${MARKER}`)]);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof StateWriteError);
  assert.equal(
    thrown.message,
    "The gateway could not write settingsProfiles.json.",
  );
  assert.equal(await readFile(join(dir, FILE), "utf8"), before);
  assert.deepEqual(snapshotOf(store, "u1").events[1], {
    kind: "upsert",
    id: "ui.theme",
    revision: 1,
    value: "a",
  });
  await rmdir(join(dir, `${FILE}.tmp`));
  assert.deepEqual(applied(store, "u1", [upsert("ui.theme", "b")]), [
    { kind: "upsert", id: "ui.theme", revision: 2, value: "b" },
  ]);
  assertNoMarker(lines);
});
