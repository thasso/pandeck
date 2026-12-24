import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bunSuiteVerdict } from "./bun-suite-verdict.mjs";
import { inspectSuiteRun, parseSuiteArgs } from "./run-bun-server-suite.mjs";

const SERVER = fileURLToPath(new URL("../app/server/", import.meta.url));
const SCRIPT = fileURLToPath(
  new URL("./run-bun-server-suite.mjs", import.meta.url),
);
const FIXTURES = "src/test/bunSuite/fixtures/";
const FIXTURE_CONFIG = `${FIXTURES}vitest.config.ts`;
const entry = (file, test) => ({ file, test, cause: "control" });
const fixture = (file) => `${FIXTURES}${file}.fixture.ts`;
const fixtureEntry = (file, test) => entry(fixture(file), test);
const error = (message) => ({ name: "Error", message, frames: [] });
const none = { status: "none" };
const config = {
  retry: 0,
  sequencer: "RecordingSequencer",
  runner: "LifecycleRunner",
  vitestVersion: "4.1.11",
  runnerVersion: "4.1.11",
  pool: "forks",
  isolate: true,
};

function manifest(expected = [], kind = "runtime") {
  return {
    bun: "1.4.2",
    causes: expected.length
      ? {
          control: {
            kind,
            text: "Intentional outcome control, observed one pass and one failure.",
          },
        }
      : {},
    expected,
  };
}

const unitFile = "src/example.test.ts";
const unitTest = entry(unitFile, "example");
function unitInput() {
  const task = {
    type: "test",
    file: unitFile,
    name: "example",
    state: "failed",
    errors: [error("body")],
    lifecycle: {
      bodyStarted: true,
      errorsAtBodyStart: 0,
      errorsAtBodyEnd: 1,
      fixtures: none,
    },
  };
  const module = {
    file: unitFile,
    fixtures: none,
    state: "failed",
    errors: [],
    children: [task],
  };
  const input = {
    scope: "full",
    child: { code: 1, signal: null },
    manifest: manifest([unitTest]),
    dispatch: { dispatched: [unitFile], complete: true },
    report: {
      dispatched: [unitFile],
      candidates: [unitFile],
      config: { ...config },
      reason: "failed",
      modules: [module],
      unhandledErrors: [],
      complete: true,
    },
    relativeFile: (value) => value,
    fileIsInSuite: (value) =>
      value === unitFile || value === "src/other.test.ts",
  };
  return { input, task, module };
}

const rules = (verdict) =>
  [...new Set(verdict.breaches.map(({ rule }) => rule))].sort();
function hasBreach(verdict, rule, pattern = /./) {
  assert.ok(
    verdict.breaches.some(
      (breach) => breach.rule === rule && pattern.test(breach.message),
    ),
    JSON.stringify(verdict.breaches),
  );
}

test("verdict accepts a listed body failure and rejects unlisted or stale entries", () => {
  const { input, module, task } = unitInput();
  assert.deepEqual(rules(bunSuiteVerdict(input)), []);
  assert.equal(bunSuiteVerdict(input).listedFailures.get("control"), 1);
  input.manifest = manifest();
  assert.deepEqual(rules(bunSuiteVerdict(input)), ["R1"]);
  input.manifest = manifest([unitTest]);
  input.child.code = 0;
  input.report.reason = "passed";
  module.state = "passed";
  task.state = "passed";
  task.errors = [];
  assert.deepEqual(rules(bunSuiteVerdict(input)), ["R2"]);
  input.manifest = manifest([unitTest], "flaky");
  assert.deepEqual(rules(bunSuiteVerdict(input)), []);
  task.state = "skipped";
  assert.deepEqual(rules(bunSuiteVerdict(input)), ["R2"]);
  input.manifest = manifest();
  const result = bunSuiteVerdict(input);
  assert.deepEqual(rules(result), []);
  assert.equal(result.totals.skipped, 1);
});

test("I1 rejects interrupted processes, corrupt artifacts, wrong components and inconsistent exits", () => {
  for (const change of [
    ({ input }) => {
      input.child = { code: null, signal: "SIGTERM" };
    },
    ({ input }) => {
      input.child.code = 2;
    },
    ({ input }) => {
      input.child.code = 0;
    },
    ({ input }) => {
      input.report = undefined;
    },
    ({ input }) => {
      input.report.complete = false;
    },
    ({ input }) => {
      input.report.reason = "interrupted";
    },
    ({ input }) => {
      input.dispatch = undefined;
    },
    ({ input }) => {
      input.dispatch.complete = false;
    },
    ({ input }) => {
      input.dispatch.dispatched = [];
      input.report.dispatched = [];
    },
    ({ input }) => {
      input.dispatch.dispatched = ["src/other.test.ts"];
    },
    ({ input }) => {
      input.report.config.retry = 1;
    },
    ({ input }) => {
      input.report.config.runner = "wrong";
    },
    ({ input }) => {
      input.report.config.sequencer = null;
    },
    ({ input }) => {
      input.report.modules.push(input.report.modules[0]);
    },
    ({ task }) => {
      delete task.lifecycle;
    },
    ({ input, task, module }) => {
      input.manifest = manifest();
      module.state = "passed";
      task.state = "passed";
      task.errors = [];
    },
  ]) {
    const sample = unitInput();
    change(sample);
    hasBreach(bunSuiteVerdict(sample.input), "I1");
  }
  const { input } = unitInput();
  input.report.config.vitestVersion = "4.2.0";
  input.report.config.runnerVersion = "4.2.1";
  hasBreach(
    bunSuiteVerdict(input),
    "I1",
    /requires Vitest and @vitest\/runner 4\.1\.11; found Vitest 4\.2\.0 and @vitest\/runner 4\.2\.1.*re-proving/,
  );
  input.report.config.pool = "threads";
  input.report.config.isolate = false;
  hasBreach(
    bunSuiteVerdict(input),
    "I1",
    /requires pool=forks and isolate=true; found pool=threads and isolate=false/,
  );
});

test("I2 checks the terminal state of the entire dispatched tree", () => {
  const { input, task, module } = unitInput();
  input.report.modules = [];
  hasBreach(bunSuiteVerdict(input), "I2", /Dispatched module is absent/);
  input.report.modules = [module];
  module.state = "queued";
  task.state = "pending";
  module.children = [
    {
      type: "suite",
      state: "pending",
      name: "intermediate",
      errors: [],
      children: [task],
    },
  ];
  const verdict = bunSuiteVerdict(input);
  for (const pattern of [/is queued/, /suite is pending/, /Test is pending/])
    hasBreach(verdict, "I2", pattern);
});

test("R3 checks on-disk files in every scope and dispatch only in full scope", () => {
  const { input } = unitInput();
  const other = entry("src/other.test.ts", "other test");
  input.manifest = manifest([unitTest, other]);
  hasBreach(bunSuiteVerdict(input), "R3", /Expected file not dispatched/);
  for (const scope of ["filtered", "sharded"]) {
    input.scope = scope;
    assert.deepEqual(rules(bunSuiteVerdict(input)), []);
    input.manifest = manifest([
      unitTest,
      entry("src/missing.test.ts", "missing"),
    ]);
    hasBreach(bunSuiteVerdict(input), "R3", /Not a server suite file on disk/);
    input.manifest = manifest([unitTest, other]);
  }
  input.manifest = manifest([unitTest, entry(unitFile, "renamed test")]);
  hasBreach(bunSuiteVerdict(input), "R3", /Expected test not found/);
});

test("R4 through R6 reject nested suite errors, unexplained failures and unhandled errors", () => {
  const { input, module, task } = unitInput();
  input.report.unhandledErrors = [error("unhandled")];
  module.errors = [error("module error")];
  module.children = [
    task,
    {
      type: "suite",
      name: "nested",
      state: "failed",
      errors: [error("suite error")],
      children: [],
    },
  ];
  const verdict = bunSuiteVerdict(input);
  assert.deepEqual(rules(verdict), ["R4", "R5", "R6"]);
  hasBreach(verdict, "R4", /module error/);
  hasBreach(verdict, "R4", /nested: Error: suite error/);
});

test("R7 rejects unknown and unused causes, duplicates, product without task, and flaky without evidence", () => {
  const { input } = unitInput();
  for (const invalid of [
    { ...manifest([unitTest]), bun: "1.4.3" },
    { ...manifest([unitTest]), causes: {} },
    { ...manifest([unitTest]), expected: [] },
    manifest([unitTest, unitTest]),
    manifest([unitTest], "product"),
    {
      ...manifest([unitTest]),
      causes: { control: { kind: "flaky", text: "  " } },
    },
  ]) {
    input.manifest = invalid;
    hasBreach(bunSuiteVerdict(input), "R7");
  }
});

test("R8 requires the original setup/body/teardown counters; fixture proof is separate", () => {
  for (const override of [
    { bodyStarted: false },
    { errorsAtBodyStart: 1 },
    { errorsAtBodyEnd: 0 },
    { errorsAtBodyEnd: 2 },
  ]) {
    const { input, task } = unitInput();
    Object.assign(task.lifecycle, override);
    hasBreach(bunSuiteVerdict(input), "R8");
  }
  for (const change of [
    ({ task }) => {
      delete task.lifecycle.fixtures;
    },
    ({ task }) => {
      task.lifecycle.fixtures = { status: "unknown" };
    },
    ({ module }) => {
      delete module.fixtures;
    },
  ]) {
    const sample = unitInput();
    change(sample);
    const verdict = bunSuiteVerdict(sample.input);
    hasBreach(verdict, "I1");
    assert.equal(verdict.listedFailures.size, 0);
  }
  const { input, module } = unitInput();
  module.fixtures = { status: "declared" };
  assert.deepEqual(rules(bunSuiteVerdict(input)), ["R1"]);
});

test("argument allowlist, including Vitest name and location filter refusals", () => {
  assert.equal(parseSuiteArgs([]).scope, "full");
  assert.equal(parseSuiteArgs(["src/some test.test.ts"]).scope, "filtered");
  assert.deepEqual(
    parseSuiteArgs([
      "alpha",
      "--report-only",
      "--manifest",
      "data.json",
      "--maxWorkers=2",
      "--shard=2/3",
    ]),
    {
      manifestPath: "data.json",
      reportOnly: true,
      scope: "sharded",
      vitestArgs: ["--maxWorkers=2", "--shard=2/3", "alpha"],
    },
  );
  for (const args of [
    ["-t", "something"],
    ["--testNamePattern=x"],
    ["file.fixture.ts:12"],
    ["file:12-40"],
    ["--retry=1"],
    ["--bail=1"],
    ["--passWithNoTests"],
    ["--update"],
    ["--pool=threads"],
    ["--"],
    ["--shard=0/1"],
    ["--shard=2/1"],
    ["--maxWorkers=0"],
    ["--maxWorkers", "2"],
    ["--report-only", "--report-only"],
    ["--manifest", "--retry"],
    ["--manifest=x"],
  ])
    assert.throws(
      () => parseSuiteArgs(args),
      /Unsupported argument|Duplicate option|needs a path/,
    );
});

function scratch(t, label) {
  const keepUnder = process.env.BUN_SUITE_TEST_ARTIFACTS;
  if (keepUnder) mkdirSync(keepUnder, { recursive: true });
  const dir = mkdtempSync(join(keepUnder ?? tmpdir(), `bun-suite-${label}-`));
  if (!keepUnder) t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI refuses disallowed filters before attempting to execute Bun", (t) => {
  const dir = scratch(t, "cli");
  const marker = join(dir, "child-ran");
  const fakeBun = join(dir, "bun");
  writeFileSync(
    fakeBun,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');\n`,
    { mode: 0o700 },
  );
  for (const args of [["-t", "something"], ["file.fixture.ts:12"]]) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, BUN: fakeBun, GCC_LIB: dir },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unsupported argument/);
    assert.equal(existsSync(marker), false);
  }
  // pnpm 11 forwards -- as a leading separator rather than consuming it.
  const forwarded = spawnSync(process.execPath, [SCRIPT, "--", "-t", "x"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      npm_lifecycle_event: "test:server:bun",
      BUN: fakeBun,
      GCC_LIB: dir,
    },
  });
  assert.equal(forwarded.status, 2);
  assert.match(forwarded.stderr, /Unsupported argument: "-t"/);
  assert.equal(existsSync(marker), false);
});

test("tracked manifest causes are documented in the Bun suite section", () => {
  const text = readFileSync(
    new URL("../docs/deployment.md", import.meta.url),
    "utf8",
  );
  const heading = "### Running the server suite under Bun\n";
  assert.ok(text.includes(heading));
  const section = text.split(heading)[1].split(/^#{1,3} /m)[0];
  const tracked = JSON.parse(
    readFileSync(join(SERVER, "bun-expected-failures.json"), "utf8"),
  );
  const { input } = unitInput();
  const result = bunSuiteVerdict({
    ...input,
    manifest: tracked,
    fileIsInSuite: () => true,
  });
  assert.ok(
    !result.breaches.some(({ rule }) => rule === "R7"),
    JSON.stringify(result.breaches),
  );
  for (const cause of Object.keys(tracked.causes))
    assert.ok(section.includes(`\`${cause}\``), cause);
});

function realVitest(
  t,
  label,
  { filters = [], shard, shardPair, setupFile, noIsolate } = {},
) {
  const dir = scratch(t, label);
  const tmp = join(dir, "tmp");
  const home = join(tmp, "home");
  const reportDir = join(dir, "report");
  mkdirSync(home, { recursive: true });
  mkdirSync(reportDir);
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\nname = Bun suite\nemail = bun-suite@invalid\n",
  );
  const bun = process.env.BUN_SUITE_TEST_BUN;
  const gcc = process.env.GCC_LIB;
  assert.ok(
    !bun || gcc,
    "BUN_SUITE_TEST_BUN requires GCC_LIB for the pinned Bun run",
  );
  const exe = bun ?? process.execPath;
  const args = [
    ...(bun ? ["--bun", "--no-env-file"] : []),
    "./node_modules/vitest/vitest.mjs",
    "run",
    "--config",
    FIXTURE_CONFIG,
    "--maxWorkers=1",
    ...(shard ? [`--shard=${shard}`] : []),
    ...filters,
  ];
  const started = performance.now();
  const result = spawnSync(exe, args, {
    cwd: SERVER,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      CI: "true",
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LD_LIBRARY_PATH: gcc,
      BUN_SUITE_REPORT_DIR: reportDir,
      NODE_COMPILE_CACHE: join(dir, "node-cache"),
      BUN_SUITE_TEST_SETUP_FILE: setupFile ? "1" : "0",
      BUN_SUITE_TEST_SHARD_PAIR: shardPair ? "1" : "0",
      BUN_SUITE_TEST_NO_ISOLATE: noIsolate ? "1" : "0",
    },
  });
  const output = `${result.stdout}\n${result.stderr}`;
  writeFileSync(join(dir, "vitest.log"), output);
  writeFileSync(
    join(dir, "child.json"),
    JSON.stringify(
      {
        exe,
        args,
        code: result.status,
        signal: result.signal,
        durationMs: performance.now() - started,
      },
      null,
      2,
    ),
  );
  assert.ifError(result.error);
  const child = { code: result.status, signal: result.signal };
  const scope = shard ? "sharded" : filters.length ? "filtered" : "full";
  function verdict(expected = []) {
    const checked = inspectSuiteRun({
      reportDir,
      child,
      scope,
      manifest: manifest(expected),
      include: `${FIXTURES}*.fixture.ts`,
    });
    writeFileSync(
      join(dir, "verdicts.ndjson"),
      JSON.stringify({
        expected,
        ...checked,
        listedFailures: Object.fromEntries(checked.listedFailures),
      }) + "\n",
      { flag: "a" },
    );
    return checked;
  }
  function report() {
    const path = join(reportDir, "report.json");
    assert.ok(existsSync(path), output);
    return JSON.parse(readFileSync(path, "utf8"));
  }
  return { child, output, report, verdict, reportDir };
}

const ordinaryEntries = [
  fixtureEntry("ordinary", "ordinary body failure"),
  fixtureEntry("ordinary", "body failure with built-in context"),
];
const otherEntry = fixtureEntry("other", "other file body failure");
const pairEntries = [...ordinaryEntries, otherEntry];

function* fixtureTests(suite) {
  for (const child of suite.children) {
    if (child.type === "test") yield child;
    else yield* fixtureTests(child);
  }
}

function testReport(report, name) {
  const result = report.modules
    .flatMap((module) => [...fixtureTests(module)])
    .find((row) => row.name === name);
  assert.ok(result, `Missing test ${name}`);
  return result;
}

test("real Vitest nested beforeAll and afterAll errors cannot be listed", (t) => {
  const run = realVitest(t, "suite-hooks", {
    filters: ["suite-hooks.fixture.ts"],
  });
  assert.equal(run.child.code, 1, run.output);
  const report = run.report();
  assert.equal(
    testReport(report, "outer > afterAll failure > body passes").state,
    "passed",
  );
  assert.equal(
    testReport(report, "outer > beforeAll failure > body never runs").state,
    "skipped",
  );
  const verdict = run.verdict([
    fixtureEntry("suite-hooks", "outer > beforeAll failure > body never runs"),
  ]);
  assert.deepEqual(rules(verdict), ["R2", "R4", "R5"]);
  hasBreach(verdict, "R4", /afterAll failure.*nested afterAll control/);
  hasBreach(verdict, "R4", /beforeAll failure.*nested beforeAll control/);
});

test("real Vitest skipped manifest entry is stale", (t) => {
  const run = realVitest(t, "skipped", { filters: ["skipped.fixture.ts"] });
  assert.equal(run.child.code, 0, run.output);
  assert.equal(run.verdict().totals.skipped, 1);
  assert.deepEqual(
    rules(run.verdict([fixtureEntry("skipped", "manifest entry is skipped")])),
    ["R2"],
  );
});

test("real Vitest ordinary body-only failures, filtered entries, and missing report", (t) => {
  const run = realVitest(t, "ordinary", {
    filters: ["ordinary.fixture.ts"],
    shardPair: true,
  });
  assert.equal(run.child.code, 1, run.output);
  const report = run.report();
  assert.deepEqual(testReport(report, "ordinary body failure").lifecycle, {
    bodyStarted: true,
    errorsAtBodyStart: 0,
    errorsAtBodyEnd: 1,
    fixtures: none,
  });
  assert.equal(testReport(report, "SQLite alias is usable").state, "passed");
  assert.deepEqual(rules(run.verdict(pairEntries)), []);
  assert.equal(run.verdict(pairEntries).listedFailures.get("control"), 2);
  assert.deepEqual(rules(run.verdict([otherEntry])), ["R1"]);
  renameSync(
    join(run.reportDir, "report.json"),
    join(run.reportDir, "removed-report.json"),
  );
  hasBreach(run.verdict(pairEntries), "I1", /report.json is missing/);
});

test("real Vitest reports unhandled rejection despite a passing test body", (t) => {
  const run = realVitest(t, "unhandled", { filters: ["unhandled.fixture.ts"] });
  assert.equal(run.child.code, 1, run.output);
  assert.equal(
    testReport(run.report(), "unhandled control body passes").state,
    "passed",
  );
  assert.deepEqual(rules(run.verdict()), ["R6"]);
  hasBreach(run.verdict(), "R6", /unhandled control/);
});

test("full fixture run enforces missing manifest files", (t) => {
  const run = realVitest(t, "full", { shardPair: true });
  assert.equal(run.child.code, 1, run.output);
  assert.deepEqual(rules(run.verdict(pairEntries)), []);
  assert.deepEqual(
    rules(
      run.verdict([
        ...pairEntries,
        fixtureEntry("never-created", "missing"),
        entry(
          `${FIXTURES}setupFile.ts`,
          "exists but is outside the include glob",
        ),
      ]),
    ),
    ["R3"],
  );
});

test("real shards account for exactly the post-shard dispatch and still enforce listed outcomes", (t) => {
  const union = new Set();
  for (const shard of ["1/2", "2/2"]) {
    const run = realVitest(t, `shard-${shard[0]}`, { shard, shardPair: true });
    assert.equal(run.child.code, 1, run.output);
    const { dispatched, candidates } = run.report();
    assert.equal(candidates.length, 2);
    assert.equal(dispatched.length, 1);
    assert.ok(candidates.includes(dispatched[0]));
    union.add(dispatched[0]);
    assert.deepEqual(rules(run.verdict(pairEntries)), []);
    assert.deepEqual(
      rules(
        run.verdict(
          pairEntries.filter(({ file }) => !dispatched[0].endsWith(file)),
        ),
      ),
      ["R1"],
    );
  }
  assert.equal(union.size, 2);
});

test("real Vitest separates assertion checks from per-test hooks and callbacks", (t) => {
  const run = realVitest(t, "lifecycle", { filters: ["lifecycle.fixture.ts"] });
  assert.equal(run.child.code, 1, run.output);
  const cases = [
    ["setup hook > beforeEach", false, 1, 1],
    ["teardown hook > afterEach plus body", true, 1, 2],
    ["teardown hook > afterEach only", true, 0, 1],
    ["around hook > aroundEach teardown", true, 1, 2],
    ["beforeEach cleanup > registered cleanup", true, 1, 2],
    ["onTestFinished", true, 1, 2],
    ["onTestFailed", true, 1, 2],
    ["post-body assertion check still counts as body", true, 1, 1],
  ];
  const report = run.report();
  const verdict = run.verdict(
    cases.map(([name]) => fixtureEntry("lifecycle", name)),
  );
  assert.deepEqual(rules(verdict), ["R8"]);
  assert.equal(verdict.listedFailures.get("control"), 1);
  assert.equal(verdict.breaches.length, 7);
  for (const [name, started, end, final] of cases) {
    const task = testReport(report, name);
    assert.equal(task.lifecycle.bodyStarted, started, name);
    assert.equal(
      task.lifecycle.errorsAtBodyStart,
      started ? 0 : undefined,
      name,
    );
    assert.equal(task.lifecycle.errorsAtBodyEnd, end, name);
    assert.equal(task.errors.length, final, name);
    if (!started || end !== final || end === 0) {
      assert.ok(
        verdict.breaches.some(
          ({ rule, message }) => rule === "R8" && message.includes(name),
        ),
        name,
      );
    }
  }
});

test("F001: matching body counters cannot make a fixture setup failure listable", (t) => {
  const run = realVitest(t, "f001", { filters: ["f001.fixture.ts"] });
  assert.equal(run.child.code, 1, run.output);
  const name = "F001 fixture setup failure";
  const task = testReport(run.report(), name);
  assert.deepEqual(task.lifecycle, {
    bodyStarted: true,
    errorsAtBodyStart: 0,
    errorsAtBodyEnd: 1,
    fixtures: { status: "declared" },
  });
  assert.deepEqual(
    task.errors.map(({ message }) => message),
    ["fixture setup failed before handler"],
  );
  const verdict = run.verdict([fixtureEntry("f001", name)]);
  assert.deepEqual(rules(verdict), ["R1"]);
  assert.equal(verdict.listedFailures.size, 0);
  hasBreach(verdict, "R1", /Unlistable failure in a fixture-declaring file/);
});

test("builder, object, scoped, injected, unused and late-registered fixtures refuse the entire file", (t) => {
  const cases = {
    matrix: [
      [
        "object/use fixture in for row 0",
        "legacy object/use fixture setup failed",
      ],
      ["auto fixture in each row 3", "auto tuple fixture setup failed"],
      ["builder file scope", "file scope fixture setup failed"],
      ["object worker scope", "worker scope fixture setup failed"],
      ["transitive scope dependency", "worker dependency fixture setup failed"],
      ["config-injected fixture", "injected value handler reached"],
      ["builder constant fixture", "constant value handler reached"],
      ["declared fixture unused by body", "unused fixture handler reached"],
      // Vitest retries a cleanup that threw before it could remove it from the list.
      [
        "fixture cleanup appends its error",
        [
          "handler failed before fixture cleanup",
          "fixture cleanup failed",
          "fixture cleanup failed",
        ],
      ],
      [
        "fixture-free sibling > plain handler in fixture-declaring file",
        "plain sibling handler reached",
      ],
    ],
    overrides: [
      [
        "scoped object override > nested suite > inherits override",
        "object override setup failed",
      ],
      [
        "scoped alias > deprecated scoped registers fixtures",
        "scoped setup failed",
      ],
      [
        "plain failure outside both overrides",
        "plain body outside overrides reached",
        "none",
      ],
    ],
    "global-override": [
      ["top-level API override", "top-level override setup failed"],
      [
        "builder override > overrides existing fixture",
        "builder override setup failed",
      ],
    ],
    late: [
      [
        "earlier body failure without fixtures",
        "early handler reached",
        "none",
      ],
      [
        "late registration > registration introduced by beforeEach",
        "late fixture setup failed",
      ],
    ],
  };
  const run = realVitest(t, "fixture-matrix", {
    filters: Object.keys(cases).map((file) => `${file}.fixture.ts`),
  });
  assert.equal(run.child.code, 1, run.output);
  const report = run.report();
  const expected = [];
  for (const [file, tests] of Object.entries(cases)) {
    const module = report.modules.find((module) =>
      module.file.endsWith(fixture(file)),
    );
    assert.equal(module?.fixtures?.status, "declared", file);
    for (const [name, message, status = "declared"] of tests) {
      expected.push(fixtureEntry(file, name));
      const task = testReport(report, name);
      assert.equal(task.lifecycle.fixtures.status, status, name);
      assert.deepEqual(
        task.errors.map((item) => item.message),
        Array.isArray(message) ? message : [message],
        name,
      );
    }
  }
  const verdict = run.verdict(expected);
  assert.deepEqual(rules(verdict), ["R1"]);
  assert.equal(verdict.breaches.length, expected.length);
  assert.equal(verdict.listedFailures.size, 0);
});

test("setup-file registration, unknown metadata, and non-isolated configuration fail closed", (t) => {
  const setup = realVitest(t, "fixture-setup-file", {
    filters: ["setup-file.fixture.ts"],
    setupFile: true,
  });
  const setupName = "registration introduced by a setup file";
  assert.equal(setup.child.code, 1, setup.output);
  assert.equal(
    testReport(setup.report(), setupName).lifecycle.fixtures.status,
    "declared",
  );
  assert.deepEqual(
    rules(setup.verdict([fixtureEntry("setup-file", setupName)])),
    ["R1"],
  );

  const unknown = realVitest(t, "fixture-unknown", {
    filters: ["unknown.fixture.ts"],
  });
  const unknownName = "unrecognized fixture registry proof";
  assert.equal(unknown.child.code, 1, unknown.output);
  assert.equal(
    testReport(unknown.report(), unknownName).lifecycle.fixtures.status,
    "unknown",
  );
  const verdict = unknown.verdict([fixtureEntry("unknown", unknownName)]);
  hasBreach(
    verdict,
    "I1",
    /Fixture eligibility unknown.*Unrecognized Vitest chainable context/,
  );
  assert.equal(verdict.listedFailures.size, 0);

  const noIsolate = realVitest(t, "non-isolated", {
    filters: ["ordinary.fixture.ts"],
    noIsolate: true,
  });
  assert.equal(noIsolate.child.code, 1, noIsolate.output);
  assert.match(
    noIsolate.output,
    /requires pool=forks and isolate=true; found pool=forks and isolate=false/i,
  );
  hasBreach(noIsolate.verdict(ordinaryEntries), "I1");
});
