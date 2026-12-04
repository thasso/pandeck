#!/usr/bin/env bun
/**
 * The raw git push transport as the package runs it (Task-1447 V7): bundles
 * `scripts/fixtures/bun-git-push.ts` with `bundle` and the server plugins
 * from `bun-bundle.mjs`, the esbuild call that makes the package's
 * `relay.js` and `gateway-edge.js`, and runs the bundle with the Bun running
 * this script. The fixture imports the production relay, edge and credential
 * helper, so the push path is bundled through the production bundler and
 * executes under the packaged runtime. See the fixture for its checks.
 *
 * Run it with the pinned Bun (docs/deployment.md#bun-package), inside a
 * loopback-only namespace:
 *
 *     BUN=$(nix build --no-link --print-out-paths .#personal-assistant.bun)/bin/bun
 *     pnpm test:loopback "$BUN" scripts/bun-git-push-check.mjs <scratch dir> [mode]
 *
 * `mode` is `gate` (default: one V7 run), `selftest` (the writer self-test
 * only), `regression` (the writer regression proof), `quick` (a short
 * shakedown, never a gate result), `model` (only the relay's handed-on
 * model-socket rows, `fixtures/bun-relay-model.ts`, which `gate` and `quick`
 * run too: D39), `soak` (D51: the writer self-test, then 500 consecutive warm
 * 32 MiB pushes on one stack and each process's fitted slope; a separate
 * gate run once per head, never a V7 run, never retried) or `stamp` (D52: the
 * D16 keep-alive row repeated with its answer noticed on the event and by
 * 20 and 200 ms polling; the close times must not move) or `fetch`
 * (Task-1567 V7: only the fetch row, which `gate` and `quick` run before
 * the model rows; a shakedown, never a gate result) or `pat` (Task-1567 V5:
 * only the PAT row, its vault a sealing process of its own, which `gate` and
 * `quick` run after the fetch row; a shakedown, never a gate result).
 * Everything it
 * writes, the bundle included, stays under the scratch directory. It exits non-zero unless the
 * bundle holds no unbundled import and the fixture prints its success line
 * within the mode's deadline; a late child is killed and awaited.
 *
 * Before the fixture, every mode proves the allocator guard on the real
 * entries (D28, D34): `relay.js` and `gateway-edge.js`, bundled by the same
 * call and options as the package (`build-bun-server-bundle.mjs`), sha256
 * recorded, run under this Bun with `MIMALLOC_VERBOSE=1`. `gateway-edge.js`
 * and `relay.js run` must re-execute once (a second mimalloc start) with
 * `purge_delay` 0 in effect and nothing but mimalloc's own lines before it;
 * `relay.js git-credential` must not. Only those facts are kept: the
 * options' lines, never the environment or the command lines.
 *
 * A fixture run whose measured role reported the setting not in effect is
 * invalid, neither pass nor fail (exit 3, D34): it ends a series of runs.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import {
  SERVER_BUNDLE_DEFINE,
  bundle,
  repoRoot,
  serverBundlePlugins,
} from "./bun-bundle.mjs";

const SUCCESS = "bun-git-push: all checks passed";
const INVALID = "bun-git-push: invalid run";
const DEADLINES_MS = {
  gate: 30 * 60_000,
  selftest: 10 * 60_000,
  regression: 30 * 60_000,
  quick: 10 * 60_000,
  model: 5 * 60_000,
  // 500 pushes of at most 5 s each, the self-test and the 10 s residual.
  soak: 75 * 60_000,
  stamp: 5 * 60_000,
  // Two slow 512 MiB answers (about 62 s each), a clone, the 10 s residual.
  fetch: 10 * 60_000,
  // Three small real git runs and a refused one on one stack.
  pat: 5 * 60_000,
};

function fail(message) {
  console.error(`bun-git-push-check: ${message}`);
  process.exit(1);
}

const scratch = process.argv[2];
const mode = process.argv[3] ?? "gate";
if (!scratch)
  fail(
    "usage: bun scripts/bun-git-push-check.mjs <dir> [gate|selftest|regression|quick|model|soak|stamp|fetch|pat]",
  );
if (!(mode in DEADLINES_MS)) fail(`unknown mode ${JSON.stringify(mode)}.`);
if (!process.versions.bun)
  fail("run this with the packaged Bun, not Node: it checks Bun's runtime.");
const root = resolve(scratch);
mkdirSync(root, { recursive: true });

const fixture = join(repoRoot, "scripts/fixtures/bun-git-push.ts");
const contents = await bundle(fixture, { plugins: serverBundlePlugins() });
const artifact = join(root, "bun-git-push.js");
writeFileSync(artifact, contents);
const text = Buffer.from(contents).toString("utf8");

// Bundled whole: every remaining import is a runtime builtin, and the
// production push path's own text is inside.
const specifiers = new Set();
for (const pattern of [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(?\s*["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
])
  for (const match of text.matchAll(pattern))
    // Only module-specifier shapes: minified code holds `x.from"…"` strings.
    if (/^[@\w][\w@./:+-]*$/.test(match[1])) specifiers.add(match[1]);
const unbundled = [...specifiers].filter(
  (specifier) => !/^(?:node|bun):/.test(specifier),
);
if (unbundled.length)
  fail(`the bundle still imports ${JSON.stringify(unbundled)}.`);
if (/vitest/.test(text)) fail("the bundle mentions vitest.");
for (const marker of ["pandeck-push/1", "/github-git/"])
  if (!text.includes(marker))
    fail(`the bundle lacks the production text ${JSON.stringify(marker)}.`);

console.log(`bun: ${process.execPath} ${process.versions.bun}`);
console.log(
  `bundle: ${artifact} sha256 ${createHash("sha256").update(contents).digest("hex")} imports ${[...specifiers].sort().join(",")}`,
);

/** One real entry under `MIMALLOC_VERBOSE=1`: the guard's facts only. */
async function allocatorCase(entries, args) {
  const run = spawn(process.execPath, args, {
    cwd: entries,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: entries,
      TMPDIR: entries,
      MIMALLOC_VERBOSE: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  run.stderr.on("data", (chunk) => (stderr += chunk));
  let killer;
  const code = await new Promise((done) => {
    killer = setTimeout(() => run.kill("SIGKILL"), 20_000);
    run.on("exit", (status, signal) => done(status ?? signal));
  });
  clearTimeout(killer);
  const lines = stderr.split("\n");
  const starts = lines.flatMap((line, i) =>
    line.startsWith("mimalloc: process init") ? [i] : [],
  );
  const purge = lines.flatMap((line) => {
    const match = /^option 'purge_delay': (\d+)/.exec(line);
    return match ? [Number(match[1])] : [];
  });
  const mimallocLine =
    /^(?:mimalloc: |option '|v\d+\.\d+|debug level|secure level|mem tracking|\s*$)/;
  return {
    code,
    starts: starts.length,
    purgeDelays: purge,
    purgeDelay0: purge.at(-1) === 0,
    // Before the second start, only mimalloc spoke: no log, no usage.
    guardFirst:
      starts.length < 2 ||
      lines.slice(0, starts[1]).every((line) => mimallocLine.test(line)),
  };
}

const entries = join(root, "entries");
mkdirSync(entries, { recursive: true });
const plugins = serverBundlePlugins();
const entryHashes = {};
for (const [name, source, options] of [
  ["relay.js", "app/server/src/relay/main.ts", { plugins }],
  [
    "gateway-edge.js",
    "app/server/src/gatewayEdgeMain.ts",
    { define: SERVER_BUNDLE_DEFINE, plugins },
  ],
]) {
  const built = await bundle(join(repoRoot, source), options);
  writeFileSync(join(entries, name), built);
  entryHashes[name] = createHash("sha256").update(built).digest("hex");
}
const proof = {
  "gateway-edge": await allocatorCase(entries, ["gateway-edge.js"]),
  "relay run": await allocatorCase(entries, ["relay.js", "run"]),
  "relay git-credential": await allocatorCase(entries, [
    "relay.js",
    "git-credential",
    "get",
  ]),
};
console.log(
  `allocator: ${JSON.stringify({ sha256: entryHashes, cases: proof })}`,
);
for (const name of ["gateway-edge", "relay run"]) {
  const one = proof[name];
  if (one.starts !== 2 || !one.purgeDelay0 || !one.guardFirst)
    fail(`${name} did not re-execute first with purge_delay 0 in effect.`);
}
const credential = proof["relay git-credential"];
if (credential.starts !== 1 || credential.purgeDelay0 || credential.code !== 0)
  fail("relay git-credential re-executed or did not exit 0.");

const started = Date.now();
const child = spawn(
  process.execPath,
  // The model rows run the shipping relay.js built above (F050).
  [artifact, "main", join(root, "run"), mode, join(entries, "relay.js")],
  {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk;
  process.stdout.write(chunk);
});
const exited = new Promise((done) =>
  child.on("exit", (code, signal) => done({ code, signal })),
);
let timer;
const late = new Promise((done) => {
  timer = setTimeout(() => done(undefined), DEADLINES_MS[mode]);
});
const result = await Promise.race([exited, late]);
clearTimeout(timer);
if (!result) {
  child.kill("SIGKILL");
  await exited;
  fail(`the fixture did not finish within ${DEADLINES_MS[mode] / 1000} s.`);
}
if (result.code === 3 && output.split("\n").includes(INVALID)) {
  console.error(
    "bun-git-push-check: INVALID run, neither pass nor fail: a measured role ran without MIMALLOC_PURGE_DELAY=0 (D34).",
  );
  process.exit(3);
}
if (result.code !== 0)
  fail(`the fixture exited ${result.code ?? result.signal}.`);
if (!output.split("\n").includes(SUCCESS))
  fail("the fixture exited 0 without its success line.");
console.log(
  `bun-git-push-check: ${mode} passed in ${Math.round((Date.now() - started) / 1000)} s`,
);
