import { TestRunner, type RunnerTestCase, type RunnerTestSuite } from "vitest";
import { fixtureEvidence, type FixtureEvidence } from "./fixturesPresence.ts";

interface BodyBoundaries {
  bodyStarted: boolean;
  errorsAtBodyStart?: number;
  errorsAtBodyEnd?: number;
  fixtures: FixtureEvidence;
}

declare module "vitest" {
  interface TaskMeta {
    bunSuite?: BodyBoundaries;
    bunSuiteFileFixtures?: FixtureEvidence;
  }
}

function* suites(suite: RunnerTestSuite): Iterable<RunnerTestSuite> {
  yield suite;
  for (const child of suite.tasks)
    if (child.type === "suite") yield* suites(child);
}

export default class LifecycleRunner extends TestRunner {
  async runTask(test: RunnerTestCase): Promise<void> {
    test.meta.bunSuite = {
      bodyStarted: true,
      errorsAtBodyStart: test.result?.errors?.length ?? 0,
      fixtures: fixtureEvidence(
        [test.suite ?? test.file],
        this.pool,
        this.config.isolate,
      ),
    };
    // getTestFn is Vitest's public alias of getFn. Its unchanged callback includes
    // timeout, cancellation and fixture setup before the user handler starts.
    const fn = TestRunner.getTestFn(test);
    if (!fn)
      throw new Error(
        "Test function is not found. Did you add it using `setFn`?",
      );
    await fn();
  }

  onTaskFinished(test: RunnerTestCase): void {
    // Called even if beforeEach threw, after the body/assertion checks and before teardown.
    test.meta.bunSuite ??= {
      bodyStarted: false,
      fixtures: fixtureEvidence(
        [test.suite ?? test.file],
        this.pool,
        this.config.isolate,
      ),
    };
    test.meta.bunSuite.errorsAtBodyEnd = test.result?.errors?.length ?? 0;
  }

  override async onAfterRunSuite(suite: RunnerTestSuite): Promise<void> {
    await super.onAfterRunSuite(suite);
    // No failure in a fixture-declaring file is listable, even if a different
    // test, a nested suite or a late hook declared the fixture.
    if (suite === suite.file) {
      suite.meta.bunSuiteFileFixtures = fixtureEvidence(
        [...suites(suite)],
        this.pool,
        this.config.isolate,
      );
    }
  }
}
