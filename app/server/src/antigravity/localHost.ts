import { type ChildProcess, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { isatty } from "node:tty";
import { type AccountSlot, checkAbort } from "./accountHost.ts";
import { bindAntigravitySlotPaths } from "./slotPaths.ts";

type Limits = Parameters<AccountSlot["confirmQuiet"]>[0];
const TERM_GRACE_MS = 150;
const SETTLE_MS = 1_000;

async function waitUntil(check: () => boolean, ms: number) {
  const until = performance.now() + ms;
  while (!check()) {
    const left = until - performance.now();
    if (left <= 0) return false;
    await delay(Math.min(left, 20));
  }
  return true;
}

/** Observes the leader without reading ACP pipes. Only the owner reads those. */
function trackChild(child: ChildProcess, pgid: number, capture: boolean) {
  let leaderDone = false;
  let groupGone = false;
  let failed = false;
  let stopping = false;
  let escalated = false;
  let settle!: (quiet: boolean) => void;
  const done = new Promise<boolean>((resolve) => (settle = resolve));

  function signalGroup(signal: NodeJS.Signals | 0) {
    if (groupGone) return;
    try {
      process.kill(-pgid, signal);
    } catch (error) {
      // Once the group is gone, never use that group number again.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") groupGone = true;
    }
  }

  function killRemaining() {
    if (!escalated) {
      escalated = true;
      signalGroup("SIGKILL");
    }
  }

  function stop() {
    if (!stopping) {
      stopping = true;
      void (async () => {
        if (!leaderDone) {
          signalGroup("SIGTERM");
          await waitUntil(() => leaderDone || groupGone, TERM_GRACE_MS);
        }
        // Exit of the leader does not imply its group or pipes are gone.
        killRemaining();
        const quiet = await waitUntil(() => {
          if (leaderDone) signalGroup(0);
          return leaderDone && groupGone;
        }, SETTLE_MS);
        const drained =
          !capture ||
          (await waitUntil(
            () => child.stdout!.closed && child.stderr!.closed,
            SETTLE_MS,
          ));
        if (!quiet || !drained) {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
        settle(quiet && drained);
      })();
    }
    return done;
  }

  function fail() {
    failed = true;
    void stop();
  }

  child.on("error", fail);
  child.once("exit", () => {
    leaderDone = true;
    // Don't wait out the TERM grace once the leader has exited.
    if (stopping) killRemaining();
    else void stop();
  });
  child.stdin?.on("error", fail);
  child.stdout?.on("error", fail);
  child.stderr?.on("error", fail);
  return { done, stop, fail, failed: () => failed };
}

async function requireReceipt(
  run: ReturnType<typeof trackChild>,
  { signal, timeoutMs }: Limits,
) {
  const expires = performance.now() + timeoutMs;
  const abort = addAbortListener(signal, run.fail);
  const timer = setTimeout(run.fail, timeoutMs);
  try {
    if (
      !(await run.done) ||
      run.failed() ||
      signal.aborted ||
      performance.now() >= expires
    )
      throw new Error("Antigravity local command did not complete.");
  } finally {
    clearTimeout(timer);
    abort[Symbol.dispose]();
  }
}

/**
 * Standalone Node host only, never the running server's execution path. The
 * caller trusts the CLI and owns the root and any borrowed read/write TTY.
 */
export function createLocalAntigravityHost({
  cli: cliInput,
  profileRoot,
  operatorTerminal,
}: {
  cli: string;
  profileRoot: string;
  operatorTerminal?: () => number | undefined;
}) {
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw new Error("Antigravity local execution requires Linux or macOS.");
  if (process.permission)
    throw new Error(
      "Antigravity local execution requires unrestricted Node spawn.",
    );
  const bindPaths = bindAntigravitySlotPaths(cliInput, profileRoot);

  function bind(id: string, fresh: boolean): AccountSlot {
    const { cli, home, workspace } = bindPaths(id, fresh);

    let active: ReturnType<typeof trackChild> | undefined;
    let fenced = false;
    function start<T extends ChildProcess>(launch: () => T, capture = false) {
      if (fenced || active)
        throw new Error("Antigravity local slot is not quiet.");
      let child: T;
      try {
        child = launch();
      } catch {
        throw new Error("Antigravity local child could not be launched.");
      }
      const pgid = child.pid;
      if (!pgid) {
        // Node assigns pid synchronously on success. A failed spawn queues an
        // error but may return before creating any stdio. No child to track.
        child.once("error", () => undefined);
        throw new Error("Antigravity local child could not be launched.");
      }
      const run = trackChild(child, pgid, capture);
      active = run;
      void run.done.then((quiet) => {
        if (!quiet) fenced = true;
        active = undefined;
      });
      return { child, run };
    }

    // The account owner supplies the fixed argv. It cannot change local paths.
    const options = (cwd: string) => ({
      cwd,
      detached: true,
      // Node otherwise forwards this variable even with a replacement env.
      env: { HOME: home, NODE_V8_COVERAGE: undefined },
    });

    return Object.freeze({
      isolationId: id,
      cli,
      home,
      workspace,
      launch(command) {
        return start(() =>
          spawn(cli, command.args, { ...options(workspace), stdio: "pipe" }),
        ).child;
      },
      async exec(command) {
        checkAbort(command.signal);
        const { child, run } = start(
          () =>
            spawn(cli, command.args, {
              ...options(home),
              stdio: ["ignore", "pipe", "pipe"],
            }),
          true,
        );
        const outputs = [child.stdout, child.stderr].map((pipe) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          pipe.on("data", (part: Buffer) => {
            if (run.failed()) return;
            bytes += part.length;
            if (bytes > command.maxOutputBytes) run.fail();
            else chunks.push(part);
          });
          return { pipe, chunks };
        });
        await requireReceipt(run, command);
        const [out, err] = outputs;
        if (!out!.pipe.readableEnded || !err!.pipe.readableEnded)
          throw new Error("Antigravity local capture did not complete.");
        return {
          exitCode: child.exitCode,
          stdout: Buffer.concat(out!.chunks),
          stderr: Buffer.concat(err!.chunks),
        };
      },
      async privateLogin(command) {
        checkAbort(command.signal);
        let fd: number | undefined;
        try {
          if (fresh) fd = operatorTerminal?.();
          if (
            fd === undefined ||
            !Number.isInteger(fd) ||
            fd < 3 ||
            !isatty(fd)
          )
            throw new Error();
        } catch {
          throw new Error(
            "Antigravity local login requires a private operator terminal and a fresh slot.",
          );
        }
        const { child, run } = start(() =>
          spawn(cli, command.args, { ...options(home), stdio: [fd, fd, fd] }),
        );
        await requireReceipt(run, command);
        return child.exitCode;
      },
      async confirmQuiet({ signal, timeoutMs }) {
        if (fenced) return false;
        if (!active) return !signal.aborted;
        const run = active;
        const expires = performance.now() + timeoutMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort: ReturnType<typeof addAbortListener> | undefined;
        try {
          const cancelled = new Promise<false>((resolve) => {
            abort = addAbortListener(signal, () => resolve(false));
            timer = setTimeout(() => resolve(false), timeoutMs);
          });
          if (
            (await Promise.race([run.stop(), cancelled])) &&
            !signal.aborted &&
            performance.now() < expires
          )
            return true;
          fenced = true;
          return false;
        } finally {
          clearTimeout(timer);
          abort?.[Symbol.dispose]();
        }
      },
    } satisfies AccountSlot);
  }

  return Object.freeze({
    createSlot: (id: string) => bind(id, true),
    adoptSlot: (id: string) => bind(id, false),
  });
}
