/**
 * Starting a code-delivery Workflow Run ([Task-366](pa://task/366)). Run with:
 *   pnpm --filter @assistant/server test src/workflow/runStart.test.ts
 *
 * Against a real temp git repository and the real stores, like
 * `firstSendWorktreeProvision.test.ts`: the naming agent has no credentials
 * here, so `generateWorktreeSuffix` takes its documented timestamp fallback —
 * naming must never block a start. No agent executor is registered (that is
 * step 4), so a successful start is expected to end PAUSED saying exactly that,
 * with the first implement step reserved.
 *
 * Role configs are untrusted wire input that the run PERSISTS, so every
 * refusal test asserts the double negative: the start throws AND no run row
 * (and no worktree) was created.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, test, vi } from "vitest";
import type {
  CodeDeliveryWorkflowConfig,
  WorkflowActor,
  WorkflowRunStartPhase,
} from "@assistant/shared";

const tmp = mkdtempSync(join(tmpdir(), "workflow-run-start-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "app.json"),
  JSON.stringify({ claudeSdk: { enabled: true } }),
);

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  );
}

const repoPath = join(tmp, "mainrepo");
mkdirSync(repoPath, { recursive: true });
sh(repoPath, "init", "-b", "main");
writeFileSync(join(repoPath, "readme.md"), "hello\n");
sh(repoPath, "add", "-A");
sh(repoPath, "commit", "-m", "init");

const { startCodeDeliveryRun, startingCeilingUpdateForPlan } =
  await import("./runStart.ts");
const store = await import("../db/workflowStore.ts");
const { resetWorkflowEngineForTests } = await import("./engine.ts");
const { createTask } = await import("../tasks.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { getWorktree, taskIdsForWorktree, listWorktrees } =
  await import("../db/worktreeStore.ts");
const { createCredentialProfile, setCredentialProfileEnabled } =
  await import("../credentialProfiles.ts");
const accountRouter = await import("../accountRouter.ts");
const { closeDb } = await import("../db/index.ts");
const { setFirstCommitHooksForTests } =
  await import("../worktrees/firstCommit.ts");

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

projectStore.put({
  id: "wf-proj",
  name: "Workflow Project",
  key: "WF",
  description: "",
  status: "active",
  localPaths: [{ path: repoPath, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt-root"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});
projectStore.put({
  id: "no-repo-proj",
  name: "No Repo Project",
  key: "NR",
  description: "",
  status: "active",
  localPaths: [],
  worktreeRoot: join(tmp, "wt-root"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const USER: WorkflowActor = { kind: "user" };

// Real accounts, so the resolution being tested is the real one: two enabled
// Claude profiles, a disabled one, and an OpenAI profile for the family
// mismatch case.
const claudeProfile = createCredentialProfile({
  name: "Claude Main",
  provider: "claude",
});
const claudeProfileTwo = createCredentialProfile({
  name: "Claude Work",
  provider: "claude",
});
const disabledProfile = createCredentialProfile({
  name: "Claude Disabled",
  provider: "claude",
});
setCredentialProfileEnabled(disabledProfile.id, false);
const openAiProfile = createCredentialProfile({
  name: "OpenAI Main",
  provider: "openai-codex",
});

const config: CodeDeliveryWorkflowConfig = {
  coordinator: {
    provider: "claude-sdk",
    modelId: "haiku",
    thinkingLevel: "low",
    credentialProfileId: claudeProfile.id,
  },
  roles: {
    implementer: [
      {
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "medium",
        credentialProfileId: claudeProfile.id,
        family: "claude",
      },
      {
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "high",
        credentialProfileId: claudeProfileTwo.id,
        family: "claude",
      },
    ],
    reviewer: [
      {
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "high",
        credentialProfileId: claudeProfileTwo.id,
        family: "claude",
      },
    ],
    fixer: [],
    verdict: [],
  },
  reviewerPromptOverride: "  Be strict about tests.  ",
};

/** A role set of `count` runnable configurations (all resolvable here). */
function candidatesOf(
  count: number,
): CodeDeliveryWorkflowConfig["roles"]["implementer"] {
  return Array.from({ length: count }, (_entry, index) => ({
    provider: "claude-sdk",
    modelId: ["sonnet", "opus", "haiku"][index % 3]!,
    thinkingLevel: "medium" as const,
    credentialProfileId: claudeProfile.id,
    family: "claude",
  }));
}

function makeTask(projectId?: string, jiraKey?: string): string {
  return createTask({
    title: "Add the widget",
    description: "The widget needs adding.",
    ...(projectId ? { projectId } : {}),
    ...(jiraKey ? { ticket: { source: "jira" as const, ref: jiraKey } } : {}),
    source: { createdBy: "user" },
  }).id;
}

/** Assert a refused start created NOTHING: no run row, no new worktree. */
async function assertRefused(
  taskId: string,
  brokenConfig: CodeDeliveryWorkflowConfig,
  pattern: RegExp,
): Promise<void> {
  const worktreesBefore = listWorktrees({}).length;
  await assert.rejects(
    startCodeDeliveryRun({
      taskId,
      config: brokenConfig,
      limits: { maxIterations: 3, maxReviewPasses: 1 },
      actor: USER,
    }),
    pattern,
  );
  assert.equal(store.listRuns().length, 0);
  assert.equal(listWorktrees({}).length, worktreesBefore);
}

beforeEach(() => {
  resetWorkflowEngineForTests();
  store.resetWorkflowStoreForTests();
});

test("a start provisions the worktree, records the config, and hands over to the engine", async () => {
  const taskId = makeTask("wf-proj", "NEB-1234");
  const phases: WorkflowRunStartPhase[] = [];
  const run = await startCodeDeliveryRun({
    taskId,
    config,
    limits: { maxIterations: 3, maxReviewPasses: 1 },
    actor: USER,
    report: (update) => phases.push(update.phase),
  });

  assert.equal(run.taskId, Number(taskId));
  assert.equal(run.projectId, "wf-proj");
  assert.equal(run.recipeId, "code-delivery");
  assert.equal(run.maxIterations, 3);
  assert.equal(run.maxReviewPasses, 1);
  assert.equal(
    startingCeilingUpdateForPlan(run, "high"),
    undefined,
    "the plan cannot override explicitly configured ceilings",
  );

  // The captured config survives resolved and sanitized: trimmed override,
  // the RESOLVED account per role, no extras.
  assert.deepEqual(run.config, {
    coordinator: {
      provider: "claude-sdk",
      modelId: "haiku",
      thinkingLevel: "low",
      credentialProfileId: claudeProfile.id,
    },
    roles: {
      implementer: [
        {
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "medium",
          credentialProfileId: claudeProfile.id,
          family: "claude",
        },
        {
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          credentialProfileId: claudeProfileTwo.id,
          family: "claude",
        },
      ],
      reviewer: [
        {
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          credentialProfileId: claudeProfileTwo.id,
          family: "claude",
        },
      ],
      fixer: [],
      verdict: [],
    },
    earlyPush: true,
    ciTimeoutMs: 600_000,
    ciPollIntervalMs: 5_000,
    startingCeilings: { mode: "explicit" },
    reviewerPromptOverride: "Be strict about tests.",
  });

  // The run owns a worktree whose branch leads with the primary Jira issue,
  // and the worktree is linked back to the Task like any Task-staged checkout.
  assert.ok(run.worktreeId, "worktree attached");
  assert.ok(run.branch?.startsWith("neb-1234-"), `branch ${run.branch}`);
  assert.deepEqual(taskIdsForWorktree(run.worktreeId!), [taskId]);

  // The engine advanced: the first worktree-free coordinator step is reserved, and
  // with no agent executor registered the run pauses saying exactly that.
  const steps = store.listSteps(run.id);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.kind, "agent");
  assert.equal(
    (steps[0]!.payload as Record<string, unknown>).role,
    "coordinator",
  );
  assert.equal(steps[0]!.status, "pending");
  assert.equal(run.lifecycle, "paused");
  assert.match(run.lifecycleReason ?? "", /no agent executor is registered/);

  assert.deepEqual(phases, ["naming", "creating", "started"]);
});

test("standalone workflows route every unpinned role at its fixed model and effort", async () => {
  const picker = vi
    .spyOn(accountRouter, "pickAccount")
    .mockResolvedValue({ profileId: claudeProfileTwo.id });
  const unpin = <T extends { credentialProfileId?: string }>({
    credentialProfileId: _credentialProfileId,
    ...role
  }: T) => role;
  const unpinnedConfig: CodeDeliveryWorkflowConfig = {
    coordinator: unpin(config.coordinator),
    roles: {
      implementer: config.roles.implementer.map(unpin),
      reviewer: config.roles.reviewer.map(unpin),
      fixer: [],
      verdict: [],
    },
  };

  let run: Awaited<ReturnType<typeof startCodeDeliveryRun>>;
  try {
    run = await startCodeDeliveryRun({
      taskId: makeTask("wf-proj"),
      config: unpinnedConfig,
      limits: { maxIterations: 3, maxReviewPasses: 1 },
      actor: USER,
    });
    assert.deepEqual(
      picker.mock.calls
        .map(([request]) => request)
        .filter((request) => request.model.provider === "claude-sdk"),
      [
        {
          model: { provider: "claude-sdk", modelId: "haiku" },
          thinkingLevel: "low",
        },
        ...[...config.roles.implementer, ...config.roles.reviewer].map(
          (role) => ({
            model: { provider: role.provider, modelId: role.modelId },
            thinkingLevel: role.thinkingLevel,
          }),
        ),
      ],
    );
  } finally {
    picker.mockRestore();
  }

  const saved = run.config as Record<string, unknown>;
  const coordinator = saved.coordinator as Record<string, unknown>;
  assert.equal(coordinator.credentialProfileId, claudeProfileTwo.id);
  assert.equal(coordinator.provider, "claude-sdk");
  assert.equal(coordinator.modelId, "haiku");
  assert.equal(coordinator.thinkingLevel, "low");
  const roles = saved.roles as Record<string, Array<Record<string, unknown>>>;
  assert.deepEqual(
    roles.implementer?.map(({ credentialProfileId }) => credentialProfileId),
    [claudeProfileTwo.id, claudeProfileTwo.id],
  );
  assert.deepEqual(
    roles.implementer?.map(({ provider, modelId, thinkingLevel }) => [
      provider,
      modelId,
      thinkingLevel,
    ]),
    [
      ["claude-sdk", "sonnet", "medium"],
      ["claude-sdk", "opus", "high"],
    ],
  );
});

test("an explicitly selected pushed base is trimmed and passed to worktree creation", async () => {
  sh(repoPath, "branch", "epic", "main");
  sh(repoPath, "update-ref", "refs/remotes/origin/epic", "refs/heads/epic");
  const run = await startCodeDeliveryRun({
    taskId: makeTask("wf-proj"),
    config,
    baseBranch: "  epic  ",
    actor: USER,
  });

  assert.ok(run.worktreeId);
  const worktree = getWorktree(run.worktreeId!);
  assert.equal(worktree?.baseBranch, "epic");
  assert.equal(worktree?.baseCommit, sh(repoPath, "rev-parse", "epic").trim());
});

test("unknown and unpushed bases are refused before the run row is created", async () => {
  const taskId = makeTask("wf-proj");
  const worktreesBefore = listWorktrees({}).length;
  await assert.rejects(
    startCodeDeliveryRun({
      taskId,
      config,
      baseBranch: "missing-epic",
      actor: USER,
    }),
    /does not exist as a local branch/,
  );
  sh(repoPath, "branch", "local-only-epic", "main");
  await assert.rejects(
    startCodeDeliveryRun({
      taskId,
      config,
      baseBranch: "local-only-epic",
      actor: USER,
    }),
    /has not been pushed to origin/,
  );
  assert.equal(store.listRuns().length, 0);
  assert.equal(listWorktrees({}).length, worktreesBefore);
});

test("an automatic start waits at legal floors for the complexity plan", async () => {
  const taskId = makeTask("wf-proj");
  const run = await startCodeDeliveryRun({
    taskId,
    config,
    actor: USER,
  });

  assert.equal(run.maxIterations, 0);
  assert.equal(run.maxReviewPasses, 1);
  assert.deepEqual((run.config as Record<string, unknown>).startingCeilings, {
    mode: "plan-complexity",
  });
});

test("limits are clamped into the offered bounds", async () => {
  const taskId = makeTask("wf-proj");
  const run = await startCodeDeliveryRun({
    taskId,
    config,
    limits: { maxIterations: 999, maxReviewPasses: 99 },
    actor: USER,
  });
  assert.equal(run.maxIterations, 10);
  assert.equal(run.maxReviewPasses, 5);
});

test("optional roles change nothing about the run's ceilings", async () => {
  // They used to raise a session floor, because sessions were rationed beside
  // the ceilings; now they follow from them and a configured fixer or verdict
  // is purely a candidate set the coordinator may choose from.
  const candidate = config.roles.implementer[0]!;
  const run = await startCodeDeliveryRun({
    taskId: makeTask("wf-proj"),
    config: {
      ...config,
      roles: {
        ...config.roles,
        fixer: [candidate],
        verdict: [candidate],
      },
    },
    limits: { maxIterations: 3, maxReviewPasses: 2 },
    actor: USER,
  });
  assert.equal(run.maxReviewPasses, 2);
  assert.equal(run.maxIterations, 3);
});

test("role sets enforce their independent bounds", async () => {
  const six = await startCodeDeliveryRun({
    taskId: makeTask("wf-proj"),
    config: {
      ...config,
      roles: { ...config.roles, implementer: candidatesOf(6) },
    },
    limits: { maxIterations: 3, maxReviewPasses: 1 },
    actor: USER,
  });
  assert.equal(
    (six.config as { roles: { implementer: unknown[] } }).roles.implementer
      .length,
    6,
  );

  store.resetWorkflowStoreForTests();
  const taskId = makeTask("wf-proj");
  await assertRefused(
    taskId,
    { ...config, roles: { ...config.roles, reviewer: [] } },
    /reviewer role set must contain between 1 and 6 configurations/,
  );
  await assertRefused(
    taskId,
    { ...config, roles: { ...config.roles, verdict: candidatesOf(7) } },
    /verdict role set must contain between 0 and 6 configurations/,
  );
});

test("an unknown Task is refused before anything is created", async () => {
  await assert.rejects(
    startCodeDeliveryRun({
      taskId: "999999",
      config,
      limits: { maxIterations: 3, maxReviewPasses: 1 },
      actor: USER,
    }),
    /Unknown Task/,
  );
  assert.equal(store.listRuns().length, 0);
});

test("a Task without a git-backed Project is refused before anything is created", async () => {
  await assertRefused(makeTask(), config, /has no Project/);
  await assertRefused(
    makeTask("no-repo-proj"),
    config,
    /no local path that is a git repository/,
  );
});

/**
 * An unborn repository registered as `id`'s main checkout, with git isolated
 * from this machine's identity for the duration of `body`: the first commit
 * takes the host's identity when git resolves one.
 */
async function withUnbornProject(
  id: string,
  key: string,
  setup: (dir: string) => void,
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = join(tmp, id);
  mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", "trunk");
  setup(dir);
  projectStore.put({
    id,
    name: `Project ${id}`,
    key,
    description: "",
    status: "active",
    localPaths: [{ path: dir, kind: "repo", match: "prefix" }],
    worktreeRoot: join(tmp, "wt-root"),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const home = join(tmp, `${id}-home`);
  mkdirSync(home);
  const globalConfig = join(tmp, `${id}.gitconfig`);
  writeFileSync(globalConfig, "");
  const isolated = {
    HOME: home,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const unset = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "EMAIL",
  ];
  const saved = Object.fromEntries(
    [...Object.keys(isolated), ...unset].map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, isolated);
  for (const key of unset) delete process.env[key];
  try {
    await body(dir);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("an unborn repository with a remote is refused before the run row exists", async () => {
  const remote = join(tmp, "unborn-remote.git");
  sh(tmp, "init", "-q", "--bare", "-b", "trunk", remote);
  await withUnbornProject(
    "unborn-remote",
    "UBR",
    (dir) => sh(dir, "remote", "add", "origin", remote),
    async (dir) => {
      const expected = `Project Project unborn-remote's main checkout at ${realpathSync(dir)} is on branch trunk, which has no commits yet, so no worktree can branch from it. If its remote already has commits, pull them into this checkout first; otherwise make a first commit there (an empty one is enough: git commit --allow-empty -m "Initial commit"). Then try again.`;
      await assertRefused(
        makeTask("unborn-remote"),
        config,
        new RegExp(
          "^Error: " + expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
        ),
      );
      assert.equal(
        spawnSync("git", ["rev-parse", "--verify", "--quiet", "trunk"], {
          cwd: dir,
        }).status,
        1,
        "no commit was written",
      );
    },
  );
});

test("a brand-new repository starts: provisioning makes the first commit and the worktree", async () => {
  await withUnbornProject(
    "unborn-new",
    "UBN",
    () => {},
    async (dir) => {
      const run = await startCodeDeliveryRun({
        taskId: makeTask("unborn-new"),
        config,
        limits: { maxIterations: 3, maxReviewPasses: 1 },
        actor: USER,
      });
      const tip = sh(dir, "rev-parse", "trunk").trim();
      assert.ok(run.worktreeId, "worktree attached");
      const worktree = getWorktree(run.worktreeId!);
      assert.ok(worktree);
      assert.equal(worktree.baseBranch, "trunk");
      assert.equal(worktree.baseCommit, tip);
      assert.equal(sh(dir, "rev-list", "--count", "trunk").trim(), "1");
      assert.equal(
        sh(dir, "log", "-1", "--format=%an <%ae>|%s", "trunk").trim(),
        "Pandeck <pandeck@localhost>|Initial commit",
      );
      // Started: this harness registers no agent executor, so a successfully
      // provisioned run pauses for exactly that reason and no other.
      const steps = store.listSteps(run.id);
      assert.equal(steps.length, 1);
      assert.equal(run.lifecycle, "paused");
      assert.equal(
        run.lifecycleReason,
        `no agent executor is registered, so step ${steps[0]!.id} cannot run`,
      );
    },
  );
});

test("a branch an outside writer creates during the start's check is adopted, with no Initial commit", async () => {
  await withUnbornProject(
    "unborn-born",
    "UBB",
    () => {},
    async (dir) => {
      let external = "";
      setFirstCommitHooksForTests({
        eligibilityProbe: (args) => {
          if (external || args[0] !== "for-each-ref") return;
          const tree = sh(dir, "hash-object", "-t", "tree", "/dev/null").trim();
          external = sh(
            dir,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit-tree",
            tree,
            "-m",
            "external",
          ).trim();
          sh(dir, "update-ref", "refs/heads/trunk", external);
        },
      });
      try {
        const run = await startCodeDeliveryRun({
          taskId: makeTask("unborn-born"),
          config,
          limits: { maxIterations: 3, maxReviewPasses: 1 },
          actor: USER,
        });
        assert.ok(external, "the outside writer ran during the check");
        assert.ok(run.worktreeId, "worktree attached");
        assert.equal(getWorktree(run.worktreeId!)?.baseCommit, external);
        assert.equal(
          sh(dir, "log", "--all", "--format=%s").trim(),
          "external",
          "no Initial commit was written",
        );
        const steps = store.listSteps(run.id);
        assert.equal(
          run.lifecycleReason,
          `no agent executor is registered, so step ${steps[0]!.id} cannot run`,
        );
      } finally {
        setFirstCommitHooksForTests(undefined);
      }
    },
  );
});

test("an unknown or disabled account is refused before anything is created", async () => {
  const taskId = makeTask("wf-proj");
  await assertRefused(
    taskId,
    {
      ...config,
      roles: {
        ...config.roles,
        implementer: [
          { ...config.roles.implementer[0]!, credentialProfileId: "cp_gone" },
        ],
      },
    },
    /implementer role set entry 1 account "cp_gone" is not an enabled credential profile/,
  );
  await assertRefused(
    taskId,
    {
      ...config,
      roles: {
        ...config.roles,
        reviewer: [
          {
            ...config.roles.reviewer[0]!,
            credentialProfileId: disabledProfile.id,
          },
        ],
      },
    },
    /reviewer role set entry 1 account .* is not an enabled credential profile/,
  );
});

test("an account of the wrong provider family is refused", async () => {
  await assertRefused(
    makeTask("wf-proj"),
    {
      ...config,
      roles: {
        ...config.roles,
        implementer: [
          {
            ...config.roles.implementer[0]!,
            credentialProfileId: openAiProfile.id,
          },
        ],
      },
    },
    /does not serve claude-sdk:sonnet; pick an account that does/,
  );
});

test("a model the account does not offer is refused", async () => {
  await assertRefused(
    makeTask("wf-proj"),
    {
      ...config,
      roles: {
        ...config.roles,
        reviewer: [
          { ...config.roles.reviewer[0]!, modelId: "claude-sonnet-5" },
        ],
      },
    },
    /claude-sdk:claude-sonnet-5 is not available on the reviewer role set entry 1 account/,
  );
});

test("a thinking level the picker offers is accepted", async () => {
  // The server's list lets opus/sonnet/haiku run with thinking off.
  const run = await startCodeDeliveryRun({
    taskId: makeTask("wf-proj"),
    config: {
      ...config,
      roles: {
        ...config.roles,
        implementer: [
          { ...config.roles.implementer[0]!, thinkingLevel: "off" },
        ],
      },
    },
    limits: { maxIterations: 3, maxReviewPasses: 1 },
    actor: USER,
  });
  assert.ok(run.id);
});

test("a thinking level the model does not accept is refused", async () => {
  await assertRefused(
    makeTask("wf-proj"),
    {
      ...config,
      // Fable accepts low…xhigh only; "off" is not among them (the account's
      // offered list, the same one the sheet's picker shows, decides).
      roles: {
        ...config.roles,
        implementer: [
          {
            ...config.roles.implementer[0]!,
            modelId: "fable",
            thinkingLevel: "off",
          },
        ],
      },
    },
    /does not accept thinking level "off" for the implementer role set entry 1 role/,
  );
});

test("an oversized prompt override is rejected, not truncated", async () => {
  await assertRefused(
    makeTask("wf-proj"),
    {
      ...config,
      implementerPromptOverride: "x".repeat(4_001),
    },
    /prompt override/,
  );
});

test("a provisioning failure pauses the durable run with the reason", async () => {
  const taskId = makeTask("wf-proj");
  // Sabotage worktree creation only: the repo resolves (createRun proceeds),
  // but `git worktree add` cannot create the checkout because a FILE occupies
  // the worktree root.
  const project = projectStore.get("wf-proj")!;
  const brokenRoot = join(tmp, "broken-root");
  writeFileSync(brokenRoot, "not a directory\n");
  projectStore.put({ ...project, worktreeRoot: brokenRoot });
  try {
    const phases: WorkflowRunStartPhase[] = [];
    const run = await startCodeDeliveryRun({
      taskId,
      config,
      limits: { maxIterations: 3, maxReviewPasses: 1 },
      actor: USER,
      report: (update) => phases.push(update.phase),
    });
    assert.equal(run.lifecycle, "paused");
    assert.match(run.lifecycleReason ?? "", /worktree provisioning failed/);
    assert.equal(run.worktreeId, undefined);
    assert.equal(phases[phases.length - 1], "failed");
  } finally {
    projectStore.put(project);
  }
});
