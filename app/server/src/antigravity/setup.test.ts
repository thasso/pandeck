import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  serverSourceArgs,
  serverSourceEnv,
} from "../test/serverSourceChild.ts";
import { openPersistentAntigravityAccounts as acquire } from "./persistentAccounts.ts";
import { workerFixture } from "./workerFixture.ts";

const entry = fileURLToPath(new URL("./setupMain.ts", import.meta.url));
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const privateEmail = "private-synthetic@example.test";
const diagnostic = "synthetic-private-diagnostic";
const registryName = ".accounts.json";
const target = { accountId: "personal", slotId: "first" };
const original = { model: "gemini-4-hydrogen", effort: "high" };
const changed = { model: "gemini-helium", effort: "low" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  const results = await Promise.allSettled(
    cleanup.splice(0).map((close) => close()),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
});

type TraceRow = {
  argv?: string[];
  cwd?: string;
  env?: string[];
  home?: string;
  parent?: number;
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
};

function groupPresent(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function fixture() {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "agy-setup-"));
  const children = new Set<{ stop: () => void; done: Promise<unknown> }>();
  const traces: (() => TraceRow[])[] = [];
  cleanup.push(async () => {
    try {
      for (const child of children) child.stop();
      try {
        for (const trace of traces)
          for (const { pid } of trace())
            if (pid && pid > 1 && groupPresent(pid))
              process.kill(-pid, "SIGKILL");
      } finally {
        await Promise.allSettled([...children].map(({ done }) => done));
      }
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
  const data = join(root, "data");
  const profileRoot = join(data, "antigravity");
  const cli = join(root, "synthetic-peer.cjs");
  const config = join(root, "config.json");
  const home = join(root, "parent-home");
  const marker = join(profileRoot, ".owner");
  const registry = join(profileRoot, registryName);
  for (const dir of [data, home]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(config, "{}", { mode: 0o600 });
  fs.writeFileSync(
    cli,
    `#!${fs.realpathSync(process.execPath)}\n${workerFixture}`,
    {
      mode: 0o700,
    },
  );
  const env = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    DATA_DIR: data,
    ASSISTANT_CONFIG: config,
    ANTIGRAVITY_CLI: cli,
    ASSISTANT_SPAWN_BROKER: "1",
    SETUP_SENTINEL: diagnostic,
  };
  function launch(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, serverSourceArgs("tsx", ...args), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: serverSourceEnv({ ...env, ...overrides }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout
      .setEncoding("utf8")
      .on("data", (part: string) => (stdout += part));
    child.stderr
      .setEncoding("utf8")
      .on("data", (part: string) => (stderr += part));
    const stop = () => {
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(stop, 9000);
    const done = (async () => {
      try {
        const [code, signal] = (await once(child, "close")) as [
          number | null,
          string | null,
        ];
        return { code, signal, stdout, stderr };
      } finally {
        clearTimeout(deadline);
      }
    })();
    const record = { stop, done };
    children.add(record);
    void done.then(
      () => children.delete(record),
      () => children.delete(record),
    );
    return { child, done };
  }
  function setup(args: string[], overrides?: NodeJS.ProcessEnv) {
    return launch([entry, ...args], overrides).done;
  }
  async function ok(...args: string[]) {
    const result = await setup(args);
    expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(fs.existsSync(marker)).toBe(false);
    return result.stdout;
  }
  function slot(id: string, email = privateEmail) {
    const dir = join(profileRoot, id);
    const home = join(dir, "home");
    const workspace = join(dir, "work");
    const tracePath = join(home, "trace");
    function configure(options = {}) {
      fs.writeFileSync(
        join(home, "fixture.json"),
        JSON.stringify({ email, group: id, workspace, ...options }),
        { mode: 0o600 },
      );
    }
    function trace(): TraceRow[] {
      if (!fs.existsSync(tracePath)) return [];
      return fs
        .readFileSync(tracePath, "utf8")
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line) as TraceRow);
    }
    traces.push(trace);
    function started(): Promise<TraceRow> {
      return new Promise((resolve, reject) => {
        const watcher = fs.watch(home, inspect);
        const deadline = setTimeout(() => {
          watcher.close();
          reject(new Error("Synthetic status never started."));
        }, 5000);
        function inspect() {
          const first = trace()[0];
          if (!first) return;
          watcher.close();
          clearTimeout(deadline);
          resolve(first);
        }
        inspect();
      });
    }
    return {
      dir,
      home,
      workspace,
      configure,
      trace,
      started,
      release: () => fs.writeFileSync(join(home, "release-status"), ""),
      signOut: () => fs.writeFileSync(join(home, "signed-out"), ""),
    };
  }
  return {
    root,
    data,
    profileRoot,
    cli,
    marker,
    registry,
    launch,
    setup,
    ok,
    slot,
  };
}

type SetupResult = Awaited<ReturnType<ReturnType<typeof fixture>["setup"]>>;
function refused(result: SetupResult, expected: string, code = 1) {
  expect(result).toMatchObject({ code, signal: null, stdout: "" });
  expect(result.stderr).toContain(expected);
  for (const sentinel of [
    privateEmail,
    diagnostic,
    "synthetic-peer.cjs",
    registryName,
    "Google OAuth",
    "SETUP_SENTINEL",
  ])
    expect(result.stderr).not.toContain(sentinel);
}

function expectQuiet(rows: TraceRow[]) {
  for (const { pid } of rows) if (pid) expect(groupPresent(pid)).toBe(false);
}

function expectStatus(
  row: TraceRow,
  slot: ReturnType<ReturnType<typeof fixture>["slot"]>,
) {
  expect(row).toMatchObject({
    argv: ["login", "--status"],
    cwd: slot.home,
    home: slot.home,
    env: ["HOME"],
  });
  expect(row.parent).not.toBe(process.pid);
}

test("real entry validates grammar and explicit paths before creating anything", async () => {
  const f = fixture();
  const noPaths = { DATA_DIR: undefined, ANTIGRAVITY_CLI: undefined };
  const help = await f.setup(["help"], noPaths);
  expect(help).toMatchObject({ code: 0, signal: null, stderr: "" });
  for (const text of [
    "Usage: pnpm --silent --filter @assistant/server run antigravity:setup <command>",
    "login --no-browser",
    "gemini-helium",
    "gemini-4-hydrogen",
    "low, medium, high, xhigh",
    "not live login",
  ])
    expect(help.stdout).toContain(text);
  for (const args of [
    [],
    ["help", "extra"],
    ["login"],
    ["init", "extra"],
    ["list", "--json"],
    ["prepare"],
    ["prepare", "../escape"],
    ["prepare", "first\n"],
    ["enroll", privateEmail, "first"],
    ["enroll", "personal", "first", "--status"],
    ["select", "personal", "first", "Helium", "high"],
    ["select", "personal", "first", original.model, "High"],
    ["select", "personal", "first", original.model + "-high", "high"],
    ["select", "personal", "first", original.model],
  ]) {
    refused(await f.setup(args), "Invalid command or arguments", 2);
    expect(fs.readdirSync(f.data)).toEqual([]);
  }
  for (const overrides of [
    noPaths,
    { DATA_DIR: "relative" },
    { DATA_DIR: join(f.root, "missing") },
    { DATA_DIR: f.cli },
    { ANTIGRAVITY_CLI: "agy" },
    { ANTIGRAVITY_CLI: join(f.root, "missing-cli") },
  ]) {
    refused(
      await f.setup(["init"], overrides),
      "Expected an existing absolute DATA_DIR",
    );
    expect(fs.readdirSync(f.data)).toEqual([]);
  }
  refused(await f.setup(["prepare", "first"]), "create with init");
  expect(fs.readdirSync(f.data)).toEqual([]);
}, 35_000);

test("only init creates the private root; preparation is exclusive and never adopts existing leaves", async () => {
  const f = fixture();
  const elsewhere = join(f.root, "elsewhere");
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  fs.symlinkSync(elsewhere, f.profileRoot);
  refused(await f.setup(["init"]), "Expected an existing absolute DATA_DIR");
  expect(fs.readdirSync(elsewhere)).toEqual([]);
  fs.unlinkSync(f.profileRoot);
  fs.mkdirSync(f.profileRoot, { mode: 0o700 });
  const inside = join(f.profileRoot, "inside-cli");
  fs.copyFileSync(f.cli, inside);
  refused(await f.setup(["init"], { ANTIGRAVITY_CLI: inside }), "outside it");
  expect(fs.readdirSync(f.profileRoot)).toEqual(["inside-cli"]);
  fs.unlinkSync(inside);
  fs.chmodSync(f.profileRoot, 0o755);
  refused(await f.setup(["init"]), "private antigravity directory");
  expect(fs.statSync(f.profileRoot).mode & 0o777).toBe(0o755);
  fs.rmdirSync(f.profileRoot);
  await f.ok("init");
  expect(fs.statSync(f.profileRoot).mode & 0o7777).toBe(0o700);
  expect(fs.statSync(f.registry).mode & 0o7777).toBe(0o600);
  const initial = fs.readFileSync(f.registry, "utf8");
  refused(await f.setup(["init"]), "empty private root");
  await f.ok("prepare", "first");
  const a = f.slot("first");
  for (const dir of [a.dir, a.home, a.workspace])
    expect(fs.statSync(dir).mode & 0o7777).toBe(0o700);
  a.configure();
  refused(await f.setup(["prepare", "first"]), "choose an unused slot name");
  fs.symlinkSync(elsewhere, join(f.profileRoot, "unsafe"));
  refused(
    await f.setup(["enroll", "personal", "unsafe"]),
    "Enrollment refused",
  );
  refused(await f.setup(["prepare", "unsafe"]), "choose an unused slot name");
  expect(fs.readdirSync(elsewhere)).toEqual([]);
  expect(await f.ok("list")).toContain("No configured accounts");
  refused(
    await f.setup([
      "select",
      "personal",
      "first",
      original.model,
      original.effort,
    ]),
    "Preference was not saved",
  );
  expect(fs.readFileSync(f.registry, "utf8")).toBe(initial);
  expect(a.trace()).toEqual([]);
  expect(fs.readdirSync(f.data)).toEqual(["antigravity"]);
}, 30_000);

test("enroll verifies only fresh status, keeps identities private and never replaces an alias", async () => {
  const f = fixture();
  // An existing owner-only empty directory may be initialized explicitly.
  fs.mkdirSync(f.profileRoot, { mode: 0o700 });
  await f.ok("init");
  for (const id of ["first", "second", "duplicate", "replacement"])
    await f.ok("prepare", id);
  const a = f.slot("first");
  const b = f.slot("second", "other@example.test");
  const dup = f.slot("duplicate");
  const replacement = f.slot("replacement");
  a.configure();
  b.configure({ offline: true });
  dup.configure();
  replacement.configure();
  const enrollment = await f.ok("enroll", "personal", "first");
  expect(enrollment).not.toContain(privateEmail);
  expect(enrollment).not.toContain(f.root);
  expect(a.trace()).toHaveLength(1);
  expectStatus(a.trace()[0]!, a);
  expectQuiet(a.trace());
  const first = fs.readFileSync(f.registry, "utf8");
  expect(first).not.toContain(privateEmail);
  refused(await f.setup(["enroll", "other", "second"]), "status unavailable");
  b.configure({ capture: { stdout: 100, stderr: 0 } });
  refused(await f.setup(["enroll", "other", "second"]), "status unavailable");
  b.configure();
  b.signOut();
  refused(await f.setup(["enroll", "other", "second"]), "status unavailable");
  refused(
    await f.setup(["enroll", "other", "duplicate"]),
    "Enrollment refused",
  );
  refused(
    await f.setup(["enroll", "personal", "replacement"]),
    "Enrollment refused",
  );
  refused(await f.setup(["enroll", "other", "first"]), "Enrollment refused");
  expect(replacement.trace()).toEqual([]);
  expect(fs.readFileSync(f.registry, "utf8")).toBe(first);
  expect(b.trace()).toHaveLength(3);
  expect(dup.trace()).toHaveLength(1);
  for (const slot of [b, dup]) {
    for (const row of slot.trace()) expectStatus(row, slot);
    expectQuiet(slot.trace());
  }
  fs.unlinkSync(join(b.home, "signed-out"));
  await f.ok("enroll", "other", "second");
  await f.ok("select", "personal", "first", original.model, original.effort);
  const list = await f.ok("list");
  expect(list).toContain("personal  first  enabled  gemini-4-hydrogen high");
  expect(list).toContain("other  second  enabled  unset");
  for (const value of [
    privateEmail,
    "other@example.test",
    diagnostic,
    f.root,
    "retiredSlots",
    "salt",
    "tag",
  ])
    expect(list).not.toContain(value);
  expect(a.trace()).toHaveLength(1);
  expect(b.trace()).toHaveLength(4);
  expectStatus(b.trace()[3]!, b);
  expectQuiet(b.trace());

  const owner = acquire({ cli: f.cli, profileRoot: f.profileRoot });
  try {
    await owner.enroll("personal", "replacement");
    const row = replacement.trace()[0]!;
    expectStatus(row, replacement);
    if (process.platform === "linux")
      expect(fs.readlinkSync(`/proc/${row.parent}/fd/2`)).toBe(
        fs.readlinkSync("/proc/self/fd/2"),
      );
    owner.disconnect("personal", "replacement");
  } finally {
    owner.close();
  }
  refused(
    await f.setup(["enroll", "personal", "duplicate"]),
    "Enrollment refused",
  );
  refused(
    await f.setup([
      "select",
      "personal",
      "replacement",
      changed.model,
      changed.effort,
    ]),
    "Preference was not saved",
  );
  expect(dup.trace()).toHaveLength(1);
  expect(await f.ok("list")).toContain(
    "personal  replacement  disabled  unset",
  );
  fs.renameSync(a.dir, join(f.root, "retired"));
  refused(await f.setup(["prepare", "first"]), "choose an unused slot name");
  expect(fs.existsSync(a.dir)).toBe(false);
  expect(fs.readdirSync(f.data)).toEqual(["antigravity"]);
}, 35_000);

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "enrollment waits for status quiet and releases the registry after %s",
  async (signal, code) => {
    const f = fixture();
    await f.ok("init");
    await f.ok("prepare", "first");
    const a = f.slot("first");
    a.configure({ holdStatus: true });
    const running = f.launch([entry, "enroll", "personal", "first"]);
    const row = await a.started();
    expectStatus(row, a);
    expect(groupPresent(row.pid!)).toBe(true);
    // The setup child captures the CLI separately and reports safe errors. On
    // Linux observe that the broker's own stderr cannot reach the terminal.
    if (process.platform === "linux")
      expect(fs.readlinkSync(`/proc/${row.parent}/fd/2`)).toBe("/dev/null");
    refused(await f.setup(["list"]), "exclusive ownership");
    expect(running.child.kill(signal)).toBe(true);
    refused(await running.done, "Enrollment was interrupted", code);
    expectQuiet(a.trace());
    expect(await f.ok("list")).toContain("No configured accounts");
    a.configure();
    await f.ok("enroll", "personal", "first");
    expect(a.trace()).toHaveLength(2);
    expectQuiet(a.trace());
  },
  20_000,
);

test("list omits unmanageable legacy IDs without rewriting or aliasing them", async () => {
  const f = fixture();
  await f.ok("init");
  const accountId = "Prior\nprivate-legacy-identity\u001b[0m";
  const bytes =
    JSON.stringify({
      version: 1,
      salt: "a".repeat(64),
      accounts: [
        {
          accountId,
          tag: "b".repeat(64),
          slotId: "previous",
          enabled: true,
          retiredSlots: [],
        },
      ],
    }) + "\n";
  fs.writeFileSync(f.registry, bytes);
  const list = await f.ok("list");
  expect(list).toContain("cannot be shown or managed");
  for (const sentinel of [
    accountId,
    "private-legacy-identity",
    "previous",
    "a".repeat(64),
  ])
    expect(list).not.toContain(sentinel);
  refused(
    await f.setup([
      "select",
      "prior",
      "previous",
      original.model,
      original.effort,
    ]),
    "Preference was not saved",
  );
  expect(fs.readFileSync(f.registry, "utf8")).toBe(bytes);
}, 15_000);

test("lost release after a verified enrollment does not report success or clear a stale owner", async () => {
  const f = fixture();
  await f.ok("init");
  await f.ok("prepare", "first");
  const a = f.slot("first");
  a.configure({ holdStatus: true });
  const running = f.launch([entry, "enroll", "personal", "first"]);
  expectStatus(await a.started(), a);
  // Replace only the synthetic marker. The registry write can still commit,
  // but the original owner must not unlink the other inode or report success.
  fs.renameSync(f.marker, join(f.root, "original-owner"));
  fs.writeFileSync(f.marker, "fixture-marker", { mode: 0o600, flag: "wx" });
  a.release();
  refused(await running.done, "release or persistence was not confirmed");
  expectQuiet(a.trace());
  expect(fs.readFileSync(f.marker, "utf8")).toBe("fixture-marker");
  refused(await f.setup(["list"]), "leftover marker");
  expect(fs.readFileSync(f.marker, "utf8")).toBe("fixture-marker");
  fs.unlinkSync(f.marker); // Offline fixture reconciliation only.
  expect(await f.ok("list")).toContain("personal  first  enabled  unset");
  expect(a.trace()).toHaveLength(1);
}, 20_000);

test("losing the broker during enrollment keeps custody fenced and publishes no association", async () => {
  const f = fixture();
  await f.ok("init");
  await f.ok("prepare", "first");
  const before = fs.readFileSync(f.registry, "utf8");
  const a = f.slot("first");
  a.configure({ holdStatus: true });
  const running = f.launch([entry, "enroll", "personal", "first"]);
  const started = await a.started();
  expectStatus(started, a);
  expect(groupPresent(started.pid!)).toBe(true);
  // The trace exposes just the broker for this isolated setup child.
  expect(started.parent).toBeGreaterThan(1);
  expect(started.parent).not.toBe(running.child.pid);
  process.kill(started.parent!, "SIGKILL");
  refused(await running.done, "release or persistence was not confirmed");
  expect(fs.existsSync(f.marker)).toBe(true);
  expect(fs.readFileSync(f.registry, "utf8")).toBe(before);
  refused(await f.setup(["list"]), "leftover marker");
  expect(a.trace()).toHaveLength(1);
}, 20_000);

// Only the synthetic child uses this composition. Separate processes give each
// open a fresh owner, Worker connection, SQLite connection and broker.
const pilotChild = `
import assert from "node:assert/strict";
import { join } from "node:path";
import { openPersistentAntigravityAccounts } from ${JSON.stringify(new URL("./persistentAccounts.ts", import.meta.url).href)};
import { closeDb } from ${JSON.stringify(new URL("../db/index.ts", import.meta.url).href)};
import { sessionStore } from ${JSON.stringify(new URL("../db/sessionStore.ts", import.meta.url).href)};
import { ensureInProcessWorker, inProcessWorkerEnginesForTests, inProcessWorkerEpochForTests, inProcessWorkerQuiescentForTests } from ${JSON.stringify(new URL("../workers/inProcessWorker.ts", import.meta.url).href)};
const { action, target, savedId } = JSON.parse(process.argv[1]);
const owner = openPersistentAntigravityAccounts({ cli: process.env.ANTIGRAVITY_CLI, profileRoot: join(process.env.DATA_DIR, "antigravity") });
let receipt;
try {
  const input = action === "inherited" ? Object.assign(Object.create({ sessionId: "irrelevant" }), target) : target;
  const { appId, adapter } = action === "resume" ? await owner.resumeConversation(savedId) : await owner.createConfiguredConversation(input);
  try {
    assert.equal(inProcessWorkerEnginesForTests(), 1);
    receipt = { appId, binding: sessionStore.readAntigravityBinding(appId) };
  } finally {
    await adapter.dispose();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try {
    assert.equal(inProcessWorkerEnginesForTests(), 0);
    if (inProcessWorkerEpochForTests() !== undefined) {
      const quiet = inProcessWorkerQuiescentForTests();
      ensureInProcessWorker().end("synthetic configured-open fixture complete");
      await quiet;
    }
  } finally {
    owner.close();
    closeDb();
  }
}
if (receipt) console.log(JSON.stringify(receipt));
`;

test("terminal preference drives exact intentional open; a separate resume still uses the saved pair and native id", async () => {
  const f = fixture();
  await f.ok("init");
  await f.ok("prepare", "first");
  const a = f.slot("first");
  a.configure();
  await f.ok("enroll", "personal", "first");
  const run = (action = "create", input = target, savedId?: string) =>
    f.launch([
      "--input-type=module",
      "-e",
      pilotChild,
      JSON.stringify({ action, target: input, savedId }),
    ]).done;
  const db = join(f.data, "app.sqlite3");
  const list = await f.ok("list");
  expect(list).toContain("unset");
  refused(await run(), "preference is unset");
  refused(await run("inherited"), "Invalid Antigravity engine open");
  refused(
    await run("create", { ...target, slotId: "wrong" }),
    "association is unavailable",
  );
  refused(
    await run("create", { ...target, ...changed }),
    "Invalid Antigravity engine open",
  );
  expect(a.trace()).toHaveLength(1);
  expect(fs.existsSync(db)).toBe(false);

  await f.ok("select", "personal", "first", original.model, original.effort);
  const rpc = (after: number) =>
    a
      .trace()
      .slice(after)
      .filter(({ method }) => method);
  const settingCalls = (rows: TraceRow[]) =>
    rows
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => [params?.configId, params?.value]);
  for (const missing of ["missingModel", "missingEffort"]) {
    const after = a.trace().length;
    a.configure({ acpPreference: original, [missing]: true });
    refused(await run(), "engine could not open");
    const messages = rpc(after);
    expect(messages.map(({ method }) => method)).toEqual([
      "initialize",
      "session/new",
      ...(missing === "missingEffort" ? ["session/set_config_option"] : []),
      "session/close",
    ]);
    expect(settingCalls(messages)).toEqual(
      missing === "missingEffort" ? [["model", original.model]] : [],
    );
    expect(fs.existsSync(db)).toBe(false);
    expectQuiet(a.trace().slice(after));
  }

  const nativeId = "original-native-id";
  const read = async (
    after: number,
    pair: typeof original | typeof changed,
    action = "create",
    id?: string,
  ) => {
    const result = await run(action, target, id);
    expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
    const events = a.trace().slice(after);
    expect(events.filter(({ argv }) => argv).map(({ argv }) => argv)).toEqual([
      ["login", "--status"],
      ["login", "--status"],
      ["acp", "--disable-telemetry", "--process-per-session"],
    ]);
    for (const row of events.slice(0, 2)) expectStatus(row, a);
    expect(events[2]).toMatchObject({
      home: a.home,
      cwd: a.workspace,
      env: ["HOME"],
    });
    const messages = rpc(after);
    expect(messages.map(({ method }) => method)).toEqual([
      "initialize",
      action === "resume" ? "session/resume" : "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/close",
    ]);
    if (action === "resume")
      expect(messages[1]?.params?.sessionId).toBe(nativeId);
    expect(settingCalls(messages)).toEqual([
      ["model", pair.model],
      ["thought_level", pair.effort],
    ]);
    expectQuiet(events);
    expect(fs.existsSync(f.marker)).toBe(false);
    return JSON.parse(result.stdout) as {
      appId: string;
      binding: Record<string, unknown>;
    };
  };
  a.configure({ acpPreference: original, nativeId, diskResume: true });
  const first = await read(a.trace().length, original);
  expect(first.binding).toMatchObject({ ...target, ...original, nativeId });
  expect(fs.existsSync(db)).toBe(true);

  const before = a.trace();
  await f.ok("select", "personal", "first", changed.model, changed.effort);
  expect(a.trace()).toEqual(before);
  expect(await read(before.length, original, "resume", first.appId)).toEqual(
    first,
  );
  a.configure({ acpPreference: changed, nativeId: "next-native-id" });
  const second = await read(a.trace().length, changed);
  expect(second.appId).not.toBe(first.appId);
  expect(second.binding).toMatchObject({
    ...target,
    ...changed,
    nativeId: "next-native-id",
  });

  const owner = acquire({ cli: f.cli, profileRoot: f.profileRoot });
  try {
    owner.disconnect("personal", "first");
  } finally {
    owner.close();
  }
  const disabled = a.trace();
  refused(await run(), "association is unavailable");
  refused(
    await run("resume", target, first.appId),
    "association is unavailable",
  );
  expect(a.trace()).toEqual(disabled);
}, 40_000);
