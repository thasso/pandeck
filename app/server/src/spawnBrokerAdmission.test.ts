import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import {
  brokerExecFile,
  brokerPipedChild,
  pipedSpawnBrokerReady,
} from "./spawnBroker.ts";
import { PIPE_RUN_LIMIT, PIPE_SETTLE_MS } from "./spawnBrokerPipesScript.ts";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

const helpers: ChildProcess[] = [];
afterEach(() => {
  try {
    for (const helper of helpers.splice(0)) {
      helper.emit("exit", null, "SIGKILL");
      helper.stdin?.destroy();
      helper.stdout?.destroy();
    }
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

/** A ready helper whose reads and replies are controlled by the test. No child is spawned. */
async function transport() {
  const helper = new ChildProcess();
  helpers.push(helper);
  const stdin = Object.assign(new PassThrough(), {
    ref: vi.fn(),
    unref: vi.fn(),
  });
  const stdout = new PassThrough();
  Object.assign(helper, { stdin, stdout });
  vi.mocked(spawn).mockReturnValueOnce(helper);
  const pending = pipedSpawnBrokerReady();
  const reply = (frame: object) => stdout.write(`${JSON.stringify(frame)}\n`);
  reply({ ready: true });
  expect(await pending).toBe(true);
  const read = () => {
    const queued = stdin.read() as Buffer | null;
    return queued
      ? (queued
          .toString()
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)) as Array<{
          id: number;
          pipe?: string;
        }>)
      : [];
  };
  const done = (id: number, failed: boolean) =>
    reply({ pipe: "done", id, quiet: true, failed, code: null, signal: null });
  return { helper, stdin, read, reply, done };
}

const spec = { file: process.execPath, cwd: "/", home: "/", args: [] };

test("abandoned sends still occupy admission until the stalled helper answers", async () => {
  vi.stubEnv("ASSISTANT_SPAWN_BROKER", "1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const broker = await transport();

  const unsent = Array.from({ length: PIPE_RUN_LIMIT }, () => {
    const child = brokerPipedChild(spec);
    child.kill("SIGTERM");
    return child.done;
  });
  for (const receipt of await Promise.all(unsent))
    expect(receipt).toMatchObject({ quiet: true, failed: true });
  expect(broker.read()).toEqual([]);

  // Leave the entire batch in the transport. Local cancellation may end the
  // handles, but the helper has neither read nor answered any of the opens.
  const batch = Array.from({ length: PIPE_RUN_LIMIT }, () =>
    brokerPipedChild(spec),
  );
  await Promise.resolve();
  for (const child of batch) child.kill("SIGTERM");
  broker.stdin.unref.mockClear();
  await vi.advanceTimersByTimeAsync(PIPE_SETTLE_MS);
  for (const receipt of await Promise.all(batch.map((child) => child.done)))
    expect(receipt).toMatchObject({ quiet: false, failed: true });
  expect(broker.stdin.unref).toHaveBeenCalled();
  expect(await pipedSpawnBrokerReady()).toBe(true);
  for (let i = 0; i < PIPE_RUN_LIMIT * 2; i++)
    expect(() => brokerPipedChild(spec)).toThrow(/unavailable/);

  const frames = broker.read();
  const opens = frames.filter((frame) => frame.pipe === "open");
  expect(opens).toHaveLength(PIPE_RUN_LIMIT);
  expect(frames.slice(PIPE_RUN_LIMIT)).toEqual(
    opens.map(({ id }) => ({ id, pipe: "stop", force: false })),
  );
  const abandoned = opens[0]!.id;
  const expired = batch[0]!;
  const close = vi.fn();
  expired.on("close", close);
  const signalGroup = vi.spyOn(process, "kill").mockReturnValue(true);
  broker.reply({ id: abandoned, pipe: "group", pid: 123 });
  broker.reply({ id: abandoned, pipe: "active" });
  expect(() => brokerPipedChild(spec)).toThrow(/unavailable/);
  expect(broker.read()).toEqual([]);
  expect(signalGroup).not.toHaveBeenCalled();

  // Ordinary work can still run before any abandoned request receives done.
  const ordinary = brokerExecFile({
    ...spec,
    env: {},
    maxBuffer: 8,
    encoding: "utf8",
  });
  const [request] = broker.read();
  expect(request).toHaveProperty("id");
  broker.reply({ id: request!.id, stdout: "ok", stderr: "" });
  expect(await ordinary).toEqual({ error: null, stdout: "ok", stderr: "" });

  broker.done(abandoned, true);
  expect(close).not.toHaveBeenCalled();
  expect(await expired.done).toMatchObject({ quiet: false, failed: true });
  const fresh = brokerPipedChild(spec);
  broker.done(abandoned, true); // A duplicate receipt cannot release another slot.
  expect(() => brokerPipedChild(spec)).toThrow(/unavailable/);
  await Promise.resolve();
  const [open] = broker.read();
  expect(open).toMatchObject({ pipe: "open" });
  broker.done(open!.id, true); // A terminal rejection without a PID also retires capacity.
  expect(await fresh.done).toMatchObject({ quiet: true, failed: true });

  broker.helper.emit("exit", null, "SIGKILL");
  const next = await transport();
  const replacement = Array.from({ length: PIPE_RUN_LIMIT }, () =>
    brokerPipedChild(spec),
  );
  await Promise.resolve();
  const replacementFrames = next.read();
  expect(replacementFrames).toHaveLength(PIPE_RUN_LIMIT);
  broker.done(opens[1]!.id, true);
  expect(() => brokerPipedChild(spec)).toThrow(/unavailable/);
  for (const frame of replacementFrames) next.done(frame.id, true);
  for (const child of replacement)
    expect(await child.done).toMatchObject({ quiet: true, failed: true });
});
