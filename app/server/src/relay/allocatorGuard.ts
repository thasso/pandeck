/**
 * The allocator setting of the long-running packaged processes (Task-1447
 * D28): `relay.js run` and `gateway-edge.js` run with mimalloc's
 * `MIMALLOC_PURGE_DELAY=0`, so memory a burst of traffic freed goes back to
 * the system at once instead of after mimalloc's delay. mimalloc reads its
 * options when the process starts, so a process started without it replaces
 * itself, once, with the same executable, arguments and environment plus
 * that setting and the loop marker `PANDECK_ALLOCATOR_REEXEC=1`
 * (`process.execve`: in place, same PID, so a service manager sees the same
 * process). The entry calls this before any other work: the new image keeps
 * every descriptor not opened close-on-exec.
 *
 * - setting present (`MIMALLOC_PURGE_DELAY=0`), with or without the marker:
 *   it runs, also with an operator's own setting;
 * - neither: it re-executes;
 * - the marker without the setting: the re-executed process still lacks it;
 *   it writes `ALLOCATOR_REFUSAL` and exits 1, never re-executing again;
 * - a runtime without `process.execve`, or an `execve` that fails, writes
 *   `ALLOCATOR_NO_REEXEC` and exits 1: never a spawned child instead.
 *
 * `gatewayEdgeAllocator.ts` is this file's copy for the edge, whose imports
 * may not reach `relay/` (`workerBoundary.test.ts`); `allocatorGuard.test.ts`
 * pins their code, from `SETTING` on, byte for byte.
 */

const SETTING = "MIMALLOC_PURGE_DELAY";
const MARKER = "PANDECK_ALLOCATOR_REEXEC";

const ALLOCATOR_REFUSAL =
  "allocator: MIMALLOC_PURGE_DELAY=0 is missing after the re-exec; not starting.\n";
const ALLOCATOR_NO_REEXEC =
  "allocator: cannot re-execute with MIMALLOC_PURGE_DELAY=0; not starting.\n";

type AllocatorDecision = "run" | "reexec" | "refuse";

function allocatorDecision(
  env: Readonly<Record<string, string | undefined>>,
): AllocatorDecision {
  if (env[SETTING] === "0") return "run";
  return env[MARKER] === undefined ? "reexec" : "refuse";
}

/** The parts of `process` the guard uses; tests pass their own. */
export interface AllocatorProcess {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execPath: string;
  readonly argv0: string;
  readonly argv: readonly string[];
  readonly execArgv: readonly string[];
  readonly execve?: (
    file: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => never;
  readonly stderr: { write(text: string): unknown };
  exit(code: number): never;
}

/** Returns only when the setting is in effect; else re-executes or exits. */
export function ensureAllocatorSetting(
  proc: AllocatorProcess = process as unknown as AllocatorProcess,
): void {
  const decision = allocatorDecision(proc.env);
  if (decision === "run") return;
  if (decision === "reexec" && typeof proc.execve === "function") {
    try {
      proc.execve(
        proc.execPath,
        [proc.argv0, ...proc.execArgv, ...proc.argv.slice(1)],
        { ...proc.env, [SETTING]: "0", [MARKER]: "1" },
      );
    } catch {
      // Falls through: never a spawned child instead.
    }
  }
  proc.stderr.write(
    decision === "refuse" ? ALLOCATOR_REFUSAL : ALLOCATOR_NO_REEXEC,
  );
  proc.exit(1);
}
