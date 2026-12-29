import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import {
  brokerExecFile,
  brokerExitSignalForTests,
  brokerPipedChild,
  brokerScriptForTests,
  pipedSpawnBrokerReady,
  spawnBrokerPidForTests,
} from "./spawnBroker.ts";
import type { PipedReply } from "./spawnBrokerPipes.ts";
import { PIPE_CHUNK_BYTES } from "./spawnBrokerPipesScript.ts";

const deadline = () => AbortSignal.timeout(8_000);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

function groupPresent(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function killGroup(pid: number) {
  if (Number.isSafeInteger(pid) && pid > 1 && groupPresent(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

async function disowned(pid: number) {
  // In the broker-loss case init, not the broker, must reap the leader.
  const until = performance.now() + 1_000;
  while (groupPresent(pid) && performance.now() < until) await delay(20);
  expect(groupPresent(pid)).toBe(false);
}

function fixture() {
  vi.stubEnv("ASSISTANT_SPAWN_BROKER", "1");
  const signal = deadline();
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "piped-broker-test-"));
  const exe = realpathSync(process.execPath);
  const peer = join(cwd, "peer.cjs");
  const children: ReturnType<typeof brokerPipedChild>[] = [];
  const owned = new Set<string>();
  cleanups.push(async () => {
    try {
      for (const child of children) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.done));
    } finally {
      try {
        for (const name of owned) {
          const path = join(cwd, name);
          if (existsSync(path)) killGroup(Number(readFileSync(path, "utf8")));
        }
      } finally {
        rmSync(cwd, { force: true, recursive: true });
      }
    }
  });
  writeFileSync(
    peer,
    String.raw`
const fs = require('node:fs');
const [name, mode] = process.argv.slice(2);
fs.writeFileSync(name, String(process.pid), { flag: 'wx' });
process.stderr.write(String(process.pid) + '\n');
if (mode === 'stalled') {
  process.on('SIGTERM', () => {});
  const bytes = Buffer.alloc(65536, 23);
  const pump = () => process.stdout.write(bytes, pump);
  pump();
  setInterval(() => {}, 1_000);
} else if (mode === 'descendant') {
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    'process.send(process.pid); setInterval(()=>{},1000);'], {
    env: { HOME: process.env.HOME }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  child.once('message', (pid) => {
    fs.writeFileSync(name + '-descendant', String(pid));
    process.stdout.write('final', () => process.exit(0));
  });
} else if (mode === 'early-eof') {
  // Explicit shutdown of the socket half, without ending this process.
  process.stdout.end();
  setInterval(() => {}, 1_000);
} else {
  process.stdin.pipe(process.stdout);
}
`,
  );
  const spec = (name: string, mode = "echo") => {
    owned.add(name);
    return { file: exe, args: [peer, name, mode], cwd, home: cwd };
  };
  const start = (name: string, mode?: string) => {
    const child = brokerPipedChild(spec(name, mode));
    children.push(child);
    return child;
  };
  const identify = async (child: ReturnType<typeof start>, name: string) => {
    const lines = createInterface({ input: child.stderr });
    const [line] = (await once(lines, "line", { signal })) as [string];
    const pid = Number(line);
    expect(pid).toBeGreaterThan(1);
    expect(readFileSync(join(cwd, name), "utf8")).toBe(line);
    expect(groupPresent(pid)).toBe(true);
    return pid;
  };
  const removed = async (pid: number, name: string) => {
    await disowned(pid);
    owned.delete(name);
  };
  const ordinary = () =>
    brokerExecFile({
      ...spec("unused"),
      args: ["-e", "process.stdout.write(String(process.ppid))"],
      env: { HOME: cwd },
      maxBuffer: 128,
      encoding: "utf8",
      signal,
    });
  return { cwd, signal, spec, start, identify, ordinary, removed };
}

function rawBroker(cwd: string, prefix = "") {
  const child = spawn(
    realpathSync(process.execPath),
    ["-e", prefix + brokerScriptForTests()],
    {
      cwd,
      detached: true,
      env: { HOME: cwd },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  child.stdout.on("error", () => undefined);
  child.stderr.resume();
  const closed = once(child, "close", { signal: deadline() });
  void closed.catch(() => undefined);
  const lines = createInterface({ input: child.stdout });
  const groups = new Set<number>();
  cleanups.push(async () => {
    child.stdin.destroy();
    try {
      await closed;
    } finally {
      for (const pid of groups) killGroup(pid);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      lines.close();
    }
  });
  const frames = lines[Symbol.asyncIterator]();
  type Reply = PipedReply | { ready: true };
  const next = async (pick: (reply: Reply) => boolean) => {
    // Closing the child on assertion/timeout closes this iterator as well.
    for (;;) {
      const frame = await frames.next();
      if (frame.done)
        throw new Error("Synthetic broker closed before its reply");
      const m = JSON.parse(frame.value) as Reply;
      if ("pipe" in m && m.pipe === "group") groups.add(m.pid);
      if (pick(m)) return m;
    }
  };
  const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  return { child, next, send, closed, groups };
}

test("refuses an unavailable or disabled broker without local execution", async () => {
  const f = fixture();
  expect(() => brokerPipedChild(f.spec("not-ready"))).toThrow(/unavailable/);
  vi.stubEnv("ASSISTANT_SPAWN_BROKER", "0");
  expect(await pipedSpawnBrokerReady()).toBe(false);
  expect(() => brokerPipedChild(f.spec("disabled"))).toThrow(/unavailable/);
  expect(await f.ordinary()).toMatchObject({
    error: null,
    stdout: String(process.pid),
  });
  expect(existsSync(join(f.cwd, "not-ready"))).toBe(false);
  expect(existsSync(join(f.cwd, "disabled"))).toBe(false);
});

test("leaves the target gated on abort, missing admission, and server pipe loss", async () => {
  const f = fixture();
  const broker = rawBroker(f.cwd);
  await broker.next((m) => "ready" in m);
  const open = async (id: number, name: string) => {
    broker.send({ id, pipe: "open", spec: f.spec(name) });
    const group = await broker.next((m) => "pipe" in m && m.pipe === "group");
    if (!("pipe" in group) || group.pipe !== "group")
      throw new Error("No group");
    expect(groupPresent(group.pid)).toBe(true);
    expect(existsSync(join(f.cwd, name))).toBe(false);
    return group.pid;
  };
  const cancelled = await open(1, "cancelled");
  broker.send({ id: 1, pipe: "stop" });
  expect(
    await broker.next((m) => "pipe" in m && m.pipe === "done"),
  ).toMatchObject({ quiet: true, failed: true });
  expect(groupPresent(cancelled)).toBe(false);
  broker.groups.delete(cancelled);
  const expired = await open(2, "expired");
  expect(
    await broker.next((m) => "pipe" in m && m.pipe === "done"),
  ).toMatchObject({ quiet: true, failed: true });
  expect(groupPresent(expired)).toBe(false);
  broker.groups.delete(expired);
  const waiting = await open(3, "waiting");
  broker.child.stdin.destroy();
  await broker.closed;
  expect(groupPresent(waiting)).toBe(false);
  broker.groups.delete(waiting);
  for (const name of ["waiting", "expired", "cancelled"])
    expect(existsSync(join(f.cwd, name))).toBe(false);
});

test("failed spawn without a PID and failed exec both settle without host details", async () => {
  const f = fixture();
  const noPid = rawBroker(
    f.cwd,
    `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(join(f.cwd, "no-runtime"))} });\n`,
  );
  await noPid.next((m) => "ready" in m);
  noPid.send({ id: 1, pipe: "open", spec: f.spec("no-pid") });
  expect(await noPid.next((m) => "pipe" in m)).toEqual({
    id: 1,
    pipe: "done",
    quiet: true,
    failed: true,
    code: null,
    signal: null,
  });
  expect(await pipedSpawnBrokerReady()).toBe(true);
  for (const file of [join(f.cwd, "missing"), join(f.cwd, "peer.cjs")]) {
    const broker = rawBroker(f.cwd);
    await broker.next((m) => "ready" in m);
    broker.send({ id: 1, pipe: "open", spec: { ...f.spec("no-exec"), file } });
    const group = await broker.next((m) => "pipe" in m && m.pipe === "group");
    if (!("pipe" in group) || group.pipe !== "group")
      throw new Error("No group");
    broker.send({ id: 1, pipe: "admit" });
    broker.send({ id: 1, pipe: "credit", which: "stdout" });
    broker.send({ id: 1, pipe: "credit", which: "stderr" });
    expect(
      await broker.next(
        (m) => "pipe" in m && ["done", "data"].includes(m.pipe),
      ),
    ).toMatchObject({ pipe: "done", quiet: true, failed: true });
    expect(groupPresent(group.pid)).toBe(false);
    broker.groups.delete(group.pid);
  }
});

test("exchanges ordered bytes across pipe chunks without waiting for stdin EOF", async () => {
  const f = fixture();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  const child = f.start("binary");
  const pid = await f.identify(child, "binary");
  const output = child.stdout[Symbol.asyncIterator]();
  const exchange = async (parts: Buffer[]) => {
    const expected = Buffer.concat(parts);
    const read = async () => {
      const received: Buffer[] = [];
      let bytes = 0;
      while (bytes < expected.length) {
        const { value, done } = await output.next();
        if (done || !Buffer.isBuffer(value))
          throw new Error("Synthetic echo ended early");
        received.push(value);
        bytes += value.length;
      }
      return Buffer.concat(received);
    };
    const write = async () => {
      for (const part of parts)
        await new Promise<void>((resolve, reject) => {
          child.stdin.write(part, (error) =>
            error ? reject(error) : resolve(),
          );
        });
    };
    const [received] = await Promise.all([read(), write()]);
    expect(received.equals(expected)).toBe(true);
  };
  const encoded = Buffer.from("first 🪶 exchange");
  await exchange([encoded.subarray(0, 7), encoded.subarray(7)]);
  const frame = Buffer.alloc(4 * 1024 * 1024 + 1);
  for (let i = 0; i < frame.length; i++) frame[i] = i % 251;
  frame[frame.length - 1] = 10;
  await exchange([frame]);
  child.stdin.end();
  expect((await output.next()).done).toBe(true);
  expect(await child.done).toMatchObject({
    quiet: true,
    failed: false,
    code: 0,
  });
  await f.removed(pid, "binary");
}, 8_000);

test("reports EOF after delayed credit drains the final burst on each pipe", async () => {
  const f = fixture();
  const broker = rawBroker(f.cwd);
  await broker.next((m) => "ready" in m);
  const name = "delayed-eof";
  const prefixBytes = PIPE_CHUNK_BYTES + 17;
  const spec = {
    ...f.spec(name),
    args: [
      "-e",
      String.raw`
      require('node:fs').writeFileSync(process.argv[1], String(process.pid), { flag: 'wx' });
      process.stdout.write(Buffer.alloc(${prefixBytes}, 65));
      process.stderr.write(Buffer.alloc(${prefixBytes}, 66));
      process.stdin.once('end', () => {
        process.stdout.write('stdout ');
        process.stdout.write('tail');
        process.stderr.write('stderr ');
        process.stderr.write('tail');
      });
      process.stdin.resume();
    `,
      name,
    ],
  };
  const id = 1;
  broker.send({ id, pipe: "open", spec });
  const group = await broker.next((m) => "pipe" in m && m.pipe === "group");
  if (!("pipe" in group) || group.pipe !== "group") throw new Error("No group");
  broker.send({ id, pipe: "admit" });
  const pipes = ["stdout", "stderr"] as const;
  const credit = (which: (typeof pipes)[number]) =>
    broker.send({ id, pipe: "credit", which });
  const next = () =>
    broker.next(
      (m) =>
        "pipe" in m && ["data", "eof", "groupGone", "done"].includes(m.pipe),
    );
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const bytes = { stdout: 0, stderr: 0 };
  const tail = { stdout: "stdout tail", stderr: "stderr tail" };

  for (const pipe of pipes) credit(pipe);
  while (pipes.some((pipe) => bytes[pipe] < prefixBytes)) {
    const m = await next();
    if (!("pipe" in m) || m.pipe !== "data")
      throw new Error("Prefix ended early");
    const part = Buffer.from(m.data, "base64");
    expect(part.length).toBeGreaterThan(0);
    expect(part.length).toBeLessThanOrEqual(PIPE_CHUNK_BYTES);
    chunks[m.which].push(part);
    bytes[m.which] += part.length;
    expect(bytes[m.which]).toBeLessThanOrEqual(prefixBytes);
    if (bytes[m.which] < prefixBytes) credit(m.which);
  }
  // Child stdin EOF gates the final writes. Withhold more credit until the
  // broker confirms exit and group disappearance, not a guessed delay.
  broker.send({ id, pipe: "end" });
  expect(await next()).toMatchObject({ pipe: "groupGone" });
  for (const pipe of pipes) credit(pipe);

  const eof = new Set<string>();
  for (;;) {
    const m = await next();
    if (!("pipe" in m)) throw new Error("Missing piped reply");
    if (m.pipe === "data") {
      expect(eof.has(m.which)).toBe(false);
      const part = Buffer.from(m.data, "base64");
      expect(part.length).toBeGreaterThan(0);
      chunks[m.which].push(part);
      bytes[m.which] += part.length;
      expect(bytes[m.which]).toBeLessThanOrEqual(
        prefixBytes + tail[m.which].length,
      );
      if (bytes[m.which] < prefixBytes + tail[m.which].length) credit(m.which);
    } else if (m.pipe === "eof") {
      expect(bytes[m.which]).toBe(prefixBytes + tail[m.which].length);
      expect(eof.has(m.which)).toBe(false);
      eof.add(m.which);
    } else if (m.pipe === "done") {
      for (const [pipe, fill] of [
        ["stdout", 65],
        ["stderr", 66],
      ] as const) {
        expect(
          Buffer.concat(chunks[pipe]).equals(
            Buffer.concat([
              Buffer.alloc(prefixBytes, fill),
              Buffer.from(tail[pipe]),
            ]),
          ),
        ).toBe(true);
      }
      expect({ eof: [...eof].sort(), receipt: m }).toMatchObject({
        eof: ["stderr", "stdout"],
        receipt: { quiet: true, failed: false, code: 0 },
      });
      break;
    }
  }
  await f.removed(group.pid, name);
  broker.groups.delete(group.pid);
});

test("withholding all output credit still fails quiet after the group exits", async () => {
  const f = fixture();
  const broker = rawBroker(f.cwd);
  await broker.next((m) => "ready" in m);
  const name = "undrained";
  const spec = {
    ...f.spec(name),
    args: [
      "-e",
      String.raw`
      require('node:fs').writeFileSync(process.argv[1], String(process.pid), { flag: 'wx' });
      process.stdout.write('uncredited stdout');
      process.stderr.write('uncredited stderr');
    `,
      name,
    ],
  };
  const id = 1;
  broker.send({ id, pipe: "open", spec });
  const group = await broker.next((m) => "pipe" in m && m.pipe === "group");
  if (!("pipe" in group) || group.pipe !== "group") throw new Error("No group");
  broker.send({ id, pipe: "admit" });
  const next = () =>
    broker.next(
      (m) =>
        "pipe" in m &&
        ["data", "eof", "exited", "groupGone", "done"].includes(m.pipe),
    );
  expect(await next()).toMatchObject({ pipe: "exited" });
  expect(await next()).toMatchObject({ pipe: "groupGone" });
  expect(await next()).toMatchObject({
    pipe: "done",
    quiet: false,
    failed: false,
    code: 0,
  });
  await f.removed(group.pid, name);
  broker.groups.delete(group.pid);
});

test("stalled reader and writer stay bounded without blocking a sibling or ordinary exec", async () => {
  const f = fixture();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  const stalled = f.start("stalled", "stalled");
  const pid = await f.identify(stalled, "stalled");
  const hadOutput = once(stalled.stdout, "readable", { signal: f.signal });
  let ack: Error | null | undefined;
  let settled = false;
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 1);
  const wrote = new Promise<void>((resolve) => {
    expect(
      stalled.stdin.write(bytes, (error) => {
        settled = true;
        ack = error;
        resolve();
      }),
    ).toBe(false);
  });
  await hadOutput;
  const sibling = f.start("sibling");
  const siblingPid = await f.identify(sibling, "sibling");
  expect(await f.ordinary()).toMatchObject({
    error: null,
    stdout: String(await spawnBrokerPidForTests()),
  });
  expect(settled).toBe(false);
  expect(stalled.stdout.readableLength).toBeLessThanOrEqual(64 * 1024);
  stalled.kill("SIGTERM");
  expect(await stalled.done).toMatchObject({
    failed: true,
    quiet: true,
    signal: "SIGKILL",
  });
  await wrote;
  expect(ack?.message).toBe("Brokered piped process failed.");
  await f.removed(pid, "stalled");
  expect(groupPresent(siblingPid)).toBe(true);
  const data = once(sibling.stdout, "data", { signal: f.signal });
  sibling.stdin.write(
    Buffer.from("after sibling termination"),
    () => undefined,
  );
  expect((await data)[0]).toEqual(Buffer.from("after sibling termination"));
  sibling.stdin.end();
  expect(await sibling.done).toMatchObject({
    failed: false,
    quiet: true,
    code: 0,
  });
  await f.removed(siblingPid, "sibling");
});

test("broker SIGKILL fences the missing receipt, kills the recorded group and never replays", async () => {
  const f = fixture();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  const broker = (await spawnBrokerPidForTests())!;
  const child = f.start("lost", "stalled");
  const pid = await f.identify(child, "lost");
  expect(broker).toBeGreaterThan(1);
  expect(broker).not.toBe(process.pid);
  const exited = brokerExitSignalForTests(broker, f.signal);
  void exited.catch(() => undefined);
  process.kill(broker, "SIGKILL");
  expect(await child.done).toMatchObject({ quiet: false, failed: true });
  await f.removed(pid, "lost");
  // Pipe loss can fence a target before Node reports the broker's exit.
  expect(await exited).toBe("SIGKILL");
  expect(await pipedSpawnBrokerReady()).toBe(true);
  expect(await spawnBrokerPidForTests()).not.toBe(broker);
  const next = f.start("next");
  const nextPid = await f.identify(next, "next");
  next.stdin.end();
  expect(await next.done).toMatchObject({ quiet: true, failed: false });
  await f.removed(nextPid, "next");
  expect(readFileSync(join(f.cwd, "lost"), "utf8")).toBe(String(pid));
});

test("server pipe loss makes the broker kill and reap an admitted target", async () => {
  const f = fixture();
  const broker = rawBroker(f.cwd);
  await broker.next((m) => "ready" in m);
  broker.send({ id: 1, pipe: "open", spec: f.spec("pipe-lost", "stalled") });
  const group = await broker.next((m) => "pipe" in m && m.pipe === "group");
  if (!("pipe" in group) || group.pipe !== "group") throw new Error("No group");
  broker.send({ id: 1, pipe: "admit" });
  broker.send({ id: 1, pipe: "credit", which: "stderr" });
  await broker.next((m) => "pipe" in m && m.pipe === "data");
  expect(readFileSync(join(f.cwd, "pipe-lost"), "utf8")).toBe(
    String(group.pid),
  );
  broker.child.stdin.destroy();
  await broker.closed;
  await f.removed(group.pid, "pipe-lost");
  broker.groups.delete(group.pid);
});

test("kills a pipe-holding descendant and does not lose the leader's last bytes", async () => {
  const f = fixture();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  const child = f.start("tree", "descendant");
  const data = once(child.stdout, "data", { signal: f.signal });
  const pid = await f.identify(child, "tree");
  expect((await data)[0]).toEqual(Buffer.from("final"));
  const descendant = Number(
    readFileSync(join(f.cwd, "tree-descendant"), "utf8"),
  );
  expect(descendant).toBeGreaterThan(1);
  expect(descendant).not.toBe(pid);
  expect(await child.done).toMatchObject({
    quiet: true,
    failed: false,
    code: 0,
  });
  expect(groupPresent(pid)).toBe(false);
  await f.removed(pid, "tree");
});

test("reports early stdout EOF separately from leader and group exit", async () => {
  const f = fixture();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  const child = f.start("early", "early-eof");
  const eof = once(child.stdout, "end", { signal: f.signal });
  child.stdout.resume();
  const pid = await f.identify(child, "early");
  await eof;
  expect(groupPresent(pid)).toBe(true);
  child.kill("SIGTERM");
  expect(await child.done).toMatchObject({ quiet: true, failed: true });
  await f.removed(pid, "early");
});
