import type {
  Reporter,
  TestCase,
  TestModule,
  TestSpecification,
  TestSuite,
  Vitest,
} from "vitest/node";
import {
  lifecycleRunnerPath,
  readDispatch,
  writeArtifact,
} from "./artifacts.ts";
import {
  fixtureProbeConfigProblem,
  fixtureProbeVersionProblem,
  fixtureProbeVersions,
} from "./probeConfig.ts";
import { RecordingSequencer } from "./sequencer.ts";

function errorSummary(error: unknown) {
  const fields =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : undefined;
  // Native Error fields need not be enumerable.
  const name = fields?.name ?? fields?.nameStr;
  const message = fields?.message ?? (fields ? "Unknown error" : String(error));
  const stack = fields?.stack ?? fields?.stackStr;
  return {
    name: typeof name === "string" ? name : "Error",
    message: typeof message === "string" ? message : "Unknown error",
    frames: typeof stack === "string" ? stack.split("\n").slice(1, 7) : [],
  };
}

function reportTest(test: TestCase) {
  const result = test.result();
  return {
    type: test.type,
    file: test.module.moduleId,
    name: test.fullName,
    state: result.state,
    errors: (result.errors ?? []).map(errorSummary),
    lifecycle: test.meta().bunSuite,
  };
}

type ReportedChild = ReturnType<typeof reportTest> | ReportedSuite;
interface ReportedSuite {
  type: "suite";
  name: string;
  state: ReturnType<TestSuite["state"]>;
  errors: ReturnType<typeof errorSummary>[];
  children: ReportedChild[];
}

function reportSuite(suite: TestSuite): ReportedSuite {
  return {
    type: suite.type,
    name: suite.fullName,
    state: suite.state(),
    errors: suite.errors().map(errorSummary),
    children: [...suite.children].map(reportChild),
  };
}

function reportChild(child: TestSuite | TestCase): ReportedChild {
  return child.type === "test" ? reportTest(child) : reportSuite(child);
}

function reportModule(module: TestModule) {
  return {
    file: module.moduleId,
    fixtures: module.meta().bunSuiteFileFixtures,
    state: module.state(),
    errors: module.errors().map(errorSummary),
    children: [...module.children].map(reportChild),
  };
}

export class BunSuiteReporter implements Reporter {
  private candidates: string[] = [];
  private config?: {
    retry: unknown;
    sequencer: string | null;
    runner: string | null;
    vitestVersion: string;
    runnerVersion: string;
    pool: string;
    isolate: boolean;
  };

  onInit({ config }: Vitest): void {
    const versions = fixtureProbeVersions();
    const problem =
      fixtureProbeVersionProblem(versions.vitest, versions.runner) ??
      fixtureProbeConfigProblem(config.pool, config.isolate);
    if (problem) throw new Error(problem);
    this.config = {
      retry: config.retry,
      vitestVersion: versions.vitest,
      runnerVersion: versions.runner,
      pool: config.pool,
      isolate: config.isolate,
      sequencer:
        config.sequence.sequencer === RecordingSequencer
          ? "RecordingSequencer"
          : null,
      runner: config.runner === lifecycleRunnerPath ? "LifecycleRunner" : null,
    };
  }

  onTestRunStart(specifications: readonly TestSpecification[]): void {
    this.candidates = specifications.map((spec) => spec.moduleId);
  }

  onTestRunEnd(
    ...[modules, unhandledErrors, reason]: Parameters<
      NonNullable<Reporter["onTestRunEnd"]>
    >
  ): void {
    const dispatch = readDispatch();
    if (
      typeof dispatch !== "object" ||
      dispatch === null ||
      !("complete" in dispatch) ||
      dispatch.complete !== true ||
      !("dispatched" in dispatch) ||
      !Array.isArray(dispatch.dispatched)
    ) {
      throw new Error("Incomplete Bun suite dispatch artifact");
    }
    writeArtifact("report.json", {
      config: this.config,
      candidates: this.candidates,
      dispatched: dispatch.dispatched,
      reason,
      modules: modules.map(reportModule),
      unhandledErrors: unhandledErrors.map(errorSummary),
      complete: true,
    });
  }
}
