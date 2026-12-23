import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { addAbortListener } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { deferred } from "../test/deferred.ts";
import { createAntigravityAccounts } from "./accounts.ts";

type Slot = Parameters<
  ReturnType<typeof createAntigravityAccounts>["adopt"]
>[1];
type Exec = Parameters<Slot["exec"]>[0];
type Child = ChildProcessWithoutNullStreams;

// Standalone child with independent command, channel, and ACP expectations.
const peer = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
const config = JSON.parse(fs.readFileSync(path.join(home, 'fixture.json')));
const { id, workspace, email, initial } = config;
const argv = process.argv.slice(2);
const env = Object.keys(process.env);
const cwd = process.cwd();
const trace = (value) => fs.appendFileSync(path.join(home, 'trace'), JSON.stringify(value) + '\n');
trace({ argv, env, cwd });
assert.deepEqual(env, ['HOME']);
assert.equal(cwd, argv[0] === 'acp' ? workspace : home);
const marker = path.join(home, 'synthetic-state');
const active = () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') === 'on' : initial;
if (argv[0] === 'login') {
  if (argv[1] === '--status') {
    assert.deepEqual(argv, ['login', '--status']);
    if (active()) process.stdout.write('Signed in as ' + email + ' (Google OAuth).\n');
    else {
      process.stderr.write("Error: not signed in; run 'agy login' to sign in\n");
      process.exitCode = 1;
    }
  } else {
    assert.deepEqual(argv, ['login', '--no-browser']);
    assert.equal(active(), false);
    fs.writeFileSync(marker, 'on');
  }
  return;
}
assert.equal(active(), true);
if (argv[0] === 'logout') {
  assert.deepEqual(argv, ['logout']);
  fs.writeFileSync(marker, 'off');
  return;
}
if (argv[0] === 'usage') {
  assert.deepEqual(argv, ['usage', '--json']);
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: {
    groups: [{ name: 'Synthetic models', buckets: [{ id, window: 'weekly', remaining_fraction: 0.25 }] }],
  } } }));
  return;
}
assert.deepEqual(argv, ['acp', '--disable-telemetry', '--process-per-session']);
const sessionId = 'synthetic-' + id;
let prompt;
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const result = (id, value) => send({ id, result: value });
const select = (id, value) => ({ id, type: 'select', currentValue: value, options: [{ value }] });
const readline = require('node:readline').createInterface({ input: process.stdin });
readline.on('line', (raw) => {
  const msg = JSON.parse(raw);
  trace(msg.method);
  assert.equal(msg.jsonrpc, '2.0');
  switch (msg.method) {
    case 'initialize':
      if (config.failOpen) {
        process.stderr.write('synthetic-private-diagnostic');
        send({ id: msg.id, error: { code: -32099, message: 'synthetic-private-diagnostic' } });
        return;
      }
      result(msg.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
      return;
    case 'session/new':
    case 'session/resume':
      assert.deepEqual(msg.params, {
        cwd: workspace, mcpServers: [], _meta: { antigravity: { turnUsage: true } },
        ...(msg.method === 'session/resume' ? { sessionId } : {}),
      });
      result(msg.id, { sessionId, configOptions: [select('mode', 'default'), select('model', 'requested'), select('thought_level', 'low')] });
      return;
    case 'session/prompt':
      assert.equal(msg.params.sessionId, sessionId);
      prompt = msg.id;
      return;
    case 'session/cancel':
      assert.equal(msg.params.sessionId, sessionId);
      assert.ok(prompt);
      result(prompt, { stopReason: 'cancelled' });
      return;
    case 'session/close':
      assert.equal(msg.params.sessionId, sessionId);
      result(msg.id, {});
      return;
    default: assert.fail('Unexpected ACP call');
  }
});
`;

function rig() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agy-account-test-"));
  const cli = join(root, "peer.cjs");
  writeFileSync(cli, peer);
  const everyone: { child: Child; closed: Promise<boolean> }[] = [];
  function fixture(
    id: string,
    initial = true,
    email = `${id}@example.test`,
    failOpen = false,
  ) {
    const home = join(root, `${id}-home`);
    const workspace = join(root, `${id}-work`);
    mkdirSync(home);
    mkdirSync(workspace);
    writeFileSync(
      join(home, "fixture.json"),
      JSON.stringify({ id, workspace, email, initial, failOpen }),
    );
    const launches: typeof everyone = [];
    function start({
      file,
      args,
      cwd,
      env,
    }: Pick<Exec, "file" | "args" | "cwd" | "env">) {
      expect(file).toBe(cli);
      const child = spawn(process.execPath, [file, ...args], {
        cwd,
        env,
        stdio: "pipe",
      });
      const closed = new Promise<boolean>((done) => {
        child.on("error", () => undefined);
        child.once("close", () =>
          done(child.exitCode !== null || child.signalCode !== null),
        );
      });
      const entry = { child, closed };
      launches.push(entry);
      everyone.push(entry);
      return entry;
    }
    const slot = {
      isolationId: id,
      cli,
      home,
      workspace,
      launch: (command) => start(command).child,
      exec: async (command) => {
        const { child, closed } = start(command);
        const outputs = [child.stdout, child.stderr].map((pipe) => {
          let bytes = 0;
          const chunks: Buffer[] = [];
          pipe.on("data", (part: Buffer) => {
            bytes += part.length;
            if (bytes <= command.maxOutputBytes) chunks.push(part);
            else child.kill("SIGKILL");
          });
          return chunks;
        });
        const abort = addAbortListener(command.signal, () =>
          child.kill("SIGKILL"),
        );
        try {
          await closed;
          return {
            exitCode: child.exitCode,
            stdout: Buffer.concat(outputs[0]!),
            stderr: Buffer.concat(outputs[1]!),
          };
        } finally {
          abort[Symbol.dispose]();
        }
      },
      privateLogin: async (command) => {
        const { child, closed } = start(command);
        child.stdout.resume();
        child.stderr.resume();
        const abort = addAbortListener(command.signal, () =>
          child.kill("SIGKILL"),
        );
        try {
          await closed;
          return child.exitCode;
        } finally {
          abort[Symbol.dispose]();
        }
      },
      confirmQuiet: vi.fn<Slot["confirmQuiet"]>(async () => {
        const last = launches.at(-1);
        return last ? last.closed : false;
      }),
    } satisfies Slot;
    return {
      slot,
      launches,
      trace: () =>
        readFileSync(join(home, "trace"), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown),
    };
  }
  async function cleanup() {
    try {
      for (const { child } of everyone) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      }
      await Promise.all(everyone.map(({ closed }) => closed));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { fixture, everyone, cleanup };
}

const options = {
  model: "requested",
  effort: "low",
  deadlines: { setupMs: 2000, turnMs: 2000, controlMs: 1000, graceMs: 250 },
};
const statusArgv = ["login", "--status"];
const usageArgv = ["usage", "--json"];
const acpArgv = ["acp", "--disable-telemetry", "--process-per-session"];

function homeCommand(slot: Slot, argv: string[]) {
  return { argv, env: ["HOME"], cwd: slot.home };
}

function acpCommand(slot: Slot) {
  return { argv: acpArgv, env: ["HOME"], cwd: slot.workspace };
}

test("runs independent scripts for both generations, resumes only in its original generation, and rotates by private login", async () => {
  const r = rig();
  vi.stubEnv("GOOGLE_API_KEY", "synthetic-ambient-value");
  vi.stubEnv("XDG_CONFIG_HOME", "/not-the-isolated-home");
  try {
    const owner = createAntigravityAccounts();
    const a = r.fixture("alpha");
    const b = r.fixture("beta");
    const rotated = r.fixture("rotated", false, "alpha@example.test");
    const [va, vb] = await Promise.all([
      owner.adopt("a", a.slot),
      owner.adopt("b", b.slot),
    ]);
    const qa = await va.readQuota();
    expect(qa).toMatchObject({
      profileKey: va.profileKey,
      kind: "available",
      groups: [{ buckets: [{ id: "alpha", usedPercent: 75 }] }],
    });
    const inA = {
      ...options,
      cwd: b.slot.workspace,
      host: b.slot,
      env: { HOME: b.slot.home },
      deadlines: { ...options.deadlines },
    };
    const openingA = va.open(inA);
    inA.model = "mutated";
    inA.effort = "mutated";
    inA.deadlines.setupMs = 1;
    const [sa, qb] = await Promise.all([openingA, vb.readQuota()]);
    expect(qb).toMatchObject({
      profileKey: vb.profileKey,
      kind: "available",
      groups: [{ buckets: [{ id: "beta" }] }],
    });
    expect(sa.handle).toEqual({
      profileKey: qa.profileKey,
      sessionId: "synthetic-alpha",
    });
    expect(Object.isFrozen(sa.handle)).toBe(true);
    const before = b.launches.length;
    await expect(vb.open({ ...options, resume: sa.handle })).rejects.toThrow(
      "Invalid Antigravity resume binding.",
    );
    expect(b.launches).toHaveLength(before);
    const sb = await vb.open(options);
    expect(sb.handle).toEqual({
      profileKey: qb.profileKey,
      sessionId: "synthetic-beta",
    });
    await expect(va.readQuota()).rejects.toThrow(
      "Antigravity account is busy.",
    );
    const turn = sa.prompt("synthetic turn");
    turn.stop();
    await expect(turn.result).resolves.toEqual({ stopReason: "cancelled" });
    await expect(va.logout()).rejects.toThrow("Antigravity account is busy.");
    expect(() => va.disconnect()).toThrow("Antigravity account is busy.");
    await Promise.all([sa.dispose(), sb.dispose()]);

    const handle = { ...sa.handle };
    const cold = va.open({ ...options, resume: handle });
    Object.assign(handle, sb.handle);
    const resumed = await cold;
    expect(resumed.handle).toEqual(sa.handle);
    await resumed.dispose();
    const successor = await owner.login("a", rotated.slot);
    expect(successor.profileKey).not.toBe(va.profileKey);
    const rotationCount = rotated.launches.length;
    await expect(
      successor.open({ ...options, resume: sa.handle }),
    ).rejects.toThrow("Invalid Antigravity resume binding.");
    expect(rotated.launches).toHaveLength(rotationCount);
    await expect(va.status()).rejects.toThrow(
      "Antigravity account view is retired.",
    );
    await successor.logout();
    expect(rotated.trace()).toEqual([
      homeCommand(rotated.slot, statusArgv),
      homeCommand(rotated.slot, ["login", "--no-browser"]),
      homeCommand(rotated.slot, statusArgv),
      homeCommand(rotated.slot, statusArgv),
      homeCommand(rotated.slot, ["logout"]),
      homeCommand(rotated.slot, statusArgv),
    ]);
    expect(a.trace()).toEqual([
      homeCommand(a.slot, statusArgv),
      homeCommand(a.slot, statusArgv),
      homeCommand(a.slot, usageArgv),
      homeCommand(a.slot, statusArgv),
      acpCommand(a.slot),
      "initialize",
      "session/new",
      "session/prompt",
      "session/cancel",
      "session/close",
      homeCommand(a.slot, statusArgv),
      acpCommand(a.slot),
      "initialize",
      "session/resume",
      "session/close",
    ]);
    expect(b.trace()).toEqual([
      homeCommand(b.slot, statusArgv),
      homeCommand(b.slot, statusArgv),
      homeCommand(b.slot, usageArgv),
      homeCommand(b.slot, statusArgv),
      acpCommand(b.slot),
      "initialize",
      "session/new",
      "session/close",
    ]);
    expect(r.everyone.map(({ child }) => child.exitCode)).toEqual([
      ...Array<number>(12).fill(0),
      1,
      0,
      0,
      0,
      0,
      1,
    ]);
  } finally {
    vi.unstubAllEnvs();
    await r.cleanup();
  }
});

test("waits for the host after failed ACP setup and disposal; double-dispose cannot release a later call", async () => {
  const r = rig();
  try {
    const owner = createAntigravityAccounts();
    const a = r.fixture("a", true, "account@example.test", true);
    const b = r.fixture("b");
    const [va, vb] = await Promise.all([
      owner.adopt("a", a.slot),
      owner.adopt("b", b.slot),
    ]);
    const failed = deferred<boolean>();
    const failedStart = deferred<void>();
    a.slot.confirmQuiet
      .mockImplementationOnce(async () => a.launches.at(-1)!.closed)
      .mockImplementationOnce(async () => {
        expect(await a.launches.at(-1)!.closed).toBe(true);
        failedStart.resolve();
        return failed.promise;
      });
    const opening = va.open(options).catch((error: unknown) => error);
    await failedStart.promise;
    await expect(va.status()).rejects.toThrow("Antigravity account is busy.");
    await expect(vb.status()).resolves.toBe("connected");
    failed.resolve(true);
    const error = await opening;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "Antigravity ACP request failed." });
    await expect(va.status()).resolves.toBe("connected");

    const session = await vb.open(options);
    const disposing = deferred<boolean>();
    const disposalStart = deferred<void>();
    b.slot.confirmQuiet.mockImplementationOnce(async () => {
      expect(await b.launches.at(-1)!.closed).toBe(true);
      disposalStart.resolve();
      return disposing.promise;
    });
    const first = session.dispose();
    await disposalStart.promise;
    expect(session.dispose()).toBe(first);
    await expect(vb.readQuota()).rejects.toThrow(
      "Antigravity account is busy.",
    );
    disposing.resolve(true);
    await first;

    const checking = deferred<boolean>();
    const checkStart = deferred<void>();
    b.slot.confirmQuiet.mockImplementationOnce(() => {
      checkStart.resolve();
      return checking.promise;
    });
    const status = vb.status();
    await checkStart.promise;
    await session.dispose();
    await expect(vb.logout()).rejects.toThrow("Antigravity account is busy.");
    checking.resolve(false);
    await expect(status).rejects.toThrow(
      "Antigravity slot cleanup was not confirmed.",
    );
    await expect(vb.status()).rejects.toThrow(
      "Antigravity account view is retired.",
    );
    await expect(va.status()).resolves.toBe("connected");
  } finally {
    await r.cleanup();
  }
});
