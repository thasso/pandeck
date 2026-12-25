import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { brokerExecFile } from "./spawnBroker.ts";

const refs = vi.hoisted(() => ({ pipes: 0, events: [] as number[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      if (args[0] !== process.execPath || !args[2]?.detached || !child.stdout)
        return child;
      ++refs.pipes;
      // A new stdout pipe starts referenced. Repeated ref() increments its
      // count on Bun, unlike Node. Model that count on both runtimes, and
      // forward only the actual liveness transitions to the underlying pipe.
      const pipe = child.stdout as typeof child.stdout & {
        ref(): void;
        unref(): void;
      };
      let count = 1;
      const ref = pipe.ref.bind(pipe);
      const unref = pipe.unref.bind(pipe);
      pipe.ref = () => {
        if (++count === 1) ref();
        refs.events.push(count);
      };
      pipe.unref = () => {
        if (count > 0 && --count === 0) unref();
        refs.events.push(count);
      };
      return child;
    },
  };
});

test("the broker holds one pipe ref through queued and in-flight work and releases it when idle", async () => {
  const run = (text: string, signal?: AbortSignal) =>
    brokerExecFile({
      file: "printf",
      args: ["%s", text],
      cwd: process.cwd(),
      env: process.env,
      maxBuffer: 1024,
      encoding: "utf8",
      ...(signal ? { signal } : {}),
    });

  const abort = new AbortController();
  const cancelled = run("cancelled", abort.signal);
  abort.abort();
  assert.equal((await cancelled).error?.code, "ABORT_ERR");
  const afterCancellation = refs.events.slice();

  const queued = await Promise.all([run("one"), run("two")]);
  const afterQueue = refs.events.slice();
  const inFlight = await Promise.all([run("three"), run("four")]);
  assert.deepEqual(
    [...queued, ...inFlight].map(({ error, stdout }) => [error, stdout]),
    ["one", "two", "three", "four"].map((text) => [null, text]),
  );
  assert.equal(refs.pipes, 1);
  assert.deepEqual(
    { afterCancellation, afterQueue, afterInFlight: refs.events },
    {
      afterCancellation: [0, 1, 0],
      afterQueue: [0, 1, 0, 1, 0],
      afterInFlight: [0, 1, 0, 1, 0, 1, 0],
    },
  );
});
