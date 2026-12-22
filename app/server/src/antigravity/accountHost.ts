import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { addAbortListener } from "node:events";
import { isAbsolute, resolve, sep } from "node:path";
import type { antigravityCommand } from "./profile.ts";
import { opaqueId } from "./protocol.ts";

type Command = ReturnType<typeof antigravityCommand>;
type Limits = Readonly<{ signal: AbortSignal; timeoutMs: number }>;
type Captured = Readonly<{
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}>;

/**
 * A trusted isolated host owns the executable, writable mounts and processes.
 * Callbacks are already bound. They use only the command's cwd, argv and
 * replacement environment, without a shell. Captured/terminal commands
 * enforce limits and settle on exit, including on failure. Confirmation proves
 * there are no remaining or pending launches for the slot, not just that a
 * signal was sent. The host fences unconfirmed slots independently.
 */
export type AccountSlot = Readonly<{
  isolationId: string;
  cli: string;
  home: string;
  workspace: string;
  launch: (command: Command) => ChildProcessWithoutNullStreams;
  exec: (
    command: Command & Limits & { readonly maxOutputBytes: number },
  ) => Promise<Captured>;
  privateLogin: (command: Command & Limits) => Promise<number | null>;
  confirmQuiet: (limits: Limits) => Promise<boolean>;
}>;

function canonical(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    isAbsolute(value) &&
    resolve(value) === value
  );
}

function overlaps(a: string, b: string): boolean {
  const prefix = (path: string) => (path.endsWith(sep) ? path : path + sep);
  return a === b || a.startsWith(prefix(b)) || b.startsWith(prefix(a));
}

export function captureSlot(slot: AccountSlot): AccountSlot {
  try {
    const {
      isolationId,
      cli,
      home,
      workspace,
      launch,
      exec,
      privateLogin,
      confirmQuiet,
    } = slot;
    if (
      opaqueId(isolationId) &&
      canonical(cli) &&
      canonical(home) &&
      canonical(workspace) &&
      !overlaps(home, workspace) &&
      !overlaps(cli, home) &&
      !overlaps(cli, workspace) &&
      typeof launch === "function" &&
      typeof exec === "function" &&
      typeof privateLogin === "function" &&
      typeof confirmQuiet === "function"
    ) {
      return Object.freeze({
        isolationId,
        cli,
        home,
        workspace,
        launch,
        exec,
        privateLogin,
        confirmQuiet,
      });
    }
  } catch {
    // Never expose a host exception or any values from the binding.
  }
  throw new Error("Invalid Antigravity account slot.");
}

export const CHECK_MS = 20_000;
export const LOGIN_MS = 600_000;
export const CAPTURE_BYTES = 32 * 1024;

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new Error("Antigravity account operation was aborted.");
}

/** A cancelled writer still has to settle; do not race the command's receipt. */
export async function boundedCommand<T>(
  timeoutMs: number,
  caller: AbortSignal | undefined,
  run: (limits: Limits) => Promise<T>,
  failure: string,
): Promise<T> {
  checkAbort(caller);
  const controller = new AbortController();
  const listener = caller && addAbortListener(caller, () => controller.abort());
  const expires = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  function checkDeadline() {
    checkAbort(caller);
    if (controller.signal.aborted || performance.now() >= expires)
      throw new Error("Antigravity account operation timed out.");
  }
  try {
    let result: T;
    try {
      result = await run({ signal: controller.signal, timeoutMs });
    } catch {
      checkDeadline();
      throw new Error(failure);
    }
    checkDeadline();
    return result;
  } finally {
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
  }
}

/** Unlike command receipts, a lost cleanup receipt permanently fences the slot. */
export async function confirmedQuiet(slot: AccountSlot): Promise<boolean> {
  const controller = new AbortController();
  const expires = performance.now() + CHECK_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<false>((done) => {
      timer = setTimeout(() => {
        done(false);
        controller.abort();
      }, CHECK_MS);
    });
    return (
      (await Promise.race([
        timeout,
        slot.confirmQuiet(
          Object.freeze({ signal: controller.signal, timeoutMs: CHECK_MS }),
        ),
      ])) === true && performance.now() < expires
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function withinOutputLimit(result: Captured, max: number): boolean {
  return (
    Buffer.isBuffer(result?.stdout) &&
    result.stdout.length <= max &&
    Buffer.isBuffer(result?.stderr) &&
    result.stderr.length <= max
  );
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const absent = "Error: not signed in; run 'agy login' to sign in\n";
const signedIn = /^Signed in as ([^\s]+) \(Google OAuth\)\.\n/;
const localPart =
  /^[a-z\d!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+/=?^_`{|}~-]+)*$/i;
const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const domain = new RegExp(`^(?:${label}\\.)+${label}$`, "i");

// null is positive absence. undefined is no usable evidence.
export function observedEmail(result: Captured): string | null | undefined {
  try {
    if (!withinOutputLimit(result, CAPTURE_BYTES)) return undefined;
    if (
      result.exitCode === 1 &&
      result.stdout.length === 0 &&
      decoder.decode(result.stderr) === absent
    )
      return null;
    if (result.exitCode !== 0 || result.stderr.length !== 0) return undefined;
    const text = decoder.decode(result.stdout);
    const match = signedIn.exec(text);
    const email = match?.[1];
    if (!email || match[0] !== text || email.length > 254) return undefined;
    const [local, host, extra] = email.split("@");
    if (
      extra === undefined &&
      local &&
      local.length <= 64 &&
      host &&
      localPart.test(local) &&
      domain.test(host)
    )
      return email;
  } catch {
    // A malformed receipt is not evidence that the CLI is signed in or out.
  }
  return undefined;
}
