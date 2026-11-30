/**
 * The allocator guard (Task-1447 D28, D33): the decision for all four
 * combinations of the setting and the loop marker, the in-place re-exec's
 * exact executable, arguments and environment, the fixed refusals, and the
 * edge's copy pinned to the relay's. The packaged proof that the shipping
 * entries re-execute (and `git-credential` does not) is
 * `scripts/bun-git-push-check.mjs`'s allocator step.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import * as edge from "./gatewayEdgeAllocator.ts";
import * as relay from "./relay/allocatorGuard.ts";

const code = (file: string) => {
  const text = readFileSync(join(import.meta.dirname, file), "utf8");
  return text.slice(text.indexOf("const SETTING"));
};

test("allocator guard: the edge's copy is the relay's code byte for byte", () => {
  assert.equal(
    code("gatewayEdgeAllocator.ts"),
    code("relay/allocatorGuard.ts"),
  );
});

const REFUSAL =
  "allocator: MIMALLOC_PURGE_DELAY=0 is missing after the re-exec; not starting.\n";
const NO_REEXEC =
  "allocator: cannot re-execute with MIMALLOC_PURGE_DELAY=0; not starting.\n";

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function fakeProcess(
  env: Record<string, string>,
  execve: "ok" | "throws" | "missing" = "ok",
) {
  const calls: {
    file: string;
    args: string[];
    env: object;
    writtenBefore: number;
  }[] = [];
  const written: string[] = [];
  const proc: relay.AllocatorProcess = {
    env,
    execPath: "/opt/bun/bin/bun",
    argv0: "bun",
    argv: ["/opt/bun/bin/bun", "/srv/relay.js", "run", "--port", "8790"],
    execArgv: ["--an-exec-arg"],
    ...(execve === "missing"
      ? {}
      : {
          // A real execve never returns: this one does, so the guard goes
          // on to its refusal, which only the "throws" case means.
          execve: ((file: string, args: string[], next: object) => {
            calls.push({
              file,
              args,
              env: next,
              writtenBefore: written.length,
            });
            if (execve === "throws") throw new Error("ENOEXEC");
          }) as unknown as NonNullable<relay.AllocatorProcess["execve"]>,
        }),
    stderr: { write: (text: string) => written.push(text) },
    exit: (status: number): never => {
      throw new Exit(status);
    },
  };
  const run = (guard: typeof relay.ensureAllocatorSetting): number | null => {
    try {
      guard(proc);
      return null;
    } catch (err) {
      if (err instanceof Exit) return err.code;
      throw err;
    }
  };
  return { proc, calls, written, run };
}

for (const [name, guard] of [
  ["relay", relay],
  ["edge", edge],
] as const) {
  test(`allocator guard (${name}): the decision for each combination of setting and marker`, () => {
    const cases: [Record<string, string>, "run" | "reexec" | "refuse"][] = [
      [{}, "reexec"],
      [{ MIMALLOC_PURGE_DELAY: "0" }, "run"],
      [{ MIMALLOC_PURGE_DELAY: "0", PANDECK_ALLOCATOR_REEXEC: "1" }, "run"],
      [{ PANDECK_ALLOCATOR_REEXEC: "1" }, "refuse"],
      // Not the setting: another delay is re-executed with 0, and with the
      // marker it is the same refusal.
      [{ MIMALLOC_PURGE_DELAY: "10" }, "reexec"],
      [{ MIMALLOC_PURGE_DELAY: "10", PANDECK_ALLOCATOR_REEXEC: "1" }, "refuse"],
    ];
    for (const [env, want] of cases) {
      const p = fakeProcess(env);
      const exit = p.run(guard.ensureAllocatorSetting);
      const got = exit === null ? "run" : p.calls.length ? "reexec" : "refuse";
      assert.equal(got, want, JSON.stringify(env));
    }
  });

  test(`allocator guard (${name}): with the setting it returns and re-executes nothing, with or without the marker`, () => {
    for (const env of [
      { MIMALLOC_PURGE_DELAY: "0" },
      { MIMALLOC_PURGE_DELAY: "0", PANDECK_ALLOCATOR_REEXEC: "1" },
    ]) {
      const p = fakeProcess(env);
      assert.equal(p.run(guard.ensureAllocatorSetting), null);
      assert.deepEqual(p.calls, []);
      assert.deepEqual(p.written, []);
    }
  });

  test(`allocator guard (${name}): without either it re-executes once in place: same executable and arguments, the environment plus the setting and the marker`, () => {
    const p = fakeProcess({ HOME: "/home/x", MIMALLOC_PURGE_DELAY: "10" });
    p.run(guard.ensureAllocatorSetting);
    assert.deepEqual(p.calls, [
      {
        file: "/opt/bun/bin/bun",
        args: [
          "bun",
          "--an-exec-arg",
          "/srv/relay.js",
          "run",
          "--port",
          "8790",
        ],
        env: {
          HOME: "/home/x",
          MIMALLOC_PURGE_DELAY: "0",
          PANDECK_ALLOCATOR_REEXEC: "1",
        },
        writtenBefore: 0,
      },
    ]);
  });

  test(`allocator guard (${name}): the marker without the setting is a fixed refusal and exit 1, never another re-exec`, () => {
    const p = fakeProcess({ PANDECK_ALLOCATOR_REEXEC: "1" });
    assert.equal(p.run(guard.ensureAllocatorSetting), 1);
    assert.deepEqual(p.calls, []);
    assert.deepEqual(p.written, [REFUSAL]);
  });

  test(`allocator guard (${name}): no execve, or a failing one, is a fixed refusal and exit 1, never a spawned child`, () => {
    for (const kind of ["missing", "throws"] as const) {
      const p = fakeProcess({}, kind);
      assert.equal(p.run(guard.ensureAllocatorSetting), 1);
      assert.equal(p.calls.length, kind === "throws" ? 1 : 0);
      assert.deepEqual(p.written, [NO_REEXEC]);
    }
  });
}
