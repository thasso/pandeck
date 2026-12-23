import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { opaqueId } from "./protocol.ts";
import { readQuota } from "./quota.ts";
import { openAcpSession } from "./session.ts";

type Command = Readonly<{
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<{ HOME: string }>;
}>;
type Launch = (command: Command) => ChildProcessWithoutNullStreams;
type RunQuota = Parameters<typeof readQuota>[1];
type Exec = (
  command: Command & Parameters<RunQuota>[0],
) => ReturnType<RunQuota>;

function absolute(value: unknown): value is string {
  return (
    typeof value === "string" && !value.includes("\0") && isAbsolute(value)
  );
}

export function antigravityCommand(
  cli: string,
  home: string,
  cwd: string,
  ...args: string[]
): Command {
  return Object.freeze({
    file: cli,
    args: Object.freeze(args),
    cwd,
    env: Object.freeze({ HOME: home }),
  });
}

/**
 * Internal only. The trusted host supplies a private profile directory,
 * validates executable and directory bindings, and owns process cleanup.
 * Commands may not inherit ambient environment or use a shell. Pass a new
 * key after a login change.
 */
export function bindAntigravityProfile(context: {
  profileKey: string;
  home: string;
  cli: string;
}) {
  const { profileKey, home, cli } = context;
  if (!opaqueId(profileKey) || !absolute(home) || !absolute(cli)) {
    throw new Error("Invalid Antigravity profile binding.");
  }
  const command = (cwd: string, ...args: string[]) =>
    antigravityCommand(cli, home, cwd, ...args);
  return Object.freeze({
    async open(options: Parameters<typeof openAcpSession>[1], launch: Launch) {
      return openAcpSession(profileKey, options, (cwd) => {
        if (!absolute(cwd) || resolve(cwd) === resolve(home))
          throw new Error("Invalid Antigravity workspace binding.");
        try {
          return launch(
            command(cwd, "acp", "--disable-telemetry", "--process-per-session"),
          );
        } catch {
          throw new Error("Antigravity ACP child could not be launched.");
        }
      });
    },
    readQuota(exec: Exec, options?: Parameters<typeof readQuota>[2]) {
      const spec = command(home, "usage", "--json");
      return readQuota(
        profileKey,
        (limits) => exec(Object.freeze({ ...spec, ...limits })),
        options,
      );
    },
  });
}
