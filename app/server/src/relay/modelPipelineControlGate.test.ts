import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "vitest";
import { requireUngatedControl } from "./modelPipelineControlGate.ts";

const entry = new URL("./modelPipelineControlFault.ts", import.meta.url);

test.each(["assertion", "no-op", "crash", "timeout"] as const)(
  "the ungated control rejects a real child %s fault",
  async (fault) => {
    const scratch = await mkdtemp(join(tmpdir(), "model-pipeline-fault-"));
    const ran = join(scratch, "ran");
    try {
      await assert.rejects(
        requireUngatedControl(entry, {
          args: [fault, ran],
          ...(fault === "timeout" ? { timeout: 2_000 } : {}),
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          const child = error as Error & {
            code?: number | string;
            path?: string;
            stderr?: string;
            signal?: string;
            killed?: boolean;
          };
          if (fault === "assertion") {
            assert.equal(child.code, 1);
            assert.match(
              child.stderr ?? "",
              /AssertionError.*forced child assertion/,
            );
          } else if (fault === "no-op") {
            assert.equal(child.code, "ENOENT");
            assert.equal(basename(child.path ?? ""), "requests.json");
          } else {
            assert.equal(child.signal, "SIGKILL");
            assert.equal(child.killed, fault === "timeout");
          }
          return true;
        },
      );
      // A startup failure cannot stand in for the selected fault. The marker
      // is written in the OS child immediately before it executes the fault.
      const marker = await readFile(ran, "utf8");
      const match = /^(\S+) ([1-9][0-9]*)\n$/.exec(marker);
      assert.ok(match);
      assert.equal(match[1], fault);
      const pid = Number(match[2]);
      assert.notEqual(pid, process.pid);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
