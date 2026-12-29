import { addAbortListener } from "node:events";
import { finished } from "node:stream/promises";
import { brokerPipedChild, pipedSpawnBrokerReady } from "../spawnBroker.ts";
import { type AccountSlot, CAPTURE_BYTES, checkAbort } from "./accountHost.ts";
import { QUOTA_CAPTURE_BYTES } from "./quota.ts";
import { bindAntigravitySlotPaths } from "./slotPaths.ts";

type Command = Parameters<AccountSlot["launch"]>[0];
const ACP = ["acp", "--disable-telemetry", "--process-per-session"];
const CAPTURES = [
  { args: ["login", "--status"], limit: CAPTURE_BYTES },
  { args: ["logout"], limit: CAPTURE_BYTES },
  { args: ["usage", "--json"], limit: QUOTA_CAPTURE_BYTES },
];

function sameArgs(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && b.every((arg, i) => a[i] === arg);
}

/** Internal adoption only. No account discovery, provisioning or login. */
export async function createBrokerAntigravityHost({
  cli: cliInput,
  profileRoot,
  suppressDiagnostics = false,
}: {
  cli: string;
  profileRoot: string;
  suppressDiagnostics?: boolean;
}) {
  const bindPaths = bindAntigravitySlotPaths(cliInput, profileRoot);
  if (!(await pipedSpawnBrokerReady({ suppressDiagnostics })))
    throw new Error("Antigravity process broker unavailable.");

  function adoptSlot(id: string): AccountSlot {
    const { cli, home, workspace } = bindPaths(id, false);
    let active: ReturnType<typeof brokerPipedChild> | undefined;
    let fenced = false;

    function checkBinding(command: Command, cwd: string) {
      if (
        command.file !== cli ||
        command.cwd !== cwd ||
        command.env.HOME !== home
      )
        throw new Error("Invalid Antigravity broker command.");
    }

    function start(args: readonly string[], cwd: string) {
      if (fenced || active)
        throw new Error("Antigravity broker slot is not quiet.");
      const child = brokerPipedChild({ file: cli, args, home, cwd });
      active = child;
      void child.done.then(({ quiet }) => {
        if (!quiet) fenced = true;
        active = undefined;
      });
      return child;
    }

    return Object.freeze({
      isolationId: id,
      cli,
      home,
      workspace,
      launch(command) {
        checkBinding(command, workspace);
        if (!sameArgs(command.args, ACP))
          throw new Error("Invalid Antigravity broker command.");
        return start(ACP, workspace);
      },
      async exec(command) {
        const { signal, timeoutMs, maxOutputBytes } = command;
        checkAbort(signal);
        checkBinding(command, home);
        const spec = CAPTURES.find(({ args }) => sameArgs(command.args, args));
        if (
          !spec ||
          !Number.isSafeInteger(maxOutputBytes) ||
          maxOutputBytes < 0 ||
          maxOutputBytes > spec.limit ||
          !Number.isSafeInteger(timeoutMs) ||
          timeoutMs <= 0 ||
          timeoutMs > 2 ** 31 - 1
        )
          throw new Error("Invalid Antigravity broker command.");
        const expires = performance.now() + timeoutMs;
        const child = start(spec.args, home);
        let failed = false;
        const cancel = () => {
          failed = true;
          child.kill("SIGTERM");
        };
        const abort = addAbortListener(signal, cancel);
        const timer = setTimeout(cancel, timeoutMs);
        const capture = async (pipe: typeof child.stdout) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          pipe.on("data", (part: Buffer) => {
            if (failed) return;
            bytes += part.length;
            if (bytes > maxOutputBytes) cancel();
            else chunks.push(part);
          });
          await finished(pipe, { cleanup: true });
          return Buffer.concat(chunks);
        };
        try {
          // Observe the drain and child receipt separately. Early close on
          // failure must not release the command before cleanup settles.
          const drained = Promise.all([
            capture(child.stdout),
            capture(child.stderr),
          ]).catch(() => undefined);
          child.stdin.end();
          const receipt = await child.done;
          const outputs = await drained;
          if (
            failed ||
            signal.aborted ||
            performance.now() >= expires ||
            !receipt.quiet ||
            receipt.failed ||
            !outputs
          )
            throw new Error("Antigravity broker capture did not complete.");
          return {
            exitCode: receipt.code,
            stdout: outputs[0],
            stderr: outputs[1],
          };
        } finally {
          clearTimeout(timer);
          abort[Symbol.dispose]();
        }
      },
      async privateLogin() {
        throw new Error(
          "Antigravity broker slots do not support private login.",
        );
      },
      async confirmQuiet({ signal, timeoutMs }) {
        if (fenced) return false;
        if (!active) return !signal.aborted;
        const child = active;
        const expires = performance.now() + timeoutMs;
        let timer: NodeJS.Timeout | undefined;
        let abort: ReturnType<typeof addAbortListener> | undefined;
        try {
          const cancelled = new Promise<false>((resolve) => {
            abort = addAbortListener(signal, () => resolve(false));
            timer = setTimeout(() => resolve(false), timeoutMs);
          });
          child.kill("SIGTERM");
          const quiet = await Promise.race([
            child.done.then((receipt) => receipt.quiet),
            cancelled,
          ]);
          if (quiet && !signal.aborted && performance.now() < expires)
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
  return Object.freeze({ adoptSlot });
}
