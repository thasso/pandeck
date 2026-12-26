#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fixtureProbeVersionProblem,
  fixtureProbeVersions,
} from "../app/server/src/test/bunSuite/probeConfig.ts";
import { bunSuiteVerdict, manifestProblems } from "./bun-suite-verdict.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER = join(ROOT, "app/server");
const MANIFEST = join(SERVER, "bun-expected-failures.json");
const INCLUDE = "src/**/*.test.ts";
const USAGE =
  "Usage: pnpm run test:server:bun -- [--shard=i/n] [--maxWorkers=n] [--manifest path] [--report-only] [file filters...]";

export function parseSuiteArgs(argv) {
  const filters = [];
  const vitestArgs = [];
  const seen = new Set();
  let manifestPath;
  let reportOnly = false;
  function once(flag) {
    if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const shard = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(arg);
    const workers = /^--maxWorkers=([1-9]\d*)$/.exec(arg);
    if (
      shard &&
      Number.isSafeInteger(Number(shard[2])) &&
      Number(shard[1]) <= Number(shard[2])
    ) {
      once("--shard");
      vitestArgs.push(arg);
    } else if (workers && Number.isSafeInteger(Number(workers[1]))) {
      once("--maxWorkers");
      vitestArgs.push(arg);
    } else if (arg === "--manifest") {
      once(arg);
      manifestPath = argv[++index];
      if (!manifestPath || manifestPath.startsWith("-"))
        throw new Error("--manifest needs a path");
    } else if (arg === "--report-only") {
      once(arg);
      reportOnly = true;
    } else if (!arg || arg.startsWith("-") || /:\d+(?:-\d+)?$/.test(arg)) {
      throw new Error(`Unsupported argument: ${JSON.stringify(arg)}`);
    } else filters.push(arg);
  }
  const scope = seen.has("--shard")
    ? "sharded"
    : filters.length
      ? "filtered"
      : "full";
  return {
    manifestPath,
    reportOnly,
    scope,
    vitestArgs: [...vitestArgs, ...filters],
  };
}

function relativeWithin(dir, file) {
  if (!isAbsolute(file)) return undefined;
  const rel = relative(dir, file);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return undefined;
  return rel.split(sep).join("/");
}

function fileChecker(serverDir, include) {
  const src = realpathSync(join(serverDir, "src"));
  const checked = new Map();
  return (file) => {
    if (checked.has(file)) return checked.get(file);
    let exists = false;
    if (
      file.startsWith("src/") &&
      !file.includes("\\") &&
      posix.normalize(file) === file &&
      posix.matchesGlob(file, include)
    ) {
      try {
        const path = realpathSync(join(serverDir, file));
        exists = !!relativeWithin(src, path) && statSync(path).isFile();
      } catch {
        // Missing or unreadable files cannot authorize a failure.
      }
    }
    checked.set(file, exists);
    return exists;
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function inspectSuiteRun({
  reportDir,
  child,
  scope,
  manifest,
  serverDir = SERVER,
  include = INCLUDE,
}) {
  function artifact(name) {
    try {
      return readJson(join(reportDir, name));
    } catch {
      // The verdict accounts for unreadable artifacts, including ones never written.
      return undefined;
    }
  }
  return bunSuiteVerdict({
    child,
    scope,
    manifest,
    report: artifact("report.json"),
    dispatch: artifact("dispatch.json"),
    relativeFile: (id) => relativeWithin(serverDir, id),
    fileIsInSuite: fileChecker(serverDir, include),
  });
}

function nixBuild(...args) {
  const out = execFileSync(
    "nix",
    ["build", "--no-link", "--print-out-paths", ...args],
    { cwd: ROOT, encoding: "utf8" },
  ).trim();
  if (!isAbsolute(out) || out.includes("\n"))
    throw new Error(`Expected one Nix output for ${args.join(" ")}`);
  return out;
}

function sandbox(scratch, gccLib) {
  const tmp = join(scratch, "tmp");
  const home = join(tmp, "home");
  const reportDir = join(scratch, "report");
  mkdirSync(home, { recursive: true });
  mkdirSync(reportDir);
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\n\tname = Bun suite\n\temail = bun-suite@invalid\n",
  );
  // Allowlist, not a copy of the calling environment. In particular neither
  // runtime/Vitest controls nor credentials, proxies and git config cross it.
  const env = {
    PATH: process.env.PATH,
    CI: "true",
    LD_LIBRARY_PATH: gccLib,
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    BUN_SUITE_REPORT_DIR: reportDir,
    NODE_COMPILE_CACHE: join(scratch, "node-compile-cache"),
  };
  return { reportDir, env };
}

function runVitest(bun, args, env) {
  return new Promise((resolveChild) => {
    const child = spawn(
      bun,
      [
        "--bun",
        "--no-env-file",
        "./node_modules/vitest/vitest.mjs",
        "run",
        "--config",
        "vitest.bun.config.ts",
        ...args,
      ],
      {
        cwd: SERVER,
        stdio: "inherit",
        env,
      },
    );
    let interrupted;
    let error;
    const interrupt = (signal) => {
      interrupted = signal;
      child.kill(signal);
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    child.once("error", (err) => {
      error = err.message;
    });
    child.once("close", (code, signal) => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      resolveChild({
        code,
        signal: signal ?? interrupted ?? null,
        ...(error ? { error } : {}),
      });
    });
  });
}

function printSummary({
  scope,
  child,
  totals,
  listedFailures,
  breaches,
  reportOnly,
}) {
  console.log(
    `Bun suite (${scope}${reportOnly ? ", report only" : ""}), Vitest exit ${child.signal ?? child.code}:`,
  );
  console.log(
    `  Modules: ${totals.dispatchedModules} dispatched, ${totals.terminalModules} terminal`,
  );
  console.log(
    `  Tests: ${totals.collectedTests} collected, ${totals.terminalTests} terminal, ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped/todo`,
  );
  console.log(`  Unhandled errors: ${totals.unhandledErrors}`);
  for (const [cause, failures] of Object.entries(listedFailures))
    console.log(`  Listed failures (${cause}): ${failures}`);
  for (const { rule, message } of breaches)
    console.log(`  ${rule}: ${message}`);
  console.log(`  ${breaches.length} breach(es)`);
}

async function main(argv) {
  let args;
  try {
    // pnpm 11 forwards its separator. It never reaches Vitest, and it does
    // not end option validation for any of the arguments that follow it.
    const pnpmSeparator =
      process.env.npm_lifecycle_event === "test:server:bun" && argv[0] === "--";
    args = parseSuiteArgs(pnpmSeparator ? argv.slice(1) : argv);
  } catch (error) {
    console.error(error.message, "\n" + USAGE);
    return 2;
  }
  const manifestPath = resolve(args.manifestPath ?? MANIFEST);
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch (error) {
    console.error(`R7: Cannot read ${manifestPath}: ${error.message}`);
    return 1;
  }
  const problems = manifestProblems(manifest);
  if (problems.length) {
    for (const problem of problems) console.error(`R7: ${problem}`);
    return 1;
  }

  const versions = fixtureProbeVersions();
  const versionProblem = fixtureProbeVersionProblem(
    versions.vitest,
    versions.runner,
  );
  if (versionProblem) {
    console.error(`I1: ${versionProblem}`);
    return 1;
  }

  const scratch = mkdtempSync(
    join(realpathSync(tmpdir()), "bun-server-suite-"),
  );
  let passed = false;
  try {
    const bun = process.env.BUN
      ? resolve(process.env.BUN)
      : join(nixBuild(".#personal-assistant.bun"), "bin/bun");
    const gccLib = process.env.GCC_LIB
      ? resolve(process.env.GCC_LIB)
      : join(nixBuild("--inputs-from", ".", "nixpkgs#stdenv.cc.cc.lib"), "lib");
    if (!statSync(gccLib).isDirectory())
      throw new Error(`GCC_LIB is not a directory: ${gccLib}`);
    const { env, reportDir } = sandbox(scratch, gccLib);
    const version = execFileSync(bun, ["--version"], {
      cwd: SERVER,
      env,
      encoding: "utf8",
    }).trim();
    if (version !== manifest.bun)
      throw new Error(
        `Expected Bun ${manifest.bun}, got ${JSON.stringify(version)} from ${bun}`,
      );
    const child = await runVitest(bun, args.vitestArgs, env);
    const verdict = inspectSuiteRun({
      reportDir,
      child,
      scope: args.scope,
      manifest,
    });
    const summary = {
      scope: args.scope,
      child,
      reportOnly: args.reportOnly,
      vitestArgs: args.vitestArgs,
      bun: version,
      manifestPath,
      ...verdict,
      listedFailures: Object.fromEntries(verdict.listedFailures),
    };
    const temp = join(reportDir, "summary.json.tmp");
    writeFileSync(temp, JSON.stringify(summary, null, 2));
    renameSync(temp, join(reportDir, "summary.json"));
    printSummary(summary);
    passed = verdict.breaches.length === 0;
    return passed || args.reportOnly ? 0 : 1;
  } catch (error) {
    console.error(`I1: ${error.message}`);
    return 1;
  } finally {
    if (passed) rmSync(scratch, { recursive: true, force: true });
    else console.error(`Bun suite scratch retained: ${scratch}`);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main(process.argv.slice(2));
}
