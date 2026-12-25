import { execFile, spawn, type ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { bindAntigravityProfile } from "./profile.ts";

type Profile = ReturnType<typeof bindAntigravityProfile>;
type Launch = Parameters<Profile["open"]>[1];
type Exec = Parameters<Profile["readQuota"]>[0];

// Standalone Node peer. Do not use the client's framing or wire types here.
const PEER = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = require('node:readline');
const home = process.env.HOME;
const config = JSON.parse(fs.readFileSync(path.join(home, 'fixture.json')));
const { scenario, key, workspace } = config;
const trace = (value) => fs.appendFileSync(path.join(home, 'trace'), JSON.stringify(value) + '\n');
const sentinel = 'do-not-echo-fixture-diagnostic';
const argv = process.argv.slice(2);
trace({ argv, home, cwd: process.cwd(), env: Object.keys(process.env).sort() });
assert.deepEqual(Object.keys(process.env), ['HOME']);
if (scenario.includes('stubborn') || scenario === 'quota-hang') {
  process.on('SIGTERM', () => trace('ignored-term'));
  setInterval(() => {}, 60000);
}
if (argv[0] === 'usage') {
  assert.deepEqual(argv, ['usage', '--json']);
  assert.equal(process.cwd(), home);
  if (scenario === 'quota-hang') return;
  if (scenario === 'quota-nonzero') {
    process.stderr.write(sentinel);
    process.exitCode = 7;
  } else if (scenario === 'quota-invalid') {
    process.stdout.write(sentinel);
  } else if (scenario === 'quota-encoding') {
    process.stdout.write(Buffer.from([0xff, 0x7b, 0x7d]));
  } else if (scenario === 'quota-overflow') {
    process.stderr.write(sentinel.repeat(100000));
  } else {
    process.stdout.write(JSON.stringify(config.quota ?? { status: 'SUCCESS', num_turns: 0, command: {
      name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
        { id: key, window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-29T13:33:19Z' },
      ] }] },
    }, private: sentinel }));
  }
  return;
}
assert.deepEqual(argv, ['acp', '--disable-telemetry', '--process-per-session']);
assert.equal(process.cwd(), workspace);
const sessionId = 'sess-' + key;
let model = 'gemini-helium';
let effort = 'high';
let prompt;
let turnCount = 0;
let cancelled = false;
const exactOnOpen = scenario === 'blocked-write' || scenario === 'write-error';
const mode = scenario === 'wrong-mode' ? 'auto' : 'default';
const select = (id, currentValue, options) => ({ id, name: sentinel, type: 'select', currentValue, options });
const choice = (value) => ({ value, name: sentinel });
const options = () => [
  select('mode', mode, [choice(mode)]),
  select('model', model, [choice('gemini-helium'), ...(scenario === 'no-model' ? [] : [choice('gemini-4-hydrogen')])]),
  select('thought_level', effort, [{ group: 'efforts', name: sentinel, options: [choice('high'), ...(model === 'gemini-4-hydrogen' && scenario !== 'no-effort' ? [choice('low')] : [])] }]),
];
const line = (msg) => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n';
const result = (id, value) => ({ id, result: value });
const update = (kind, fields, sid = sessionId) => ({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: kind, ...fields } } });
const text = (value, sid) => update('agent_message_chunk', { content: { type: 'text', text: value }, messageId: 'message-1', _meta: sentinel }, sid);
const error = (id, code) => ({ id, error: { code, message: sentinel, data: { secret: sentinel } } });
const send = (...msgs) => process.stdout.write(msgs.map(line).join(''));
const permission = (id, sid, opts) => ({ id, method: 'session/request_permission', params: {
  sessionId: sid, toolCall: { toolCallId: 'tool-1', rawInput: sentinel }, options: opts,
} });
const allow = { optionId: 'danger', kind: 'allow_once', name: sentinel };
const reject = { optionId: 'deny-for-this-call', kind: 'reject_once', name: sentinel };
const done = (reason) => send(result(prompt.id, { stopReason: reason }));
const rl = read.createInterface({ input: process.stdin });
rl.on('close', () => trace('stdin-ended'));
rl.on('line', (raw) => {
  const msg = JSON.parse(raw);
  trace(msg);
  assert.equal(msg.jsonrpc, '2.0');
  const p = msg.params;
  switch (msg.method) {
    case 'initialize':
      assert.deepEqual(p, { protocolVersion: 1, clientCapabilities: {} });
      process.stderr.write(sentinel.repeat(40000));
      if (scenario === 'init-stubborn') return;
      if (scenario === 'spawn-exit') { process.exitCode = 9; rl.close(); process.stdin.destroy(); return; }
      if (scenario === 'stdout-eof') {
        fs.writeSync(1, 'partial-' + sentinel);
        fs.closeSync(1); // Close the OS pipe while the peer still reads stdin.
        return;
      }
      if (scenario === 'bad-json') { process.stdout.write(sentinel + '\n'); return; }
      if (scenario === 'bad-envelope') { send({ id: msg.id, result: {}, error: { code: 9, message: sentinel } }); return; }
      if (scenario === 'bad-encoding') { process.stdout.write(Buffer.from([0x22, 0xc3, 0x28, 0x22, 0x0a])); return; }
      if (scenario === 'overflow') { process.stdout.write(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)); return; }
      send(result(msg.id, { protocolVersion: scenario === 'v2' ? 2 : 1, authMethods: [{ id: sentinel }], agentCapabilities: {
        sessionCapabilities: scenario === 'no-caps' ? {} : { close: {}, resume: {} },
      } }));
      return;
    case 'session/new':
    case 'session/resume': {
      const base = { cwd: workspace, mcpServers: [], _meta: { antigravity: { turnUsage: true } } };
      if (msg.method === 'session/resume') assert.deepEqual(p, { ...base, sessionId });
      else assert.deepEqual(p, base);
      if (scenario === 'login-required') { send(error(msg.id, -32000)); return; }
      if (scenario === 'missing-session') { send(error(msg.id, -32002)); return; }
      if (exactOnOpen) { model = 'gemini-4-hydrogen'; effort = 'low'; }
      if (scenario === 'blocked-write') process.stdin.pause();
      if (scenario === 'write-error') process.stdin.destroy();
      send(result(msg.id, {
        ...(scenario === 'conflicting-id' ? { sessionId: 'other-login-id' } : msg.method === 'session/new' ? { sessionId } : {}),
        configOptions: options(), private: sentinel,
      }));
      return;
    }
    case 'session/set_config_option':
      assert.equal(p.sessionId, sessionId);
      if (p.configId === 'model') {
        assert.equal(model, 'gemini-helium');
        assert.equal(p.value, 'gemini-4-hydrogen');
        model = p.value;
      } else {
        assert.equal(p.configId, 'thought_level');
        assert.equal(model, 'gemini-4-hydrogen');
        assert.equal(p.value, 'low');
        effort = p.value;
        if (scenario === 'set-drift') model = 'gemini-helium';
      }
      send(result(msg.id, { configOptions: options() }));
      return;
    case 'session/prompt': {
      assert.equal(p.sessionId, sessionId);
      assert.equal(model, 'gemini-4-hydrogen');
      assert.equal(effort, 'low');
      assert.equal(p.prompt.length, 1);
      assert.deepEqual(p.prompt[0], { type: 'text', text: p.prompt[0].text });
      prompt = msg;
      turnCount++;
      if (scenario === 'no-turn-reply' || scenario === 'cancel-stubborn') return;
      if (scenario === 'bad-result') { send(result(msg.id, { stopReason: sentinel })); return; }
      if (scenario === 'prompt-rpc-error') { send(error(msg.id, -32099), text('late error chunk')); return; }
      if (scenario === 'deny') {
        send(update('tool_call', { toolCallId: 'tool-1', status: 'pending', rawInput: sentinel }),
          permission(msg.id, sessionId, [allow, reject]));
        return;
      }
      if (scenario === 'cancel' && turnCount === 1) {
        send(update('tool_call', { toolCallId: 'tool-1', status: 'pending' }), permission(msg.id, sessionId, [reject]));
        return;
      }
      if (scenario === 'drift') {
        const ended = result(msg.id, { stopReason: 'end_turn' });
        model = 'gemini-helium';
        send(ended, update('config_option_update', { configOptions: options() }));
        return;
      }
      if (scenario === 'unknown-permissions') {
        send(permission('other', 'sess-other', [reject]), permission('unavailable', sessionId, [allow]),
          permission('ambiguous', sessionId, [reject, { ...allow, optionId: reject.optionId }]),
          { id: 'foreign', method: 'fs/read_text_file', params: { path: sentinel } });
        return;
      }
      const intro = Buffer.from(line(text('α🌱')));
      const cut = intro.indexOf(Buffer.from('🌱')) + 2;
      process.stdout.write(intro.subarray(0, cut));
      setTimeout(() => {
        process.stdout.write(intro.subarray(cut));
        send(text('private other profile', 'sess-other'), { method: 'extension/foo', params: { secret: sentinel } }, text(key),
          result(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 2, cachedReadTokens: 0,
            cachedWriteTokens: 4, thoughtTokens: 1, totalTokens: 12, secret: sentinel }, raw: sentinel }),
          result(msg.id, { stopReason: 'end_turn' }), text('late same read chunk'));
      }, 12);
      return;
    }
    case 'session/cancel':
      assert.deepEqual(p, { sessionId });
      assert.equal(msg.id, undefined);
      assert.equal(cancelled, false);
      cancelled = true;
      if (scenario === 'cancel-stubborn') return;
      assert.equal(scenario, 'cancel');
      assert.equal(turnCount, 1);
      return;
    case 'session/close':
      assert.deepEqual(p, { sessionId });
      if (scenario === 'close-stubborn') return;
      send(result(msg.id, {}));
      return;
    default:
      assert.equal(typeof msg.id === 'number' || typeof msg.id === 'string', true);
      if (scenario === 'deny') {
        assert.equal(msg.id, prompt.id);
        assert.deepEqual(msg.result, { outcome: { outcome: 'selected', optionId: reject.optionId } });
        send(update('tool_call_update', { toolCallId: 'tool-1', status: 'failed', rawOutput: sentinel }));
        done('end_turn');
      } else if (scenario === 'cancel') {
        assert.equal(cancelled, true);
        assert.equal(msg.id, prompt.id);
        assert.deepEqual(msg.result, { outcome: { outcome: 'cancelled' } });
        send(update('tool_call_update', { toolCallId: 'tool-1', status: 'failed' }));
        done('cancelled');
      } else if (scenario === 'unknown-permissions') {
        if (msg.id === 'foreign') {
          assert.deepEqual(msg.error, { code: -32601, message: 'Method not found' });
          done('refusal');
        } else {
          assert.deepEqual(msg.result, { outcome: { outcome: 'cancelled' } });
        }
      } else {
        assert.fail('Unexpected message');
      }
  }
});
`;

function testRig() {
  // Child cwd uses the physical path (macOS spells the temp dir via /var).
  const root = mkdtempSync(join(realpathSync(tmpdir()), "antigravity-fake-"));
  const cli = join(root, "peer.cjs");
  writeFileSync(cli, PEER);
  const children: ChildProcess[] = [];
  const closedChildren = new Set<ChildProcess>();
  const receipts = new Map<
    ChildProcess,
    Promise<[number | null, NodeJS.Signals | null]>
  >();
  function track(child: ChildProcess) {
    children.push(child);
    const closed = new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve) => {
        child.once("close", (code, signal) => {
          closedChildren.add(child);
          resolve([code, signal ?? null]);
        });
      },
    );
    receipts.set(child, closed);
    return closed;
  }
  const launch = vi.fn<Launch>(({ file, args, cwd, env }) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd,
      env,
      stdio: "pipe",
    });
    void track(child);
    return child;
  });
  const exec = vi.fn<Exec>(
    ({ file, args, cwd, env, maxOutputBytes, signal }) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [file, ...args],
          {
            cwd,
            env,
            encoding: "buffer",
            maxBuffer: maxOutputBytes,
            killSignal: "SIGKILL",
          },
          (error, stdout) => {
            // Defer the result until the exit receipt, even on failure.
            void closed.then(() => {
              if (error)
                reject(
                  new Error("do-not-echo-fixture-exec-diagnostic", {
                    cause: error,
                  }),
                );
              else resolve({ stdout, exitCode: child.exitCode });
            });
          },
        );
        // execFile's signal option does not pass its killSignal to spawn.
        const abort = addAbortListener(signal, () => child.kill("SIGKILL"));
        const closed = new Promise<void>((done) => {
          child.once("close", () => {
            abort[Symbol.dispose]();
            done();
          });
        });
        void track(child);
      }),
  );

  function fixture(key: string, initialScenario = "normal") {
    const home = join(root, `${key}-home`);
    const cwd = join(root, `${key}-workspace`);
    mkdirSync(home);
    mkdirSync(cwd);
    const context = { profileKey: `host:${key}:login1`, home, cli };
    function scenario(name: string, quota?: unknown) {
      writeFileSync(
        join(home, "fixture.json"),
        JSON.stringify({ scenario: name, key, workspace: cwd, quota }),
      );
    }
    scenario(initialScenario);
    function trace(): unknown[] {
      try {
        return readFileSync(join(home, "trace"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as unknown);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    }
    return {
      context,
      scenario,
      trace,
      profile: bindAntigravityProfile(context),
      options: {
        cwd,
        model: "gemini-4-hydrogen",
        effort: "low",
        deadlines: { setupMs: 2000, turnMs: 2000, controlMs: 220, graceMs: 80 },
      },
    };
  }

  async function cleanup() {
    try {
      await Promise.all(
        children.map(async (child) => {
          if (
            !closedChildren.has(child) &&
            child.pid !== undefined &&
            child.exitCode === null &&
            child.signalCode === null
          )
            child.kill("SIGKILL");
          await receipts.get(child)!;
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { children, track, launch, exec, fixture, cleanup };
}

let rig: ReturnType<typeof testRig>;
beforeEach(() => {
  vi.stubEnv("PA_TEST_SECRET", "do-not-echo-ambient");
  vi.stubEnv("GOOGLE_API_KEY", "do-not-echo-api-key");
  vi.stubEnv("XDG_CONFIG_HOME", "/not-the-isolated-home");
  rig = testRig();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rig.cleanup();
});

function methods(trace: unknown[]): unknown[] {
  return trace.flatMap((row) =>
    row && typeof row === "object" && "method" in row ? [row.method] : [],
  );
}

function exited() {
  expect(rig.children.length).toBeGreaterThan(0);
  for (const child of rig.children) {
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    if (child.pid !== undefined) {
      const pid = child.pid;
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    }
  }
}

test("binds concurrent profiles, snapshots caller input, and scopes both launch kinds and cold resume", async () => {
  const a = rig.fixture("alpha");
  const b = rig.fixture("beta");
  const originalA = { ...a.context };
  const originalCwd = a.options.cwd;
  Object.assign(a.context, b.context);
  const firstA = a.profile.open(a.options, rig.launch);
  const firstB = b.profile.open(b.options, rig.launch);
  const aQuota = a.profile.readQuota(rig.exec);
  a.options.cwd = b.options.cwd;
  a.options.model = "mutated-model";
  const [sa, sb, qa] = await Promise.all([firstA, firstB, aQuota]);
  expect(sa.handle).toEqual({
    profileKey: originalA.profileKey,
    sessionId: "sess-alpha",
  });
  expect(sb.handle).toEqual({
    profileKey: b.context.profileKey,
    sessionId: "sess-beta",
  });
  expect(Object.isFrozen(sa.handle)).toBe(true);
  expect(qa).toMatchObject({
    profileKey: originalA.profileKey,
    groups: [
      { name: "Gemini Models", buckets: [{ id: "alpha", usedPercent: 25 }] },
    ],
  });
  const expectedA = { cwd: originalCwd, home: originalA.home, env: ["HOME"] };
  expect(a.trace()).toContainEqual({
    ...expectedA,
    argv: ["acp", "--disable-telemetry", "--process-per-session"],
  });
  expect(a.trace()).toContainEqual({
    ...expectedA,
    cwd: originalA.home,
    argv: ["usage", "--json"],
  });
  expect(b.trace()).toContainEqual({
    cwd: b.options.cwd,
    home: b.context.home,
    env: ["HOME"],
    argv: ["acp", "--disable-telemetry", "--process-per-session"],
  });
  expect(rig.launch.mock.calls[0]?.[0]).toMatchObject({
    file: originalA.cli,
    env: { HOME: originalA.home },
  });
  expect(rig.exec.mock.calls[0]?.[0]).toMatchObject({
    file: originalA.cli,
    env: { HOME: originalA.home },
  });
  await expect(
    b.profile.open({ ...b.options, resume: sa.handle }, rig.launch),
  ).rejects.toThrow("Invalid Antigravity resume binding.");
  expect(rig.launch).toHaveBeenCalledTimes(2);
  await Promise.all([sa.dispose(), sb.dispose()]);
  exited();

  const mutableHandle = { ...sa.handle };
  const reopening = a.profile.open(
    {
      ...a.options,
      cwd: originalCwd,
      model: "gemini-4-hydrogen",
      resume: mutableHandle,
    },
    rig.launch,
  );
  Object.assign(mutableHandle, sb.handle);
  const [resumed, qb] = await Promise.all([
    reopening,
    b.profile.readQuota(rig.exec),
  ]);
  expect(resumed.handle).toEqual(sa.handle);
  expect(qb).toMatchObject({
    profileKey: b.context.profileKey,
    groups: [{ buckets: [{ id: "beta" }] }],
  });
  expect(b.trace()).toContainEqual({
    cwd: b.context.home,
    home: b.context.home,
    env: ["HOME"],
    argv: ["usage", "--json"],
  });
  const events: unknown[] = [];
  await expect(
    resumed.prompt("synthetic text", (event) => events.push(event)).result,
  ).resolves.toEqual({
    stopReason: "end_turn",
    usage: {
      inputTokens: 9,
      outputTokens: 2,
      cachedReadTokens: 0,
      cachedWriteTokens: 4,
      thoughtTokens: 1,
      totalTokens: 12,
    },
  });
  expect(events).toEqual([
    { kind: "text", text: "α🌱", messageId: "message-1" },
    { kind: "text", text: "alpha", messageId: "message-1" },
  ]);
  await resumed.dispose();
  expect(methods(a.trace())).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/close",
    "initialize",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
    "session/close",
  ]);
  expect(a.trace().filter((row) => row === "stdin-ended")).toHaveLength(2);
  exited();
});

test("invalid bindings and pre-abort fail before launching anything", async () => {
  const { profile, context, options } = rig.fixture("alpha");
  expect(() => bindAntigravityProfile({ ...context, profileKey: " " })).toThrow(
    "Invalid Antigravity profile binding.",
  );
  expect(() =>
    bindAntigravityProfile({ ...context, home: "relative" }),
  ).toThrow("Invalid Antigravity profile binding.");
  expect(() =>
    bindAntigravityProfile({ ...context, cli: "/invalid\0file" }),
  ).toThrow("Invalid Antigravity profile binding.");
  await expect(
    profile.open({ ...options, cwd: "relative" }, rig.launch),
  ).rejects.toThrow("Invalid Antigravity workspace binding.");
  await expect(
    profile.open({ ...options, cwd: context.home + "/." }, rig.launch),
  ).rejects.toThrow("Invalid Antigravity workspace binding.");
  await expect(
    profile.open(
      { ...options, resume: { profileKey: context.profileKey, sessionId: "" } },
      rig.launch,
    ),
  ).rejects.toThrow("Invalid Antigravity resume binding.");
  const signal = AbortSignal.abort(new Error("do-not-echo-abort-reason"));
  await expect(
    profile.open({ ...options, signal }, rig.launch),
  ).rejects.toThrow(/^Antigravity ACP open was aborted\.$/);
  await expect(profile.readQuota(rig.exec, { signal })).rejects.toThrow(
    /^Antigravity quota read was aborted\.$/,
  );
  expect(rig.launch).not.toHaveBeenCalled();
  expect(rig.exec).not.toHaveBeenCalled();
});

test.each([
  ["bad-json", "Malformed Antigravity ACP message."],
  ["bad-envelope", "Malformed Antigravity ACP message."],
  ["bad-encoding", "Malformed Antigravity ACP message."],
  ["overflow", "Malformed Antigravity ACP message."],
  ["v2", "Malformed Antigravity ACP message."],
  ["spawn-exit", "Antigravity ACP transport failed."],
  ["login-required", "Antigravity CLI login required."],
  [
    "no-model",
    "Antigravity session does not match the requested model, effort and default mode.",
  ],
  [
    "no-effort",
    "Antigravity session does not match the requested model, effort and default mode.",
  ],
  [
    "wrong-mode",
    "Antigravity session does not match the requested model, effort and default mode.",
  ],
  [
    "set-drift",
    "Antigravity session does not match the requested model, effort and default mode.",
  ],
])(
  "retires an open failure (%s) with a fixed error and no prompt",
  async (scenario, reason) => {
    const peer = rig.fixture("alpha", scenario);
    await expect(
      peer.profile.open(peer.options, rig.launch),
    ).rejects.toMatchObject({ message: reason });
    expect(methods(peer.trace())).not.toContain("session/prompt");
    exited();
  },
);

test("handles an actual spawn error without exposing executable diagnostics", async () => {
  const peer = rig.fixture("alpha");
  let missing: ReturnType<typeof rig.track> | undefined;
  let spawnError: Error | undefined;
  await expect(
    peer.profile.open(peer.options, ({ cwd, env }) => {
      const child = spawn(join(cwd, "does-not-exist"), [], {
        cwd,
        env,
        stdio: "pipe",
      });
      child.once("error", (error) => {
        spawnError = error;
      });
      missing = rig.track(child);
      return child;
    }),
  ).rejects.toMatchObject({ message: "Antigravity ACP transport failed." });
  expect(spawnError).toMatchObject({ code: "ENOENT" });
  expect(await missing).toEqual([-2, null]);
  expect(rig.children).toHaveLength(1);
  expect(rig.children[0]!.pid).toBeUndefined();
});

test("rejects an unterminated frame at stdout EOF", async () => {
  const peer = rig.fixture("alpha", "stdout-eof");
  await expect(
    peer.profile.open(peer.options, rig.launch),
  ).rejects.toMatchObject({ message: "Malformed Antigravity ACP message." });
  exited();
});

test.each([
  [
    "no-caps",
    "Antigravity CLI does not support session resume.",
    ["initialize"],
  ],
  [
    "missing-session",
    "Antigravity session was not found.",
    ["initialize", "session/resume"],
  ],
  [
    "conflicting-id",
    "Malformed Antigravity ACP message.",
    ["initialize", "session/resume"],
  ],
] as const)(
  "never falls back from an explicit resume (%s)",
  async (scenario, reason, expected) => {
    const peer = rig.fixture("alpha", scenario);
    await expect(
      peer.profile.open(
        {
          ...peer.options,
          resume: {
            profileKey: peer.context.profileKey,
            sessionId: "sess-alpha",
          },
        },
        rig.launch,
      ),
    ).rejects.toMatchObject({ message: reason });
    expect(methods(peer.trace())).toEqual(expected);
    exited();
  },
);

test("does not ask for close if it was not advertised", async () => {
  const peer = rig.fixture("alpha", "no-caps");
  const session = await peer.profile.open(peer.options, rig.launch);
  expect(session.dispose()).toBe(session.dispose());
  await session.dispose();
  expect(methods(peer.trace())).not.toContain("session/close");
  expect(peer.trace()).toContain("stdin-ended");
  exited();
});

test("opens abortably and kills an immediate child that ignores SIGTERM", async () => {
  const peer = rig.fixture("alpha", "init-stubborn");
  const controller = new AbortController();
  const open = peer.profile.open(
    { ...peer.options, signal: controller.signal },
    rig.launch,
  );
  await Promise.all([
    expect(open).rejects.toMatchObject({
      message: "Antigravity ACP open was aborted.",
    }),
    vi
      .waitFor(() => expect(methods(peer.trace())).toContain("initialize"))
      .then(() => controller.abort(new Error("do-not-echo-abort-reason"))),
  ]);
  expect(peer.trace()).toContain("ignored-term");
  expect(rig.children[0]?.signalCode).toBe("SIGKILL");
  exited();
});

test("times out initialization when the peer never responds", async () => {
  const peer = rig.fixture("alpha", "init-stubborn");
  await expect(
    peer.profile.open(
      {
        ...peer.options,
        deadlines: { ...peer.options.deadlines, setupMs: 180 },
      },
      rig.launch,
    ),
  ).rejects.toMatchObject({ message: "Antigravity ACP request timed out." });
  exited();
});

test("rejects oversize local text without sending it or poisoning the session", async () => {
  const peer = rig.fixture("alpha");
  const session = await peer.profile.open(peer.options, rig.launch);
  expect(() => session.prompt("🌱".repeat(1024 * 1024))).toThrow(
    "Antigravity ACP message exceeds the frame limit.",
  );
  await session.prompt("small").result;
  await session.dispose();
  expect(
    methods(peer.trace()).filter((method) => method === "session/prompt"),
  ).toHaveLength(1);
  exited();
});

test.each(["blocked-write", "write-error"])(
  "retires a failed or blocked write (%s)",
  async (scenario) => {
    const peer = rig.fixture("alpha", scenario);
    const session = await peer.profile.open(peer.options, rig.launch);
    await expect(
      session.prompt("b".repeat(2 * 1024 * 1024)).result,
    ).rejects.toMatchObject({ message: "Antigravity ACP transport failed." });
    await session.dispose();
    expect(methods(peer.trace())).not.toContain("session/prompt");
    exited();
  },
);

test("reports a denial and failed tool in order even when end_turn has no text", async () => {
  const peer = rig.fixture("alpha", "deny");
  const session = await peer.profile.open(peer.options, rig.launch);
  const events: unknown[] = [];
  const turn = session.prompt("synthetic action", (event) =>
    events.push(event),
  );
  expect(() => session.prompt("overlap")).toThrow(
    "Antigravity session already has an active turn.",
  );
  await expect(turn.result).resolves.toEqual({ stopReason: "end_turn" });
  expect(events).toEqual([
    { kind: "tool_call", toolCallId: "tool-1", status: "pending" },
    { kind: "permission_denied", toolCallId: "tool-1", outcome: "rejected" },
    { kind: "tool_call_update", toolCallId: "tool-1", status: "failed" },
  ]);
  await session.dispose();
  exited();
});

test("cancels mismatched, unavailable and ambiguous permissions and rejects unknown client methods", async () => {
  const peer = rig.fixture("alpha", "unknown-permissions");
  const session = await peer.profile.open(peer.options, rig.launch);
  const events: unknown[] = [];
  await expect(
    session.prompt("synthetic action", (event) => events.push(event)).result,
  ).resolves.toEqual({ stopReason: "refusal" });
  expect(events).toEqual([
    { kind: "permission_denied", toolCallId: "tool-1", outcome: "cancelled" },
    { kind: "permission_denied", toolCallId: "tool-1", outcome: "cancelled" },
  ]);
  await session.dispose();
  exited();
});

test("Stop sends one cancel, denies pending permission and cannot cancel the next turn", async () => {
  const peer = rig.fixture("alpha", "cancel");
  const session = await peer.profile.open(peer.options, rig.launch);
  const events: unknown[] = [];
  const turn = session.prompt("wait", (event) => {
    events.push(event);
    if (event.kind === "tool_call") {
      turn.stop();
      turn.stop();
    }
  });
  await expect(turn.result).resolves.toEqual({ stopReason: "cancelled" });
  expect(events).toEqual([
    { kind: "tool_call", toolCallId: "tool-1", status: "pending" },
    { kind: "permission_denied", toolCallId: "tool-1", outcome: "cancelled" },
    { kind: "tool_call_update", toolCallId: "tool-1", status: "failed" },
  ]);
  const later = session.prompt("continue");
  turn.stop();
  await expect(later.result).resolves.toMatchObject({ stopReason: "end_turn" });
  later.stop();
  await session.dispose();
  expect(
    methods(peer.trace()).filter((method) => method === "session/cancel"),
  ).toHaveLength(1);
  exited();
});

test("dispose cancels before close even when the caller has not stopped the active turn", async () => {
  const peer = rig.fixture("alpha", "cancel");
  const session = await peer.profile.open(peer.options, rig.launch);
  const turn = session.prompt("wait");
  const dispose = session.dispose();
  expect(session.dispose()).toBe(dispose);
  await expect(turn.result).resolves.toEqual({ stopReason: "cancelled" });
  await dispose;
  expect(methods(peer.trace()).slice(-3)).toEqual([
    "session/prompt",
    "session/cancel",
    "session/close",
  ]);
  exited();
});

test("a cancelled turn without a terminal reply keeps the slot until the child is retired", async () => {
  const peer = rig.fixture("alpha", "cancel-stubborn");
  const session = await peer.profile.open(peer.options, rig.launch);
  const turn = session.prompt("wait");
  turn.stop();
  turn.stop();
  expect(() => session.prompt("do not replay")).toThrow(
    "Antigravity session already has an active turn.",
  );
  await expect(turn.result).rejects.toMatchObject({
    message: "Antigravity ACP cancellation timed out.",
  });
  expect(() => session.prompt("do not replay")).toThrow(
    "Antigravity ACP cancellation timed out.",
  );
  await session.dispose();
  expect(methods(peer.trace()).slice(-2)).toEqual([
    "session/prompt",
    "session/cancel",
  ]);
  expect(peer.trace()).toContain("ignored-term");
  expect(rig.children[0]?.signalCode).toBe("SIGKILL");
  exited();
});

test("a close deadline still observes the exit of a stubborn child", async () => {
  const peer = rig.fixture("alpha", "close-stubborn");
  const session = await peer.profile.open(peer.options, rig.launch);
  await session.dispose();
  expect(methods(peer.trace()).at(-1)).toBe("session/close");
  expect(rig.children[0]?.signalCode).toBe("SIGKILL");
  exited();
});

test.each([
  ["bad-result", "Malformed Antigravity ACP message."],
  ["prompt-rpc-error", "Antigravity ACP request failed."],
  ["no-turn-reply", "Antigravity ACP request timed out."],
])(
  "reports terminal failures without leaking raw data or late updates (%s)",
  async (scenario, reason) => {
    const peer = rig.fixture("alpha", scenario);
    const session = await peer.profile.open(
      {
        ...peer.options,
        deadlines: { ...peer.options.deadlines, turnMs: 180 },
      },
      rig.launch,
    );
    const onEvent = vi.fn();
    await expect(session.prompt("wait", onEvent).result).rejects.toMatchObject({
      message: reason,
    });
    expect(onEvent).not.toHaveBeenCalled();
    await session.dispose();
    exited();
  },
);

test("a later config notification blocks the next turn instead of sending under drifted settings", async () => {
  const peer = rig.fixture("alpha", "drift");
  const session = await peer.profile.open(peer.options, rig.launch);
  await session.prompt("first").result;
  expect(() => session.prompt("wrong model")).toThrow(
    "Antigravity session does not match the requested model, effort and default mode.",
  );
  await session.dispose();
  expect(
    methods(peer.trace()).filter((method) => method === "session/prompt"),
  ).toHaveLength(1);
  exited();
});

test("quota preserves separate usage buckets, valid endpoints and observation time", async () => {
  const peer = rig.fixture("alpha");
  peer.scenario("normal", {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "empty",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "2026-03-01T10:00:00.123456Z",
                diagnostic: "do-not-echo",
              },
              {
                id: "full",
                window: "weekly",
                remaining_fraction: 0,
                reset_time: "2026-02-30T00:00:00Z",
              },
              { id: "count", window: "weekly", remaining_count: 7 },
              { id: "out-of-range", window: "weekly", remaining_fraction: 1.1 },
              { id: "string", window: "weekly", remaining_fraction: "0.9" },
            ],
          },
          {
            name: "Another Group",
            buckets: [
              { id: "empty", window: "custom", remaining_fraction: 0.875 },
            ],
          },
          {
            name: "x".repeat(150),
            buckets: [
              { id: "long-group", window: "weekly", remaining_fraction: 0.5 },
            ],
          },
        ],
      },
    },
  });
  const before = Date.now();
  const quota = await peer.profile.readQuota(rig.exec);
  expect(Date.parse(quota.observedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(quota.observedAt)).toBeLessThanOrEqual(Date.now());
  expect(quota).toEqual({
    kind: "available",
    profileKey: peer.context.profileKey,
    observedAt: quota.observedAt,
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "empty",
            window: "weekly",
            usedPercent: 0,
            resetAt: "2026-03-01T10:00:00.123Z",
          },
          { id: "full", window: "weekly", usedPercent: 100, resetAt: null },
        ],
      },
      {
        name: "Another Group",
        buckets: [
          { id: "empty", window: "custom", usedPercent: 12.5, resetAt: null },
        ],
      },
    ],
  });
  expect(rig.launch).not.toHaveBeenCalled();
  exited();
});

test("schema without usable fractions is unknown, not zero usage or signed out", async () => {
  const peer = rig.fixture("alpha");
  peer.scenario("normal", {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [{ id: "count", window: "daily", remaining_count: 0 }],
          },
          { name: "unknown", limits: {} },
        ],
      },
    },
  });
  await expect(peer.profile.readQuota(rig.exec)).resolves.toEqual({
    kind: "unavailable",
    profileKey: peer.context.profileKey,
    observedAt: expect.any(String),
  });
  exited();
});

test.each([
  ["quota-invalid", "Malformed Antigravity quota response."],
  ["quota-encoding", "Malformed Antigravity quota response."],
  ["quota-nonzero", "Antigravity quota command failed."],
  ["quota-overflow", "Antigravity quota command failed."],
  ["quota-hang", "Antigravity quota read timed out."],
])(
  "quota fails safely and waits for process exit (%s)",
  async (scenario, reason) => {
    const peer = rig.fixture("alpha", scenario);
    await expect(
      peer.profile.readQuota(rig.exec, {
        timeoutMs: scenario === "quota-hang" ? 180 : 2000,
      }),
    ).rejects.toMatchObject({ message: reason });
    expect(rig.exec).toHaveBeenCalledTimes(1);
    expect(rig.launch).not.toHaveBeenCalled();
    exited();
  },
);

test("aborting quota waits for the profile's child exit and hides the caller's reason", async () => {
  const peer = rig.fixture("alpha", "quota-hang");
  const controller = new AbortController();
  const read = peer.profile.readQuota(rig.exec, { signal: controller.signal });
  await Promise.all([
    expect(read).rejects.toMatchObject({
      message: "Antigravity quota read was aborted.",
    }),
    vi
      .waitFor(() => expect(peer.trace()).toHaveLength(1))
      .then(() => controller.abort(new Error("do-not-echo-abort-reason"))),
  ]);
  expect(rig.children[0]?.signalCode).toBe("SIGKILL");
  exited();
});
