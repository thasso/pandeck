import { ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isatty } from "node:tty";
import { expect, test, type TestContext, vi } from "vitest";
import type { AccountSlot } from "./accountHost.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createLocalAntigravityHost } from "./localHost.ts";
import { antigravityCommand, bindAntigravityProfile } from "./profile.ts";

vi.mock("node:child_process", async (load) => {
  const childProcess = await load<typeof import("node:child_process")>();
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) };
});

vi.mock("node:tty", async (load) => {
  const tty = await load<typeof import("node:tty")>();
  return { ...tty, isatty: vi.fn(tty.isatty) };
});

// Standalone executable with synthetic evidence only. The existing account
// process tests cover the full protocol; this peer keeps the host checks small.
const fake = String.raw`
const fs = require('node:fs');
const { join } = require('node:path');
const home = process.env.HOME;
const argv = process.argv.slice(2);
const [verb, flag] = argv;
const file = (name) => join(home, name);
const config = JSON.parse(fs.readFileSync(file('config.json')));
const { id, remaining, behavior } = config;
const mark = file('signed-in');
fs.appendFileSync(file('trace'), JSON.stringify({ argv, cwd: process.cwd(), env: Object.keys(process.env) }) + '\n');
function ready(member) {
  fs.writeFileSync(file('receipt-tmp'), JSON.stringify({ leader: process.pid, member }));
  fs.renameSync(file('receipt-tmp'), file('receipt'));
}
function park() {
  process.on('SIGTERM', () => {});
  setTimeout(() => process.exit(71), 8_000);
}
async function startMember() {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const member = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(72), 8000); process.send(true)'], {
    env: { HOME: home }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await once(member, 'message');
  ready(member.pid);
  member.disconnect();
  member.unref();
}
async function main() {
  if (verb === 'login' && flag === '--status') {
    if (behavior === 'malformed') fs.writeSync(1, 'synthetic-private-diagnostic');
    else if (fs.existsSync(mark)) fs.writeSync(1, 'Signed in as ' + id + '@example.test (Google OAuth).\n');
    else {
      fs.writeSync(2, "Error: not signed in; run 'agy login' to sign in\n");
      process.exitCode = 1;
    }
  } else if (verb === 'login' && flag === '--no-browser') {
    if (fs.readFileSync(0, 'utf8') !== 'synthetic-terminal-input\n') process.exit(73);
    fs.writeSync(1, 'synthetic-terminal-output\n');
    fs.writeSync(2, 'synthetic-terminal-stderr\n');
    fs.writeFileSync(mark, 'on');
  } else if (verb === 'logout') {
    fs.unlinkSync(mark);
  } else if (verb === 'usage') {
    if (fs.readSync(0, Buffer.alloc(1)) !== 0) process.exit(74);
    if (behavior === 'park' || behavior === 'early-close') {
      if (behavior === 'early-close') for (const fd of [0, 1, 2]) fs.closeSync(fd);
      park();
      ready();
      return;
    }
    if (behavior === 'usage-member') await startMember();
    const response = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: {
      groups: [{ name: 'Synthetic', buckets: [{ id, window: 'weekly', remaining_fraction: remaining }] }],
    } } });
    const cap = 1024 * 1024;
    if (['at-cap', 'stdout-over', 'stderr-over'].includes(behavior)) {
      fs.writeSync(1, response.padEnd(cap, ' '));
      fs.writeSync(2, Buffer.alloc(cap, 0x78));
      if (behavior !== 'at-cap') {
        park();
        ready();
        fs.writeSync(behavior === 'stdout-over' ? 1 : 2, '!');
      }
    } else fs.writeSync(1, response);
  } else if (verb === 'acp') {
    if (behavior === 'acp-member' || behavior === 'acp-fail') await startMember();
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const select = (id, value) => ({ id, type: 'select', currentValue: value, options: [{ value }] });
    lines.on('line', (raw) => {
      const msg = JSON.parse(raw);
      fs.appendFileSync(file('trace'), JSON.stringify(msg.method) + '\n');
      let result;
      if (msg.method === 'initialize') {
        if (behavior === 'acp-fail') {
          fs.writeSync(2, 'synthetic-private-diagnostic');
          fs.writeSync(1, 'synthetic-invalid-frame\n');
          return;
        }
        result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } };
      } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
        result = { sessionId: 'session-' + id, configOptions: [select('mode', 'default'), select('model', 'requested'), select('thought_level', 'low')] };
      } else if (msg.method === 'session/close') result = {};
      else process.exit(75);
      fs.writeSync(1, JSON.stringify({ id: msg.id, jsonrpc: '2.0', result }) + '\n');
    });
  } else process.exit(76);
}
void main();
`;

const statusArgv = ["login", "--status"];
const usageArgv = ["usage", "--json"];
const acpArgv = ["acp", "--disable-telemetry", "--process-per-session"];
const openOptions = {
  model: "requested",
  effort: "low",
  deadlines: { setupMs: 2000, controlMs: 1000, graceMs: 250 },
};
const quietLimits = () => ({
  signal: new AbortController().signal,
  timeoutMs: 4000,
});

function rig(onTestFinished: TestContext["onTestFinished"]) {
  // Deliberately keep any TMPDIR alias in the inputs to the host factory.
  const root = mkdtempSync(join(tmpdir(), "agy-local-fixture-"));
  const cli = join(root, "agy-fixture");
  writeFileSync(cli, `#!${realpathSync(process.execPath)}\n${fake}`, {
    mode: 0o700,
  });
  const profileRoot = join(root, "profiles");
  mkdirSync(profileRoot, { mode: 0o700 });
  const slots: AccountSlot[] = [];
  const host = (operatorTerminal?: () => number | undefined) =>
    createLocalAntigravityHost({
      cli,
      profileRoot,
      ...(operatorTerminal ? { operatorTerminal } : {}),
    });
  const local = host();
  function fixture(id: string, initial = true, adapter = local) {
    const slot = adapter.createSlot(id);
    slots.push(slot);
    const signIn = join(slot.home, "signed-in");
    if (initial) writeFileSync(signIn, "on");
    function configure(behavior?: string, remaining = 0.25) {
      writeFileSync(
        join(slot.home, "config.json"),
        JSON.stringify({ id, behavior, remaining }),
      );
    }
    configure();
    const trace = () =>
      readFileSync(join(slot.home, "trace"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
    const receipt = join(slot.home, "receipt");
    return { slot, signIn, configure, trace, receipt };
  }
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      await Promise.all(slots.map((slot) => slot.confirmQuiet(quietLimits())));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, profileRoot, cli, local, host, fixture };
}

function invocation(slot: AccountSlot, argv: string[]) {
  return {
    argv,
    env: ["HOME"],
    cwd: argv[0] === "acp" ? slot.workspace : slot.home,
  };
}

function statusSpec(slot: AccountSlot, signal = new AbortController().signal) {
  return {
    ...antigravityCommand(slot.cli, slot.home, slot.home, ...statusArgv),
    signal,
    timeoutMs: 2000,
    maxOutputBytes: 32 * 1024,
  };
}

async function ready(path: string) {
  const until = performance.now() + 3000;
  while (!existsSync(path)) {
    if (performance.now() >= until)
      throw new Error("Missing synthetic child receipt.");
    await delay(10);
  }
  return JSON.parse(readFileSync(path, "utf8")) as {
    leader: number;
    member?: number;
  };
}

function groupPresent(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function expectQuota(
  view: { profileKey: string },
  id: string,
  usedPercent: number,
) {
  return {
    profileKey: view.profileKey,
    kind: "available",
    groups: [{ buckets: [{ id, usedPercent }] }],
  };
}

test("isolates explicit local profiles, runs fixed commands, and adopts saved state in a new generation", async ({
  onTestFinished,
}) => {
  const { local, fixture, host } = rig(onTestFinished);
  vi.stubEnv("GOOGLE_API_KEY", "synthetic-ambient-value");
  vi.stubEnv("XDG_CONFIG_HOME", "synthetic-ambient-path");
  vi.stubEnv("NODE_V8_COVERAGE", "synthetic-must-not-be-inherited");
  const a = fixture("alpha");
  const b = fixture("beta");
  b.configure(undefined, 0.5);
  const owner = createAntigravityAccounts();
  const [aView, bView] = await Promise.all([
    owner.adopt("a", a.slot),
    owner.adopt("b", b.slot),
  ]);
  expect(a.slot.home).not.toBe(b.slot.home);
  expect(a.slot.workspace).not.toBe(b.slot.workspace);
  expect(aView.profileKey).not.toBe(bView.profileKey);
  expect(a.slot.home).toBe(realpathSync(a.slot.home));
  for (const dir of [a.slot.home, a.slot.workspace, join(a.slot.home, "..")])
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  const [aQuota, bQuota] = await Promise.all([
    aView.readQuota(),
    bView.readQuota(),
  ]);
  expect(aQuota).toMatchObject(expectQuota(aView, "alpha", 75));
  expect(bQuota).toMatchObject(expectQuota(bView, "beta", 50));
  const session = await aView.open(openOptions);
  await session.dispose();
  const resumed = await aView.open({ ...openOptions, resume: session.handle });
  expect(resumed.handle).toEqual(session.handle);
  await resumed.dispose();
  aView.disconnect();
  expect(await a.slot.confirmQuiet(quietLimits())).toBe(true);
  expect(() => local.adoptSlot("alpha")).toThrow("already issued");
  const successor = host();
  expect(() => successor.createSlot("alpha")).toThrow("slot directories");
  expect(() => successor.adoptSlot("alpha")).toThrow("already issued");
  expect(readFileSync(a.signIn, "utf8")).toBe("on");
  await bView.logout();
  expect(existsSync(b.signIn)).toBe(false);
  // Restart is explicit, after both profiles on the first host are quiet.
  const recovered = host().adoptSlot("alpha");
  const next = await createAntigravityAccounts().adopt("a", recovered);
  expect(next.profileKey).not.toBe(aView.profileKey);
  await expect(
    next.open({ ...openOptions, resume: session.handle }),
  ).rejects.toThrow("Invalid Antigravity resume binding.");
  expect(a.trace()).toEqual([
    invocation(a.slot, statusArgv),
    invocation(a.slot, statusArgv),
    invocation(a.slot, usageArgv),
    invocation(a.slot, statusArgv),
    invocation(a.slot, acpArgv),
    "initialize",
    "session/new",
    "session/close",
    invocation(a.slot, statusArgv),
    invocation(a.slot, acpArgv),
    "initialize",
    "session/resume",
    "session/close",
    invocation(a.slot, statusArgv),
  ]);
  expect(b.trace()).toEqual([
    invocation(b.slot, statusArgv),
    invocation(b.slot, statusArgv),
    invocation(b.slot, usageArgv),
    invocation(b.slot, statusArgv),
    invocation(b.slot, ["logout"]),
    invocation(b.slot, statusArgv),
  ]);
});

test("rejects unsafe names, symlink substitution, non-private directories, and invalid executables", ({
  onTestFinished,
}) => {
  const { root, local, host, profileRoot, cli } = rig(onTestFinished);
  for (const id of [
    "",
    ".",
    "..",
    "./valid",
    "a/b",
    "a\\b",
    "UPPER",
    "a@b.test",
    "a\n",
    "/absolute",
  ]) {
    expect(() => local.createSlot(id)).toThrow("local slot ID");
  }
  expect(() => local.adoptSlot("missing")).toThrow("slot directories");
  expect(() => local.createSlot("missing")).toThrow("already issued");
  const other = join(root, "other");
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, join(profileRoot, "link"));
  expect(() => local.adoptSlot("link")).toThrow("slot directories");
  for (const leaf of ["home", "work"]) {
    const slot = local.createSlot(`linked-${leaf}`);
    const path = leaf === "home" ? slot.home : slot.workspace;
    rmdirSync(path);
    symlinkSync(other, path);
    expect(() => host().adoptSlot(slot.isolationId)).toThrow(
      "slot directories",
    );
  }
  const loose = local.createSlot("loose");
  chmodSync(loose.home, 0o755);
  expect(() => host().adoptSlot("loose")).toThrow("slot directories");
  const nested = join(profileRoot, "nested-cli");
  writeFileSync(nested, fake, { mode: 0o700 });
  const alias = join(root, "alias");
  symlinkSync(nested, alias);
  const inert = join(root, "inert");
  writeFileSync(inert, fake, { mode: 0o600 });
  for (const path of [
    nested,
    alias,
    inert,
    other,
    join(root, "missing"),
    "relative-cli",
  ])
    expect(() =>
      createLocalAntigravityHost({ cli: path, profileRoot }),
    ).toThrow("Invalid Antigravity local CLI or profile root.");
  expect(() =>
    createLocalAntigravityHost({ cli, profileRoot: "relative-root" }),
  ).toThrow("Invalid Antigravity local CLI or profile root.");
});

test("reports signed-out, malformed, and missing-child failures without leaking receipts", async ({
  onTestFinished,
}) => {
  const { fixture, cli } = rig(onTestFinished);
  const a = fixture("alpha", false);
  const owner = createAntigravityAccounts();
  const receipt = await a.slot.exec(statusSpec(a.slot));
  expect(receipt).toEqual({
    exitCode: 1,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from("Error: not signed in; run 'agy login' to sign in\n"),
  });
  await expect(owner.adopt("a", a.slot)).rejects.toThrow(
    /^Antigravity account is signed out\.$/,
  );
  const b = fixture("beta");
  b.configure("malformed");
  await expect(owner.adopt("b", b.slot)).rejects.toThrow(
    /^Antigravity login status is unavailable\.$/,
  );
  const c = fixture("gamma");
  chmodSync(cli, 0o600);
  await expect(owner.adopt("c", c.slot)).rejects.toThrow(
    /^Antigravity login status is unavailable\.$/,
  );
  expect(await c.slot.confirmQuiet(quietLimits())).toBe(true);
  chmodSync(cli, 0o700);
  await expect(c.slot.exec(statusSpec(c.slot))).resolves.toMatchObject({
    exitCode: 0,
  });
  await expect(
    c.slot.exec(statusSpec(c.slot, AbortSignal.abort())),
  ).rejects.toThrow("was aborted");
  expect(c.trace()).toEqual([invocation(c.slot, statusArgv)]);
});

test.for(["capture", "ACP"])(
  "%s spawn failure without PID or pipes is quiet and does not fence the slot",
  async (mode, { onTestFinished }) => {
    const { slot } = rig(onTestFinished).fixture("alpha");
    const profile = bindAntigravityProfile({
      profileKey: "synthetic-key",
      home: slot.home,
      cli: slot.cli,
    });
    const open = () =>
      profile.open({ ...openOptions, cwd: slot.workspace }, slot.launch);
    // Node returns before assigning pid/stdio on EMFILE. The only events
    // are the asynchronous spawn error and then close, not exit.
    const partial = new ChildProcess();
    const closed = new Promise<void>((resolve) =>
      partial.once("close", resolve),
    );
    vi.mocked(spawn).mockImplementationOnce(() => {
      process.nextTick(() => {
        partial.emit(
          "error",
          Object.assign(new Error("synthetic-private-diagnostic"), {
            code: "EMFILE",
          }),
        );
        partial.emit("close", -24, null);
      });
      return partial;
    });
    if (mode === "capture") {
      await expect(slot.exec(statusSpec(slot))).rejects.toThrow(
        /^Antigravity local child could not be launched\.$/,
      );
    } else {
      await expect(open()).rejects.toThrow(
        /^Antigravity ACP child could not be launched\.$/,
      );
    }
    await closed;
    expect(await slot.confirmQuiet(quietLimits())).toBe(true);
    if (mode === "capture") {
      await expect(slot.exec(statusSpec(slot))).resolves.toMatchObject({
        exitCode: 0,
      });
    } else {
      const session = await open();
      await session.dispose();
    }
    expect(await slot.confirmQuiet(quietLimits())).toBe(true);
  },
);

test("captures both pipes at the cap and rejects a plausible quota prefix followed by overflow on either pipe", async ({
  onTestFinished,
}) => {
  const a = rig(onTestFinished).fixture("alpha");
  const view = await createAntigravityAccounts().adopt("a", a.slot);
  a.configure("at-cap");
  await expect(view.readQuota()).resolves.toMatchObject(
    expectQuota(view, "alpha", 75),
  );
  for (const behavior of ["stdout-over", "stderr-over"]) {
    a.configure(behavior);
    await expect(view.readQuota()).rejects.toThrow(
      /^Antigravity quota command failed\.$/,
    );
    const { leader } = await ready(a.receipt);
    expect(groupPresent(leader)).toBe(false);
    expect(await a.slot.confirmQuiet(quietLimits())).toBe(true);
    rmSync(a.receipt);
  }
  a.configure();
  await expect(view.status()).resolves.toBe("connected");
});

test("requires an explicit terminal and routes all three login descriptors directly", async ({
  onTestFinished,
}) => {
  const { root, host, fixture } = rig(onTestFinished);
  const owner = createAntigravityAccounts();
  const headless = fixture("headless", false);
  await expect(owner.login("headless", headless.slot)).rejects.toThrow(
    /^Antigravity private login failed\.$/,
  );
  expect(headless.trace()).toEqual([invocation(headless.slot, statusArgv)]);
  const terminal = join(root, "synthetic-terminal");
  writeFileSync(terminal, "synthetic-terminal-input\n");
  const fd = openSync(terminal, "r+");
  try {
    const local = host(() => fd);
    const nonterminal = fixture("nonterminal", false, local);
    await expect(owner.login("nonterminal", nonterminal.slot)).rejects.toThrow(
      /^Antigravity private login failed\.$/,
    );
    expect(nonterminal.trace()).toEqual([
      invocation(nonterminal.slot, statusArgv),
    ]);
    // Only the TTY predicate is stubbed. Node spawns the real executable with
    // this fixture descriptor, and the child reads/writes it on all three fds.
    vi.mocked(isatty).mockImplementationOnce((candidate) => candidate === fd);
    const a = fixture("alpha", false, local);
    const view = await owner.login("a", a.slot);
    expect(a.trace()).toEqual([
      invocation(a.slot, statusArgv),
      invocation(a.slot, ["login", "--no-browser"]),
      invocation(a.slot, statusArgv),
    ]);
    expect(fstatSync(fd).isFile()).toBe(true);
    expect(readFileSync(terminal, "utf8")).toBe(
      "synthetic-terminal-input\nsynthetic-terminal-output\nsynthetic-terminal-stderr\n",
    );
    await expect(view.status()).resolves.toBe("connected");
  } finally {
    closeSync(fd);
  }
});

test("waits for exit despite early EOF, stops on abort and timeout, and leaves another profile running", async ({
  onTestFinished,
}) => {
  const { fixture } = rig(onTestFinished);
  const a = fixture("alpha");
  const b = fixture("beta");
  b.configure("acp-member");
  const owner = createAntigravityAccounts();
  const [aView, bView] = await Promise.all([
    owner.adopt("a", a.slot),
    owner.adopt("b", b.slot),
  ]);
  const bSession = await bView.open(openOptions);
  const other = await ready(b.receipt);
  expect(other.member).toBeGreaterThan(0);
  a.configure("early-close");
  const controller = new AbortController();
  const [, abortReceipt] = await Promise.all([
    expect(aView.readQuota({ signal: controller.signal })).rejects.toThrow(
      /^Antigravity quota read was aborted\.$/,
    ),
    ready(a.receipt).then(async (receipt) => {
      expect(groupPresent(receipt.leader)).toBe(true);
      await expect(aView.status()).rejects.toThrow("account is busy");
      controller.abort("synthetic-private-reason");
      return receipt;
    }),
  ]);
  expect(groupPresent(abortReceipt.leader)).toBe(false);
  rmSync(a.receipt);
  a.configure("park");
  const [, timeoutReceipt] = await Promise.all([
    expect(aView.readQuota({ timeoutMs: 1000 })).rejects.toThrow(
      /^Antigravity quota read timed out\.$/,
    ),
    ready(a.receipt),
  ]);
  expect(groupPresent(timeoutReceipt.leader)).toBe(false);
  expect(groupPresent(other.leader)).toBe(true);
  await bSession.dispose();
  expect(groupPresent(other.leader)).toBe(false);
  a.configure();
  await expect(aView.status()).resolves.toBe("connected");
});

test("cleans up group members holding capture pipes and after failed ACP setup", async ({
  onTestFinished,
}) => {
  const a = rig(onTestFinished).fixture("alpha");
  const view = await createAntigravityAccounts().adopt("a", a.slot);
  a.configure("usage-member");
  await expect(view.readQuota({ timeoutMs: 2500 })).resolves.toMatchObject(
    expectQuota(view, "alpha", 75),
  );
  const usage = await ready(a.receipt);
  expect(usage.member).toBeGreaterThan(0);
  expect(groupPresent(usage.leader)).toBe(false);
  rmSync(a.receipt);
  a.configure("acp-fail");
  await expect(view.open(openOptions)).rejects.toThrow(
    /^Malformed Antigravity ACP message\.$/,
  );
  const failed = await ready(a.receipt);
  expect(failed.member).toBeGreaterThan(0);
  expect(groupPresent(failed.leader)).toBe(false);
  a.configure();
  await expect(view.status()).resolves.toBe("connected");
});

test("an uncertain cleanup retires the view and permanently fences the local slot", async ({
  onTestFinished,
}) => {
  const a = rig(onTestFinished).fixture("alpha");
  const view = await createAntigravityAccounts().adopt("a", a.slot);
  a.configure("park");
  const controller = new AbortController();
  const kill = process.kill;
  try {
    const [, { leader }] = await Promise.all([
      expect(view.readQuota({ signal: controller.signal })).rejects.toThrow(
        /^Antigravity slot cleanup was not confirmed\.$/,
      ),
      ready(a.receipt).then((receipt) => {
        vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
          if (pid !== -receipt.leader) return kill(pid, signal);
          // Real signals end the fixture, but the host cannot confirm them.
          if (signal !== 0) kill(pid, signal);
          throw Object.assign(new Error("synthetic-private-error"), {
            code: "EPERM",
          });
        });
        controller.abort();
        return receipt;
      }),
    ]);
    expect(() => kill(-leader, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  } finally {
    vi.restoreAllMocks();
  }
  await expect(view.status()).rejects.toThrow("account view is retired");
  expect(await a.slot.confirmQuiet(quietLimits())).toBe(false);
  await expect(a.slot.exec(statusSpec(a.slot))).rejects.toThrow(
    /^Antigravity local slot is not quiet\.$/,
  );
  expect(a.trace()).toEqual([
    invocation(a.slot, statusArgv),
    invocation(a.slot, statusArgv),
    invocation(a.slot, usageArgv),
  ]);
});
