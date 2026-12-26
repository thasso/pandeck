import {
  fixtureProbeConfigProblem,
  fixtureProbeVersionProblem,
} from "../app/server/src/test/bunSuite/probeConfig.ts";

const BUN_VERSION = "1.4.2";
const STATES = new Set(["passed", "failed", "skipped", "pending"]);
const KINDS = new Set(["runtime", "product", "flaky"]);

const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim().length > 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const key = (file, test) => JSON.stringify([file, test]);

export function manifestProblems(manifest) {
  if (
    !record(manifest) ||
    manifest.bun !== BUN_VERSION ||
    !record(manifest.causes) ||
    !Array.isArray(manifest.expected)
  ) {
    return [
      `Manifest must contain bun ${BUN_VERSION}, a causes object and an expected array`,
    ];
  }
  const problems = [];
  const used = new Set();
  const entries = new Set();
  for (const [id, cause] of Object.entries(manifest.causes)) {
    if (
      !text(id) ||
      !record(cause) ||
      !KINDS.has(cause.kind) ||
      !text(cause.text)
    ) {
      problems.push(
        `Cause ${JSON.stringify(id)} needs a kind and nonempty explanation (evidence for flaky)`,
      );
      continue;
    }
    if (
      cause.kind === "product" &&
      !text(cause.task) &&
      !(count(cause.task) && cause.task > 0)
    ) {
      problems.push(`Product cause ${id} needs its approved Task id`);
    }
  }
  for (const entry of manifest.expected) {
    if (
      !record(entry) ||
      !text(entry.file) ||
      !text(entry.test) ||
      !text(entry.cause)
    ) {
      problems.push(
        "Every expected failure needs a file, full test name and cause id",
      );
      continue;
    }
    const id = key(entry.file, entry.test);
    if (entries.has(id))
      problems.push(
        `Duplicate expected failure: ${entry.file} > ${entry.test}`,
      );
    entries.add(id);
    if (!Object.hasOwn(manifest.causes, entry.cause))
      problems.push(
        `Unknown cause ${entry.cause}: ${entry.file} > ${entry.test}`,
      );
    used.add(entry.cause);
  }
  for (const id of Object.keys(manifest.causes)) {
    if (!used.has(id)) problems.push(`Unused cause: ${id}`);
  }
  return problems;
}

function errorList(errors) {
  return (
    Array.isArray(errors) &&
    errors.every(
      (error) =>
        record(error) &&
        typeof error.name === "string" &&
        typeof error.message === "string" &&
        Array.isArray(error.frames) &&
        error.frames.every((frame) => typeof frame === "string"),
    )
  );
}

function validChild(child, file) {
  if (
    !record(child) ||
    !text(child.name) ||
    !STATES.has(child.state) ||
    !errorList(child.errors)
  )
    return false;
  if (child.type === "test") return child.file === file;
  return (
    child.type === "suite" &&
    Array.isArray(child.children) &&
    child.children.every((nested) => validChild(nested, file))
  );
}

function validModule(module) {
  return (
    record(module) &&
    text(module.file) &&
    (STATES.has(module.state) || module.state === "queued") &&
    errorList(module.errors) &&
    Array.isArray(module.children) &&
    module.children.every((child) => validChild(child, module.file))
  );
}

function completeList(artifact) {
  return (
    record(artifact) &&
    artifact.complete === true &&
    Array.isArray(artifact.dispatched) &&
    artifact.dispatched.every(text)
  );
}

function validReport(report) {
  return (
    completeList(report) &&
    Array.isArray(report.candidates) &&
    report.candidates.every(text) &&
    ["passed", "failed", "interrupted"].includes(report.reason) &&
    record(report.config) &&
    Array.isArray(report.modules) &&
    report.modules.every(validModule) &&
    errorList(report.unhandledErrors)
  );
}

function bodyOnlyFailure(test) {
  const meta = test.lifecycle;
  return (
    record(meta) &&
    meta.bodyStarted === true &&
    meta.errorsAtBodyStart === 0 &&
    count(meta.errorsAtBodyEnd) &&
    meta.errorsAtBodyEnd >= 1 &&
    meta.errorsAtBodyEnd === test.errors.length
  );
}

function failurePhase(test, canProveBody) {
  const meta = test.lifecycle;
  if (!record(meta)) return "no lifecycle record";
  if (canProveBody && bodyOnlyFailure(test)) return "body only";
  return `bodyStarted=${String(meta.bodyStarted)}, errors at start=${String(meta.errorsAtBodyStart)}, at end=${String(meta.errorsAtBodyEnd)}, final=${test.errors.length}`;
}

function knownFixtures(evidence) {
  return (
    record(evidence) &&
    (evidence.status === "none" || evidence.status === "declared")
  );
}

function* testsIn(suite) {
  for (const child of suite.children) {
    if (child.type === "test") yield child;
    else yield* testsIn(child);
  }
}

function detail(errors) {
  return errors.map(({ name, message }) => `${name}: ${message}`).join("; ");
}

// The caller supplies file/path checks. No filesystem, process or console access here.
export function bunSuiteVerdict({
  manifest,
  scope,
  child,
  dispatch,
  report,
  relativeFile,
  fileIsInSuite,
}) {
  const breaches = [];
  const totals = {
    dispatchedModules: 0,
    terminalModules: 0,
    collectedTests: 0,
    terminalTests: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    unhandledErrors: 0,
  };
  const listedFailures = new Map();
  const breach = (rule, message) => breaches.push({ rule, message });
  const invalid = manifestProblems(manifest);
  for (const problem of invalid) breach("R7", problem);
  const expected = new Map(
    (invalid.length ? [] : manifest.expected).map((entry) => [
      key(entry.file, entry.test),
      entry,
    ]),
  );

  for (const { file } of expected.values()) {
    if (!fileIsInSuite(file))
      breach("R3", `Not a server suite file on disk: ${file}`);
  }
  if (child.signal || ![0, 1].includes(child.code) || child.error) {
    breach(
      "I1",
      `Vitest did not exit normally: ${child.error ?? child.signal ?? child.code}`,
    );
  }

  const dispatched = new Set();
  if (!completeList(dispatch))
    breach("I1", "dispatch.json is missing, malformed or incomplete");
  else {
    for (const id of dispatch.dispatched) {
      const file = relativeFile(id);
      if (!file || dispatched.has(file))
        breach("I1", `Invalid or duplicate dispatched file: ${id}`);
      else dispatched.add(file);
    }
    if (!dispatched.size) breach("I1", "No modules dispatched");
  }
  totals.dispatchedModules = dispatched.size;

  if (!validReport(report)) {
    breach("I1", "report.json is missing, malformed or incomplete");
    return { breaches, totals, listedFailures };
  }
  if (
    !completeList(dispatch) ||
    dispatch.dispatched.length !== report.dispatched.length ||
    dispatch.dispatched.some((id, index) => id !== report.dispatched[index])
  ) {
    breach("I1", "Reporter dispatch does not match the sequencer artifact");
  }
  if (report.reason === "interrupted")
    breach("I1", "Vitest reported interruption");
  if (
    report.config.retry !== 0 ||
    report.config.sequencer !== "RecordingSequencer" ||
    report.config.runner !== "LifecycleRunner"
  ) {
    breach(
      "I1",
      "Vitest must use retry=0, RecordingSequencer and LifecycleRunner",
    );
  }

  const versionProblem = fixtureProbeVersionProblem(
    report.config.vitestVersion,
    report.config.runnerVersion,
  );
  if (versionProblem) breach("I1", versionProblem);
  const poolProblem = fixtureProbeConfigProblem(
    report.config.pool,
    report.config.isolate,
  );
  if (poolProblem) breach("I1", poolProblem);

  let failureSeen = report.unhandledErrors.length > 0;
  totals.unhandledErrors = report.unhandledErrors.length;
  for (const error of report.unhandledErrors) breach("R6", detail([error]));
  const seenModules = new Set();
  const seenTests = new Set();

  function visitTest(test, file, fileFixtures) {
    const id = key(file, test.name);
    const label = `${file} > ${test.name}`;
    const entry = expected.get(id);
    if (entry && seenTests.has(id))
      breach("R3", `Expected test identity is ambiguous: ${label}`);
    seenTests.add(id);
    totals.collectedTests++;
    if (test.state === "pending") breach("I2", `Test is pending: ${label}`);
    else {
      totals.terminalTests++;
      totals[test.state]++;
    }
    const fixtures = test.lifecycle?.fixtures;
    const fixtureProof = knownFixtures(fixtures);
    if (test.state === "passed" || test.state === "failed") {
      if (typeof test.lifecycle?.bodyStarted !== "boolean")
        breach("I1", `Missing lifecycle metadata: ${label}`);
      if (!fixtureProof)
        breach(
          "I1",
          `Fixture eligibility unknown: ${label}: ${fixtures?.diagnostic ?? "no proof"}`,
        );
    }
    if (test.state === "failed") {
      failureSeen = true;
      const canProveBody =
        fixtureProof && fileFixtures.known && !fileFixtures.declared;
      const phase = failurePhase(test, canProveBody);
      if (fileFixtures.declared) {
        breach(
          "R1",
          `Unlistable failure in a fixture-declaring file: ${label} (${phase}): ${detail(test.errors)}`,
        );
      } else if (!entry)
        breach(
          "R1",
          `Unlisted failure: ${label} (${phase}): ${detail(test.errors)}`,
        );
      else if (!bodyOnlyFailure(test))
        breach(
          "R8",
          `Failure was not confined to the body: ${label} (${phase}): ${detail(test.errors)}`,
        );
      else if (canProveBody)
        listedFailures.set(
          entry.cause,
          (listedFailures.get(entry.cause) ?? 0) + 1,
        );
      return true;
    }
    if (
      entry &&
      (test.state === "skipped" ||
        (test.state === "passed" &&
          manifest.causes[entry.cause].kind !== "flaky"))
    ) {
      breach("R2", `Expected failure ${test.state}: ${label}`);
    }
    return false;
  }

  function visitSuite(suite, file, label, fileFixtures) {
    if (suite.state === "pending" || suite.state === "queued")
      breach("I2", `Module or suite is ${suite.state}: ${label}`);
    if (suite.errors.length)
      breach("R4", `Module or suite error: ${label}: ${detail(suite.errors)}`);
    let failedTest = false;
    for (const child of suite.children) {
      const failed =
        child.type === "test"
          ? visitTest(child, file, fileFixtures)
          : visitSuite(child, file, `${file} > ${child.name}`, fileFixtures);
      failedTest ||= failed;
    }
    if (suite.state === "failed") {
      failureSeen = true;
      if (!failedTest)
        breach("R5", `No failed test in failed module or suite: ${label}`);
    }
    return failedTest;
  }

  for (const module of report.modules) {
    const file = relativeFile(module.file);
    if (!file || !dispatched.has(file) || seenModules.has(file)) {
      breach(
        "I1",
        `Invalid, undispatched or duplicate final module: ${module.file}`,
      );
      continue;
    }
    seenModules.add(file);
    if (module.state !== "pending" && module.state !== "queued")
      totals.terminalModules++;
    const tests = [...testsIn(module)];
    const fileFixtures = {
      known: knownFixtures(module.fixtures),
      declared:
        module.fixtures?.status === "declared" ||
        tests.some((test) => test.lifecycle?.fixtures?.status === "declared"),
    };
    if (
      !fileFixtures.known &&
      tests.some((test) => test.state === "passed" || test.state === "failed")
    ) {
      breach(
        "I1",
        `File-wide fixture eligibility unknown: ${file}: ${module.fixtures?.diagnostic ?? "no proof"}`,
      );
    }
    visitSuite(module, file, file, fileFixtures);
  }
  for (const file of dispatched) {
    if (!seenModules.has(file))
      breach("I2", `Dispatched module is absent from final results: ${file}`);
  }
  for (const { file, test } of expected.values()) {
    if (!dispatched.has(file)) {
      if (scope === "full")
        breach("R3", `Expected file not dispatched in full run: ${file}`);
    } else if (!seenTests.has(key(file, test)))
      breach("R3", `Expected test not found: ${file} > ${test}`);
  }
  if ((child.code === 0 && failureSeen) || (child.code === 1 && !failureSeen)) {
    breach(
      "I1",
      `Vitest exit ${child.code} disagrees with reported failures and unhandled errors`,
    );
  }
  return { breaches, totals, listedFailures };
}
