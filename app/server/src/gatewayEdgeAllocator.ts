/**
 * The edge's copy of `relay/allocatorGuard.ts` (Task-1447 D28), the
 * allocator guard `gateway-edge.js` runs first: the edge's imports may not
 * reach `relay/` (`workerBoundary.test.ts`), and `allocatorGuard.test.ts`
 * pins the code, from `SETTING` on, to the relay's byte for byte. The
 * contract is that file's comment.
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
