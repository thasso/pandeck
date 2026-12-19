/**
 * Start review through the REAL first-send flow (`runFirstSend` and each
 * engine's `create`), under the job's own host. Only the edges are faked: the
 * engines' stores (no real session starts), the runtime prompt, the
 * compaction-window save (the fault injected after creation) and the
 * checkout/provider reads of the job. What is under test is the order the
 * runner learns of a session in, which a faked first send would assume:
 *
 * - a session created and then refused or thrown out of its window step is
 *   on the job, so Retry resumes it and never creates a second;
 * - a refusal before creation publishes no session id (Claude's reservation
 *   stays on the server); Retry repeats the pinned runtime and Start review
 *   starts the job over on the current defaults;
 * - a creation that throws without saying whether a session exists ends the
 *   job without Retry for an engine that mints its own id;
 * - Retry runs the runtime pinned at the press, so defaults changed from
 *   Claude to pi in between can never create a second (unrecorded) session;
 * - a session whose id the job failed to record ends the job without Retry;
 * - a resumed session gets the Task link and project context a fresh one
 *   would have.
 *
 *   pnpm --filter @assistant/server test src/pullRequestReviewJobFirstSend.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import type { PullRequestReviewSettings } from "@assistant/shared";

const tmp = mkdtempSync(join(tmpdir(), "review-job-first-send-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "app.json"),
  JSON.stringify({ claudeSdk: { enabled: true } }),
);

// Every first-send prompt lands in the log at once: the runner's "started".
const prompted: string[] = [];
/** The attachment roles each prompt carried, in prompt order. */
const promptedRoles: string[][] = [];
vi.mock("./session/runtimePrompt.ts", async () => {
  const { PromptDeliveryReceipt } =
    await import("./session/runtime/promptDelivery.ts");
  return {
    subscribeHarnessOpened: () => () => {},
    promptRuntimeSession: (
      live: { sessionId: string },
      _text: string,
      options: { attachments?: { role?: string }[] } = {},
    ) => {
      prompted.push(live.sessionId);
      promptedRoles.push(
        (options.attachments ?? []).map((a) => a.role ?? "user"),
      );
      if (promptFault) {
        promptFault = false;
        return new PromptDeliveryReceipt(async () => {
          throw new Error("the runtime dropped the prompt");
        });
      }
      return new PromptDeliveryReceipt(async (receipt) => {
        receipt.appended({
          entryId: `entry-${prompted.length}`,
          runId: `run-${prompted.length}`,
          accepted: true,
          joined: false,
        });
      });
    },
  };
});

// The next prompt fails before it reaches the log (after the context).
let promptFault = false;

// The fault: the window a first send picked cannot be saved, or its save
// throws. The model-default window creation applies is left alone.
let windowFault: "refuse" | "throw" | undefined;
vi.mock("./sessionCompactionWindow.ts", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("./sessionCompactionWindow.ts")>();
  return {
    ...real,
    setSessionCompactionWindow: async (
      ...args: Parameters<typeof real.setSessionCompactionWindow>
    ) => {
      if (args[2] === "user" && windowFault === "throw")
        throw new Error("the window store exploded");
      if (args[2] === "user" && windowFault === "refuse")
        return { ok: false, message: "the window store is read-only" };
      return real.setSessionCompactionWindow(...args);
    },
  };
});

// Workshop reviews pass pi's environment gate wherever this runs.
vi.mock("./agents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agents.ts")>()),
  isAgentAvailable: () => true,
}));

const { piStore } = await import("./piSdk/piStore.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const models = await import("./piSdk/models.ts");
const { createCredentialProfile } = await import("./credentialProfiles.ts");
const { createTask, listSessionTasks } = await import("./tasks.ts");
const { projectStore } = await import("./db/projectStore.ts");
const { runFirstSend } = await import("./firstSendFlow.ts");
const { pullRequestReviewJobStore } =
  await import("./db/pullRequestReviewJobStore.ts");
const {
  recoverPullRequestReviewJobs,
  resetReviewJobRunnerForTests,
  retryPullRequestReviewJob,
  setReviewJobOperationsForTests,
  settleReviewJobsForTests,
  startPullRequestReviewJob,
} = await import("./pullRequestReviewJobRunner.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const HEAD = "c".repeat(40);
const piProfile = createCredentialProfile({
  name: "Pi reviewer",
  provider: "openai-codex",
});
const claudeProfile = createCredentialProfile({
  name: "Claude reviewer",
  provider: "claude",
});

/** Every session an engine store was asked to create, by id. */
let created: string[] = [];
let serial = 0;

function fakeLive(sessionId: string) {
  return {
    sessionId,
    id: sessionId,
    sessionMode: "default",
    modelSelection: () => ({}),
    setTitle: () => undefined,
    rename: async () => undefined,
    broadcastState: () => undefined,
    contextInfo: () => ({}),
  };
}

function settingsFor(
  harness: "pi" | "claude-sdk",
  overrides: Partial<PullRequestReviewSettings> = {},
): PullRequestReviewSettings {
  return {
    defaultsSaved: true,
    agentType: "workshop",
    agent: "",
    promptTemplate: "",
    thinkingLevel: "low",
    ...(harness === "pi"
      ? {
          provider: "openai-codex",
          modelId: "gpt-5",
          credentialProfileId: piProfile.id,
        }
      : {
          provider: "claude-sdk",
          modelId: "claude-opus-5-5",
          credentialProfileId: claudeProfile.id,
        }),
    ...overrides,
  };
}

/**
 * The job's operations, with the real first send. The send picks a
 * compaction window only when a window fault is armed, which is what makes
 * the engine's window step run; the job's checkout is the fake one, so the
 * staged worktree resolves to none (a workshop review needs none).
 */
function install(
  settings: PullRequestReviewSettings,
  { taskIds = [] }: { taskIds?: string[] } = {},
) {
  setReviewJobOperationsForTests({
    settings: () => settings,
    inventoryItem: (request) =>
      ({
        ...request,
        title: `Widget fix ${request.number}`,
        url: `https://github.com/acme/widgets/pull/${request.number}`,
        state: "open",
        taskIds,
      }) as never,
    checkout: async (request) => ({
      number: request.number,
      headBranch: "fix-widgets",
      outcome: {
        status: "created",
        worktreeId: `wt-${request.number}`,
        branch: "fix-widgets",
        path: tmp,
        head: HEAD,
        base: { status: "unknown" } as never,
        taskIds: [],
      },
    }),
    readPullRequest: async () => ({
      state: "open",
      headSha: HEAD,
      headBranch: "fix-widgets",
      baseBranch: "main",
    }),
    claimingTaskIds: () => [],
    isLiveTask: (taskId) => taskIds.includes(taskId),
    firstSend: (msg, host) =>
      runFirstSend(
        { ...msg, ...(windowFault ? { compactionWindow: 64_000 } : {}) },
        { ...host, stagedWorktree: async () => null },
      ),
    acquireSession: async (sessionId) =>
      created.includes(sessionId) ? (fakeLive(sessionId) as never) : undefined,
    sessionDeleted: () => false,
    messageCount: () => 0,
    sessionRowsChanged: () => undefined,
  });
}

async function start(number = 4000 + ++serial) {
  const response = startPullRequestReviewJob({
    projectId: "pandeck",
    provider: "github",
    repositoryKey: "acme/widgets",
    number,
    headSha: HEAD,
  });
  await settleReviewJobsForTests();
  return { response, id: response.job.id };
}

async function retry(id: string) {
  const response = retryPullRequestReviewJob(id);
  await settleReviewJobsForTests();
  return response;
}

beforeEach(() => {
  resetReviewJobRunnerForTests();
  created = [];
  prompted.length = 0;
  promptedRoles.length = 0;
  promptFault = false;
  windowFault = undefined;
  vi.spyOn(models, "findModelForProfile").mockResolvedValue({
    provider: "openai-codex",
    id: "gpt-5",
  } as never);
  vi.spyOn(piStore, "acquireNew").mockImplementation(async () => {
    const id = `pi-minted-${++serial}`;
    created.push(id);
    return fakeLive(id) as never;
  });
  vi.spyOn(claudeSdkStore, "acquire").mockImplementation((id: string) => {
    created.push(id);
    return fakeLive(id) as never;
  });
});

afterEach(async () => {
  await settleReviewJobsForTests();
  setReviewJobOperationsForTests(null);
  vi.restoreAllMocks();
});

for (const harness of ["pi", "claude-sdk"] as const)
  for (const fault of ["refuse", "throw"] as const)
    test(`${harness}: a session whose window step ${fault === "refuse" ? "refuses" : "throws"} after creation is the one Retry resumes`, async () => {
      install(settingsFor(harness));
      windowFault = fault;
      const { id } = await start();
      const failed = pullRequestReviewJobStore.get(id)!;
      assert.equal(created.length, 1, "the engine created one session");
      const [session] = created;
      assert.equal(failed.state, "failed");
      assert.equal(failed.sessionId, session, "the job knows the session");
      assert.equal(failed.retryable, true);
      assert.equal(
        pullRequestReviewJobStore.summary(id)!.sessionId,
        session,
        "the wire offers the session that exists",
      );
      assert.deepEqual(
        prompted,
        [],
        "the first send stopped before its prompt",
      );

      windowFault = undefined;
      await retry(id);
      const done = pullRequestReviewJobStore.get(id)!;
      assert.equal(done.state, "started");
      assert.equal(done.sessionId, session);
      assert.deepEqual(created, [session], "Retry created no second session");
      assert.deepEqual(prompted, [session], "Retry prompted that session");
    });

test("claude-sdk: a refusal before creation publishes no session; Retry repeats the pinned runtime and Start review starts the one session", async () => {
  // An agent definition that does not exist: the first send refuses it
  // before creation, after Claude's id was reserved.
  install(settingsFor("claude-sdk", { agent: "no-such-agent" }));
  const { response, id } = await start();
  const failed = pullRequestReviewJobStore.get(id)!;
  assert.equal(failed.state, "failed");
  assert.deepEqual(created, [], "nothing was created");
  assert.equal(failed.sessionId, undefined);
  assert.ok(failed.reservedSessionId, "Claude's id was reserved");
  assert.equal(
    pullRequestReviewJobStore.summary(id)!.sessionId,
    undefined,
    "no Open session to a session that does not exist",
  );
  assert.equal(response.job.sessionId, undefined, "nor on the press's reply");
  assert.equal(failed.retryable, true);

  // Retry runs the PINNED runtime: fixing the saved defaults does not reach
  // it, so it refuses the same way and still creates nothing.
  install(settingsFor("claude-sdk"));
  await retry(id);
  assert.deepEqual(created, [], "Retry ran the pinned (refused) runtime");
  assert.equal(pullRequestReviewJobStore.get(id)!.retryable, true);
  // Start review starts the job over on the defaults as they stand now.
  await start(failed.number);
  const done = pullRequestReviewJobStore.get(id)!;
  assert.equal(done.state, "started");
  assert.equal(created.length, 1);
  assert.equal(done.sessionId, created[0]);
  assert.equal(pullRequestReviewJobStore.summary(id)!.sessionId, created[0]);
});

test("a pinned account that no longer exists ends the job without Retry, and Start review starts over on the current defaults", async () => {
  install(
    settingsFor("claude-sdk", { credentialProfileId: "no-such-account" }),
  );
  const { id } = await start();
  const failed = pullRequestReviewJobStore.get(id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.retryable, false);
  assert.match(failed.reason!, /no longer exists.*Press Start review/);
  assert.deepEqual(created, []);
  assert.throws(() => retryPullRequestReviewJob(id), /no longer exists/);

  install(settingsFor("pi"));
  await start(failed.number);
  const done = pullRequestReviewJobStore.get(id)!;
  assert.equal(done.state, "started");
  assert.equal(done.harness, "pi", "the restart pinned the current defaults");
  assert.equal(created.length, 1);
  assert.equal(done.sessionId, created[0]);
});

test("defaults switched from Claude to pi after a refused Claude attempt never make Retry create a second session", async () => {
  // B2-R1: the Claude attempt is refused before creation and keeps its
  // reserved id; the user then saves pi as the review runtime.
  install(settingsFor("claude-sdk", { agent: "no-such-agent" }));
  const { id } = await start();
  const refused = pullRequestReviewJobStore.get(id)!;
  assert.equal(refused.state, "failed");
  assert.ok(refused.reservedSessionId);
  assert.deepEqual(created, []);

  install(settingsFor("pi"));
  for (let attempt = 0; attempt < 2; attempt++) {
    const job = pullRequestReviewJobStore.get(id)!;
    if (job.state !== "failed" || !job.retryable) break;
    await retry(id);
  }
  assert.ok(
    created.length <= 1,
    `Retry created ${created.length} sessions: ${created.join(", ")}`,
  );
  const afterRetries = pullRequestReviewJobStore.get(id)!;
  if (created.length === 1)
    assert.equal(afterRetries.sessionId, created[0], "and it is recorded");
  else
    assert.equal(
      afterRetries.harness,
      "claude-sdk",
      "Retry kept the pinned Claude runtime",
    );

  // Start review on the head starts the job over with pi: exactly one
  // session, and the job names it.
  await start(refused.number);
  const done = pullRequestReviewJobStore.get(id)!;
  assert.equal(done.state, "started");
  assert.equal(created.length, 1, `sessions: ${created.join(", ")}`);
  assert.equal(done.sessionId, created[0]);
  assert.equal(done.reservedSessionId, undefined);
});

for (const harness of ["pi", "claude-sdk"] as const)
  test(`${harness}: a session whose id the job fails to record ends the job without Retry`, async () => {
    install(settingsFor(harness));
    const transition = pullRequestReviewJobStore.transition;
    vi.spyOn(pullRequestReviewJobStore, "transition").mockImplementation(
      (jobId, from, patch, now) => {
        if (typeof patch.sessionId === "string")
          throw new Error("the disk is full");
        return transition(jobId, from, patch, now);
      },
    );
    const { id } = await start();
    vi.mocked(pullRequestReviewJobStore.transition).mockRestore();
    const failed = pullRequestReviewJobStore.get(id)!;
    assert.equal(created.length, 1, "the engine created the session");
    assert.deepEqual(prompted, [], "nothing ran on it after");
    assert.equal(failed.state, "failed");
    assert.equal(failed.sessionId, undefined, "its id was never written");
    assert.equal(failed.retryable, false, "a retry could be a second session");
    assert.match(failed.reason!, /could not record it.*the disk is full/);
    assert.throws(() => retryPullRequestReviewJob(id), /could not record it/);
    const again = await start(failed.number);
    assert.equal(again.response.created, false);
    assert.equal(again.response.job.retryable, false);
    recoverPullRequestReviewJobs();
    assert.equal(pullRequestReviewJobStore.get(id)!.retryable, false);
    assert.equal(created.length, 1, "never a second session");
  });

for (const harness of ["pi", "claude-sdk"] as const)
  for (const fault of ["window", "prompt"] as const)
    for (const linked of ["a Task", "the project"] as const)
      test(`${harness}: a session resumed after its ${fault} step failed gets ${linked}'s link and context, once`, async () => {
        projectStore.put({
          id: "pandeck",
          name: "Pandeck",
          key: "PD",
          description: "Agent sessions, supervised.",
          status: "active",
          localPaths: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        const task =
          linked === "a Task"
            ? createTask({
                title: "Review the widget fix",
                projectId: "pandeck",
                source: { createdBy: "user" },
              })
            : undefined;
        install(settingsFor(harness), { taskIds: task ? [task.id] : [] });
        // The window step fails before the context is applied; the prompt
        // fails after it was.
        if (fault === "window") windowFault = "refuse";
        else promptFault = true;
        const { id } = await start();
        const [session] = created;
        const failed = pullRequestReviewJobStore.get(id)!;
        assert.equal(failed.state, "failed");
        assert.equal(failed.sessionId, session);

        windowFault = undefined;
        await retry(id);
        assert.equal(pullRequestReviewJobStore.get(id)!.state, "started");
        assert.deepEqual(created, [session], "one session");
        const expected = task ? "task-context" : "project-context";
        assert.deepEqual(
          promptedRoles.at(-1),
          [expected],
          "the resumed prompt carries the context, once",
        );
        if (task)
          assert.deepEqual(
            listSessionTasks("developer", session!).map((t) => t.id),
            [task.id],
            "the resumed session is linked to the Task, once",
          );
        else assert.equal(projectStore.sessionProjectOf(session!), "pandeck");
      });
