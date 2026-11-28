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
 * only), `regression` (the writer regression proof) or `quick` (a short
 * shakedown, never a gate result). Everything it writes, the bundle
 * included, stays under the scratch directory. It exits non-zero unless the
 * bundle holds no unbundled import and the fixture prints its success line
 * within the mode's deadline; a late child is killed and awaited.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { bundle, repoRoot, serverBundlePlugins } from "./bun-bundle.mjs";

const SUCCESS = "bun-git-push: all checks passed";
const DEADLINES_MS = {
  gate: 30 * 60_000,
  selftest: 10 * 60_000,
  regression: 30 * 60_000,
  quick: 10 * 60_000,
};

function fail(message) {
  console.error(`bun-git-push-check: ${message}`);
  process.exit(1);
}

const scratch = process.argv[2];
const mode = process.argv[3] ?? "gate";
if (!scratch)
  fail(
    "usage: bun scripts/bun-git-push-check.mjs <dir> [gate|selftest|regression|quick]",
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

const started = Date.now();
const child = spawn(
  process.execPath,
  [artifact, "main", join(root, "run"), mode],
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
if (result.code !== 0)
  fail(`the fixture exited ${result.code ?? result.signal}.`);
if (!output.split("\n").includes(SUCCESS))
  fail("the fixture exited 0 without its success line.");
console.log(
  `bun-git-push-check: ${mode} passed in ${Math.round((Date.now() - started) / 1000)} s`,
);
