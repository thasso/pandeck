import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Run raw server source with the current runtime, leaving the entry and its args intact. */
export function serverSourceArgs(tsx: string, ...entry: string[]): string[] {
  if (!process.versions.bun) return ["--import", tsx, ...entry];
  return [
    "--no-env-file",
    "--no-install",
    "--preload",
    fileURLToPath(new URL("./serverSourceSqlitePreload.ts", import.meta.url)),
    ...entry,
  ];
}

/** Add only the runner's native watcher dependency to the caller's explicit env. */
export function serverSourceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!process.versions.bun || process.platform !== "linux") return env;
  const lib = process.env.LD_LIBRARY_PATH;
  // The Linux loader treats delimiters and dynamic tokens specially. Accept
  // just one literal absolute directory containing the required library.
  if (
    !lib ||
    !isAbsolute(lib) ||
    /[:;$\r\n]/.test(lib) ||
    !statSync(join(lib, "libstdc++.so.6"), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(
      "Bun server source children need the suite runner's libstdc++ directory",
    );
  }
  return { ...env, LD_LIBRARY_PATH: lib };
}

/** Legacy restart fixtures inherit the Node test worker, not the Bun worker. */
export function backgroundRestartSourceEnv(sandbox: {
  DATA_DIR: string;
  ASSISTANT_CWD: string;
  HOME?: string;
}): NodeJS.ProcessEnv {
  if (!process.versions.bun) return { ...process.env, ...sandbox };
  return serverSourceEnv({
    PATH: process.env.PATH ?? "",
    // test/setup.ts guards the outer Bun HOME and supplies this fixture config.
    HOME: sandbox.HOME ?? process.env.HOME,
    TMPDIR: tmpdir(),
    ASSISTANT_CONFIG: process.env.ASSISTANT_CONFIG,
    NODE_ENV: process.env.NODE_ENV,
    DATA_DIR: sandbox.DATA_DIR,
    ASSISTANT_CWD: sandbox.ASSISTANT_CWD,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
}
