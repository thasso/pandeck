/**
 * HTTP read-surface tests: the widened route must serve a percent-encoded
 * synthetic `main:<projectId>` id, reject malformed percent-encoding with a
 * controlled 400 (not an unhandled throw), and 404 an unknown worktree. Run:
 *   pnpm --filter @assistant/server test src/worktrees/worktreeHttp.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import type {
  CleanupAssessmentResponse,
  WorktreeCleanupReport,
} from "@assistant/shared";
import { deferred } from "../test/fakeLoginHoldLink.ts";

vi.mock("../harnesses/oneShot.ts", async (original) => ({
  ...(await original<typeof import("../harnesses/oneShot.ts")>()),
  runOneShot: vi.fn(),
}));

// Worker scripts match Git's absolute paths, not a temp directory alias.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "worktree-http-test-")));
process.env.ASSISTANT_CWD = tmp;

const { handleWorktreeApi } = await import("./worktreeHttp.ts");
const { mainWorktreeId } = await import("./worktreeResolve.ts");
const { projectStore } = await import("../db/projectStore.ts");
const {
  insertWorktree,
  linkSessionToWorktree,
  linkTaskToWorktree,
  recordWorktreeCreator,
  markWorktreeRemovedForTests,
} = await import("../db/worktreeStore.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { taskStore } = await import("../db/taskStore.ts");
const { pullRequestCardStore } = await import("../db/pullRequestCardStore.ts");
const { beginCleanupAssessmentEvidence } =
  await import("./worktreeCleanupAssessment.ts");
const { getDb } = await import("../db/index.ts");
const { raceAbort } = await import("../httpRetry.ts");
const { scriptWorkerAnswersForTests } =
  await import("../test/workerAnswers.ts");
const { FILE_METHODS } = await import("../workerProtocol/fileMethods.ts");
const { runOneShot, NoHelperModelError } =
  await import("../harnesses/oneShot.ts");
const { EnterpriseAccountRequiredError } =
  await import("../settingsModelSlots.ts");

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  );
}

const repoPath = join(tmp, "httprepo");
mkdirSync(repoPath, { recursive: true });
sh(repoPath, "init", "-b", "main");
writeFileSync(join(repoPath, "readme.md"), "hello\n");
sh(repoPath, "add", "-A");
sh(repoPath, "commit", "-m", "init");

projectStore.put({
  id: "http-proj",
  name: "Http Project",
  key: "HP",
  description: "",
  status: "active",
  localPaths: [{ path: repoPath, kind: "repo", match: "prefix" }],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

/** Drive the handler against a path and return {status, body, raw bytes, headers}. */
async function callRaw(
  pathname: string,
): Promise<{ status: number; raw: Buffer; headers: Record<string, string> }> {
  let status = 0;
  let raw: Buffer = Buffer.alloc(0);
  let headers: Record<string, string> = {};
  const res = {
    writeHead(code: number, sent?: Record<string, string>) {
      status = code;
      headers = sent ?? {};
    },
    end(chunk?: string | Buffer) {
      raw =
        typeof chunk === "string"
          ? Buffer.from(chunk)
          : (chunk ?? Buffer.alloc(0));
    },
  } as unknown as ServerResponse;
  const req = { method: "GET" } as IncomingMessage;
  await handleWorktreeApi(req, res, new URL(`http://x${pathname}`), () => ({}));
  return { status, raw, headers };
}

async function call(
  pathname: string,
): Promise<{ status: number; body: unknown }> {
  const { status, raw } = await callRaw(pathname);
  return {
    status,
    body: raw.length ? JSON.parse(raw.toString("utf8")) : undefined,
  };
}

/** Drive the handler with a POST + JSON body (fake streamed request). */
async function postJson(
  pathname: string,
  payload: unknown,
): Promise<{ status: number; body: unknown }> {
  let status = 0;
  let raw = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      raw = typeof chunk === "string" ? chunk : "";
    },
  } as unknown as ServerResponse;
  const bytes = Buffer.from(JSON.stringify(payload ?? {}));
  const handlers = new Map<string, (arg?: unknown) => void>();
  const req = {
    method: "POST",
    headers: { "content-type": "application/json" },
    on(event: string, cb: (arg?: unknown) => void) {
      handlers.set(event, cb);
      if (event === "end") {
        queueMicrotask(() => {
          handlers.get("data")?.(bytes);
          handlers.get("end")?.();
        });
      }
      return req;
    },
    destroy() {},
  } as unknown as IncomingMessage;
  await handleWorktreeApi(req, res, new URL(`http://x${pathname}`), () => ({}));
  return { status, body: raw ? JSON.parse(raw) : undefined };
}

test("serves a percent-encoded main:<projectId> status route", async () => {
  const id = mainWorktreeId("http-proj");
  const { status, body } = await call(
    `/api/worktrees/${encodeURIComponent(id)}/status`,
  );
  assert.equal(status, 200);
  assert.equal((body as { worktreeId: string }).worktreeId, id);
});

test("cleanup report uses only its spawned registry id, with no-store evidence", async () => {
  const id = "cleanup%fixture";
  const path = join(tmp, "report-checkout");
  sh(repoPath, "worktree", "add", "-b", "report-checkout", path);
  const tip = sh(repoPath, "rev-parse", "HEAD").trim();
  insertWorktree({
    id,
    path,
    branch: "report-checkout",
    status: "active",
    mainRepoRoot: repoPath,
    projectId: "http-proj",
    baseBranch: "main",
    baseCommit: tip,
    createdAt: 0,
    updatedAt: 0,
    removedAt: null,
    mergeStateJson: null,
  });
  const endpoint = `/api/worktrees/${encodeURIComponent(id)}/cleanup-report`;
  const { status, raw, headers } = await callRaw(
    `${endpoint}?path=/some/other/checkout&branch=other`,
  );
  assert.equal(status, 200);
  assert.equal(headers["Cache-Control"], "no-store");
  const report = JSON.parse(raw.toString("utf8"));
  assert.equal(report.worktreeId, id);
  assert.equal(report.checkout, "on-branch");
  assert.equal(report.branchTip, tip);
  assert.equal(report.details.path, path);
  assert.equal((await postJson(endpoint, {})).status, 405);
  for (const id of ["unknown", mainWorktreeId("http-proj"), "knowledge"]) {
    const { body } = await call(
      `/api/worktrees/${encodeURIComponent(id)}/cleanup-report`,
    );
    assert.equal((body as { status: string }).status, "unavailable");
  }
  assert.equal(
    (await call("/api/worktrees/%E0%A4%A/cleanup-report")).status,
    400,
  );
});

function assessmentCheckout(id: string, baseBranch = "main") {
  const path = join(tmp, id);
  sh(repoPath, "worktree", "add", "-b", id, path);
  insertWorktree({
    id,
    path,
    branch: id,
    projectId: "http-proj",
    mainRepoRoot: repoPath,
    baseBranch,
    baseCommit: sh(repoPath, "rev-parse", "HEAD").trim(),
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
    mergeStateJson: null,
  });
  const api = `/api/worktrees/${id}`;
  return {
    id,
    path,
    report: `${api}/cleanup-report`,
    assess: `${api}/cleanup-assessment`,
  };
}

function sessionCount(): number {
  return (
    getDb().prepare("SELECT count(*) AS count FROM session_index").get() as {
      count: number;
    }
  ).count;
}

async function getEvidence(path: string) {
  const { status, body } = await call(path);
  assert.equal(status, 200);
  const report = body as WorktreeCleanupReport;
  assert.equal(report.status, "inspected");
  assert.ok(report.evidenceId);
  return {
    report,
    request: {
      evidenceId: report.evidenceId,
      question: "Can I clean up this work?",
    },
  };
}

const unknownChoice = {
  text: '{"completion":"unknown","evidence":[]}',
  usage: {},
};

test("assessment binds one bounded, validated JSON POST to a current report", async () => {
  const f = assessmentCheckout("assess-validation");
  const model = vi.mocked(runOneShot).mockReset();
  assert.equal((await call(f.assess)).status, 405);
  const { request } = await getEvidence(f.report);
  for (const invalid of [
    null,
    [],
    {},
    { ...request, question: "  " },
    { ...request, question: "a".repeat(801) },
    { ...request, question: "a".repeat(4200) },
    { ...request, evidenceId: "not-a-token" },
    { ...request, path: f.path },
    { ...request, sourceSessionIds: [] },
    { ...request, model: "custom" },
    { ...request, facts: {} },
  ]) {
    assert.equal((await postJson(f.assess, invalid)).status, 400);
  }
  assert.equal((await postJson(`${f.assess}?id=forged`, request)).status, 400);
  const other = assessmentCheckout("assess-other");
  await getEvidence(other.report);
  assert.equal((await postJson(other.assess, request)).status, 409);
  for (const id of ["unknown", "knowledge", "main%3Ahttp-proj"]) {
    assert.equal(
      (await postJson(`/api/worktrees/${id}/cleanup-assessment`, request))
        .status,
      409,
    );
  }
  const next = await getEvidence(f.report);
  assert.notEqual(next.request.evidenceId, request.evidenceId);
  assert.equal((await postJson(f.assess, request)).status, 409);
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(next.report.checkedAt + 60_000);
  try {
    assert.equal((await postJson(f.assess, next.request)).status, 409);
  } finally {
    clock.mockRestore();
  }
  assert.equal(model.mock.calls.length, 0);
});

test("assessment shares only bounded evidence and never downgrades an omitted enterprise session", async () => {
  const f = assessmentCheckout("assess-context");
  const model = vi.mocked(runOneShot).mockReset();
  const task = taskStore.create({
    title: "Check the retry",
    description: "PRIVATE Task description",
    createdBy: "user",
  });
  linkTaskToWorktree(String(task.id), f.id);
  const fixtureToken = "ghp_" + "0".repeat(32);
  for (let n = 0; n < 13; n++) {
    const id = `${f.id}-${String(n).padStart(2, "0")}`;
    sessionStore.upsert({
      id,
      title:
        n === 0
          ? `Investigate retry https://alice:fixture@remote.invalid/repo ${fixtureToken}`
          : `Session ${n}`,
      harness: "pi",
      agentType: "developer",
      requiresEnterprise: n === 12,
    });
    if (n === 0) {
      recordWorktreeCreator(id, f.id);
      sessionStore.recordSessionOutcome(id, "completed");
    }
    linkSessionToWorktree(id, f.id);
    sessionStore.setArchived(id, true);
  }
  writeFileSync(join(f.path, "local-note.txt"), "PRIVATE local file contents");
  const { report, request } = await getEvidence(f.report);
  assert.equal(report.details.sessions.count, 13);
  assert.ok(
    !report.details.sessions.sample.some(({ id }) => id.endsWith("-12")),
  );
  const before = sessionCount();
  model.mockRejectedValueOnce(
    new EnterpriseAccountRequiredError("private account message"),
  );
  const unavailable = await postJson(f.assess, request);
  assert.equal(unavailable.status, 503);
  assert.match(JSON.stringify(unavailable.body), /enterprise model/);
  assert.doesNotMatch(JSON.stringify(unavailable.body), /private account/);
  model.mockResolvedValueOnce({
    ...unknownChoice,
    failure: "partial private answer",
  });
  assert.equal((await postJson(f.assess, request)).status, 502);
  model.mockResolvedValueOnce({
    ...unknownChoice,
    text: '{"completion":"unknown","evidence":["[link](https://bad.invalid/)"]}',
  });
  assert.equal((await postJson(f.assess, request)).status, 502);
  model.mockResolvedValueOnce({
    text: '{"completion":"unfinished","evidence":["task-1"]}',
    usage: {},
  });
  const response = await postJson(f.assess, request);
  assert.equal(response.status, 200);
  const result = response.body as CleanupAssessmentResponse;
  assert.equal(result.recommendation, "keep");
  assert.equal(result.evidenceId, request.evidenceId);
  assert.match(result.reasons.join(" "), /checkout-only files or notes/);
  assert.match(result.missingEvidence.join(" "), /session or workflow/);
  assert.match(result.nextStep, /Save checkout-only files and notes/);
  assert.equal(sessionCount(), before);
  assert.equal(
    readFileSync(join(f.path, "local-note.txt"), "utf8"),
    "PRIVATE local file contents",
  );
  const modelRequest = model.mock.calls.at(-1)![0];
  assert.equal(modelRequest.requiresEnterprise, true);
  assert.deepEqual(modelRequest.tools, []);
  assert.equal(modelRequest.modelFallback, "none");
  assert.equal(modelRequest.record, undefined);
  assert.ok(Buffer.byteLength(modelRequest.prompt) <= 16_384);
  assert.doesNotMatch(
    modelRequest.prompt,
    /PRIVATE|remote\.invalid|fixture@|ghp_|local-note\.txt|assess-context-12/,
  );
  const context = JSON.parse(modelRequest.prompt).evidence;
  assert.equal(context.sessions.sample.length, 6);
  assert.equal(context.sessions.sample[0].lastOutcome, "completed");
  assert.equal(context.sessions.omitted, true);
  assert.equal(context.tasks.sample[0].title, "Check the retry");
  assert.equal(context.tasks.sample[0].status, "todo");
  assert.deepEqual(result.completion, {
    state: "unfinished",
    reasons: ['The linked Task "Check the retry" is recorded as to do.'],
  });
  assert.equal(context.files.untracked.count, 1);
  assert.equal(context.reviewNotes.threads.count, 0);
});

test.each([
  ["todo", "unfinished", "keep"],
  ["done", "unknown", "investigate"],
  ["done", "appears-finished", "remove"],
] as const)(
  "answers an edited question with bounded evidence (%s, %s)",
  async (status, completion, recommendation) => {
    const f = assessmentCheckout(`assess-goal-${completion}`);
    const model = vi.mocked(runOneShot).mockReset();
    const task = taskStore.create({
      title: "Add jitter to reconnect retry",
      createdBy: "user",
      status,
    });
    linkTaskToWorktree(String(task.id), f.id);
    const { report } = await getEvidence(f.report);
    assert.ok(report.branchTip);
    // Substitute a verified network observation without network IO. The other
    // HTTP tests exercise the real on-disk checkout witness end to end.
    const issue = beginCleanupAssessmentEvidence(f.id);
    const evidenceId = issue(
      {
        ...report,
        preservation: "remote-history",
        remotes: {
          count: 1,
          sample: [
            {
              name: "origin",
              state: "checked",
              checkedAt: report.checkedAt,
              refs: [
                {
                  ref: "refs/heads/main",
                  relation: "contains",
                  tip: report.branchTip,
                },
              ],
            },
          ],
        },
        details: { ...report.details, inventoryObservedAt: report.checkedAt },
      },
      false,
      async () => true,
    );
    assert.ok(evidenceId);
    const question =
      completion === "unknown"
        ? "Was the retry released to customers?"
        : "Did reconnect jitter get added?";
    const request = { evidenceId, question };
    const incompatible = status === "done" ? "unfinished" : "appears-finished";
    for (const text of [
      JSON.stringify({ completion: incompatible, evidence: ["task-1"] }),
      '{"completion":"appears-finished","evidence":[]}',
      '{"completion":"unknown","evidence":["task-99"]}',
      '{"completion":"unknown","evidence":[],"reason":"<img src=bad>"}',
    ]) {
      model.mockResolvedValueOnce({ text, usage: {} });
      assert.equal((await postJson(f.assess, request)).status, 502);
    }
    model.mockResolvedValueOnce({
      text: JSON.stringify({
        completion,
        evidence: completion === "unknown" ? [] : ["task-1"],
      }),
      usage: {},
    });
    const response = await postJson(f.assess, request);
    assert.equal(response.status, 200);
    const result = response.body as CleanupAssessmentResponse;
    assert.equal(result.recommendation, recommendation);
    assert.equal(result.completion.state, completion);
    assert.equal(result.missingEvidence.length, 0);
    assert.match(
      result.completion.reasons.join(" "),
      completion === "unknown"
        ? /don't identify a goal and outcome/
        : /Add jitter to reconnect retry/,
    );
    const supplied = JSON.parse(model.mock.lastCall![0].prompt);
    assert.equal(supplied.question, question);
    assert.equal(supplied.evidence.tasks.sample[0].title, task.title);
    assert.equal(model.mock.lastCall![0].requiresEnterprise, false);
  },
);

test("rechecks the policy of a prior owner's unsampled receipt during inference", async () => {
  const id = "assess-receipt-race";
  const baseBranch = `${id}-base`;
  sh(repoPath, "branch", baseBranch);
  const f = assessmentCheckout(id, baseBranch);
  const ownerId = `${id}-former-owner`;
  insertWorktree({
    id: ownerId,
    path: join(tmp, ownerId),
    branch: baseBranch,
    baseBranch: "main",
    mainRepoRoot: repoPath,
    projectId: "http-proj",
    baseCommit: sh(repoPath, "rev-parse", "HEAD").trim(),
    createdAt: 1,
    updatedAt: 2,
    status: "active",
    removedAt: null,
    mergeStateJson: null,
  });
  markWorktreeRemovedForTests(ownerId);
  const former = `${id}-former-origin`;
  const newer = `${id}-newer-origin`;
  for (const session of [former, newer])
    sessionStore.upsert({
      id: session,
      title: "Receipt source",
      harness: "pi",
      agentType: "developer",
    });
  for (const [index, sessionId] of [former, newer, newer].entries()) {
    pullRequestCardStore.insert({
      card: {
        renderKind: "pullRequest",
        id: `${ownerId}-${index}`,
        worktreeId: ownerId,
        sessionId,
        status: "merged",
        title: "Receipt",
        headBranch: baseBranch,
        baseBranch: "main",
        createdAt: 3,
        updatedAt: 4,
        warnings: [],
      },
      context: {},
    });
  }
  const { request, report } = await getEvidence(f.report);
  assert.equal(report.details.pullRequests.count, 3);
  assert.equal(report.details.pullRequests.sample.length, 2);
  const model = vi.mocked(runOneShot).mockReset();
  model.mockImplementationOnce(async ({ requiresEnterprise }) => {
    assert.equal(requiresEnterprise, false);
    getDb()
      .prepare("UPDATE session_index SET requires_enterprise = 1 WHERE id = ?")
      .run(former);
    return unknownChoice;
  });
  assert.equal((await postJson(f.assess, request)).status, 409);
  assert.equal((await postJson(f.assess, request)).status, 409);
  const next = await getEvidence(f.report);
  model.mockResolvedValueOnce(unknownChoice);
  assert.equal((await postJson(f.assess, next.request)).status, 200);
  assert.equal(model.mock.lastCall![0].requiresEnterprise, true);
  assert.doesNotMatch(model.mock.lastCall![0].prompt, new RegExp(former));
});

test("routes linked Task context and discards an outcome if the shared title changes mid-run", async () => {
  const f = assessmentCheckout("assess-task-race");
  const model = vi.mocked(runOneShot).mockReset();
  const source = `${f.id}-external`;
  sessionStore.upsert({
    id: source,
    title: "Task origin",
    harness: "pi",
    agentType: "developer",
    requiresEnterprise: true,
  });
  const token = "ghp_" + "8".repeat(32);
  const task = taskStore.create({
    title: `Repair the retry ${"a".repeat(154)} ${token} trailing text`,
    description: "PRIVATE Task details",
    sourceSessionId: source,
  });
  linkTaskToWorktree(String(task.id), f.id);
  const { request, report } = await getEvidence(f.report);
  assert.equal(report.details.sessions.count, 0);
  model.mockImplementationOnce(async ({ requiresEnterprise, prompt }) => {
    assert.equal(requiresEnterprise, true);
    assert.doesNotMatch(prompt, /PRIVATE|ghp_|assess-task-race-external/);
    const shared = JSON.parse(prompt).evidence.tasks.sample[0];
    assert.match(shared.title, /^Repair the retry/);
    assert.equal(shared.title.length, 180);
    assert.equal(shared.titleLimited, true);
    taskStore.update(task.id, { title: "Retry for slow Workers" });
    return unknownChoice;
  });
  assert.equal((await postJson(f.assess, request)).status, 409);
  assert.equal(model.mock.calls.length, 1);
  assert.equal((await postJson(f.assess, request)).status, 409);
});

test.each(["before", "after"] as const)(
  "a verification timeout %s the model frees this checkout's slot before the Worker replies",
  async (phase) => {
    const f = assessmentCheckout(`assess-verification-${phase}`);
    const { request } = await getEvidence(f.report);
    const model = vi.mocked(runOneShot).mockReset();
    const gate = { open: phase === "before" };
    if (phase === "after")
      model.mockImplementationOnce(async () => {
        gate.open = true;
        return unknownChoice;
      });
    const reached = deferred<void>();
    const release = deferred<void>();
    const answered = deferred<void>();
    const deadline = new AbortController();
    const actual = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === 3000 && gate.open ? deadline.signal : actual(ms),
      );
    const script = scriptWorkerAnswersForTests(FILE_METHODS.realpath, [
      {
        gate,
        match: ({ path }) => path === join(repoPath, ".git"),
        times: 1,
        action: {
          answer: async () => {
            reached.resolve();
            await release.promise;
            answered.resolve();
            throw new Error("Synthetic late verifier failure");
          },
        },
      },
    ]);
    let replied = false;
    void answered.promise.then(() => {
      replied = true;
    });
    const pending = postJson(f.assess, request);
    try {
      await raceAbort(reached.promise, actual(1500));
      deadline.abort();
      const result = await raceAbort(pending, actual(1000));
      assert.equal(result.status, 409);
      assert.equal(replied, false);
      assert.equal(model.mock.calls.length, phase === "after" ? 1 : 0);
      timeout.mockRestore();
      assert.equal((await postJson(f.assess, request)).status, 409);
      const refreshed = await getEvidence(f.report);
      model.mockResolvedValueOnce(unknownChoice);
      assert.equal((await postJson(f.assess, refreshed.request)).status, 200);
      assert.equal(replied, false);
    } finally {
      release.resolve();
      timeout.mockRestore();
      script.disarm();
      await pending;
    }
  },
);

test("pending assessments are bounded and discarded on recheck, checkout changes or removal", async () => {
  const model = vi.mocked(runOneShot).mockReset();
  const fixtures = [
    assessmentCheckout("assess-race-a"),
    assessmentCheckout("assess-race-b"),
    assessmentCheckout("assess-race-c"),
  ];
  const a = await getEvidence(fixtures[0]!.report);
  const b = await getEvidence(fixtures[1]!.report);
  const c = await getEvidence(fixtures[2]!.report);
  const startedA = deferred<void>();
  const startedB = deferred<void>();
  const doneA = deferred<typeof unknownChoice>();
  const doneB = deferred<typeof unknownChoice>();
  model.mockImplementationOnce(() => {
    startedA.resolve();
    return doneA.promise;
  });
  const pendingA = postJson(fixtures[0]!.assess, a.request);
  await startedA.promise;
  model.mockImplementationOnce(() => {
    startedB.resolve();
    return doneB.promise;
  });
  const pendingB = postJson(fixtures[1]!.assess, b.request);
  await startedB.promise;
  assert.equal((await postJson(fixtures[0]!.assess, a.request)).status, 429);
  assert.equal((await postJson(fixtures[2]!.assess, c.request)).status, 429);
  await getEvidence(fixtures[0]!.report);
  writeFileSync(
    join(fixtures[1]!.path, "new-after-report.txt"),
    "new local work",
  );
  doneA.resolve(unknownChoice);
  doneB.resolve(unknownChoice);
  assert.equal((await pendingA).status, 409);
  assert.equal((await pendingB).status, 409);
  markWorktreeRemovedForTests(fixtures[2]!.id);
  assert.equal((await postJson(fixtures[2]!.assess, c.request)).status, 409);
  assert.equal(model.mock.calls.length, 2);
});

test("a missing assessment model leaves an incomplete but usable factual report", async () => {
  const f = assessmentCheckout("assess-no-model");
  const model = vi.mocked(runOneShot).mockReset();
  model.mockRejectedValueOnce(new NoHelperModelError("private model details"));
  const { request } = await getEvidence(f.report);
  assert.equal((await postJson(f.assess, request)).status, 503);
  model.mockResolvedValueOnce(unknownChoice);
  const result = await postJson(f.assess, request);
  assert.equal(result.status, 200);
  assert.equal(
    (result.body as CleanupAssessmentResponse).recommendation,
    "investigate",
  );
  assert.match(
    JSON.stringify((result.body as CleanupAssessmentResponse).completion) ?? "",
    /unknown/,
  );
  assert.equal((await call(f.report)).status, 200);
});

test("malformed percent-encoding is a controlled 400, not a crash", async () => {
  const { status } = await call("/api/worktrees/%E0%A4%A/status");
  assert.equal(status, 400);
});

test("unknown worktree id is a 404", async () => {
  const { status } = await call(
    `/api/worktrees/${encodeURIComponent(mainWorktreeId("does-not-exist"))}/status`,
  );
  assert.equal(status, 404);
});

test("file-raw serves working-tree bytes with a content type", async () => {
  const id = mainWorktreeId("http-proj");
  // A binary file (PNG magic + a NUL) must round-trip byte-exact.
  const bytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02,
  ]);
  writeFileSync(join(repoPath, "pixel.png"), bytes);
  const { status, raw, headers } = await callRaw(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=pixel.png`,
  );
  assert.equal(status, 200);
  assert.equal(headers["content-type"], "image/png");
  assert.deepEqual(raw, bytes);

  const md = await callRaw(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=readme.md`,
  );
  assert.equal(md.status, 200);
  assert.match(md.headers["content-type"] ?? "", /text\/markdown/);
  assert.equal(md.raw.toString("utf8"), "hello\n");
});

test("file-raw serves committed bytes at a ref and rejects bad input", async () => {
  const id = mainWorktreeId("http-proj");
  const head = sh(repoPath, "rev-parse", "HEAD").trim();
  const atRef = await callRaw(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=readme.md&ref=${head}`,
  );
  assert.equal(atRef.status, 200);
  assert.equal(atRef.raw.toString("utf8"), "hello\n");

  // Untracked-at-ref → 404; traversal + option-shaped refs → controlled 4xx.
  const missing = await callRaw(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=pixel.png&ref=${head}`,
  );
  assert.equal(missing.status, 404);
  const traversal = await call(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=${encodeURIComponent("../outside.txt")}`,
  );
  assert.equal(traversal.status, 400);
  const badRef = await call(
    `/api/worktrees/${encodeURIComponent(id)}/file-raw?path=readme.md&ref=${encodeURIComponent("--output=/tmp/x")}`,
  );
  assert.equal(badRef.status, 400);
});

test("commit verb stages and commits on the main checkout; empty message rejected", async () => {
  const id = mainWorktreeId("http-proj");
  writeFileSync(join(repoPath, "notes.txt"), "phase four\n");

  const empty = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/commit`,
    { message: "  " },
  );
  assert.equal(empty.status, 400);

  const committed = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/commit`,
    { message: "Add notes" },
  );
  assert.equal(committed.status, 200);
  const result = committed.body as { status: string; commitHash?: string };
  assert.equal(result.status, "committed");
  assert.ok(result.commitHash);
  assert.match(sh(repoPath, "log", "-1", "--format=%s"), /Add notes/);
  assert.equal(sh(repoPath, "status", "--porcelain").trim(), "");

  const nothing = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/commit`,
    { message: "Again" },
  );
  assert.equal(
    (nothing.body as { status: string }).status,
    "nothing-to-commit",
  );

  // GET on a write verb is refused.
  const wrongMethod = await call(
    `/api/worktrees/${encodeURIComponent(id)}/commit`,
  );
  assert.equal(wrongMethod.status, 405);
});

test("clean verb resets tracked edits to HEAD, removes untracked files, and preserves commits + ignored files", async () => {
  const id = mainWorktreeId("http-proj");
  const head = sh(repoPath, "rev-parse", "HEAD").trim();
  writeFileSync(join(repoPath, "readme.md"), "changed\n");
  writeFileSync(join(repoPath, "scratch.txt"), "discard me\n");
  writeFileSync(join(repoPath, ".git", "info", "exclude"), "ignored.tmp\n");
  writeFileSync(join(repoPath, "ignored.tmp"), "keep me\n");

  const cleaned = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/clean`,
    {},
  );
  assert.equal(cleaned.status, 200);
  assert.equal((cleaned.body as { status: string }).status, "cleaned");
  assert.equal(readFileSync(join(repoPath, "readme.md"), "utf8"), "hello\n");
  assert.equal(existsSync(join(repoPath, "scratch.txt")), false);
  assert.equal(
    readFileSync(join(repoPath, "ignored.tmp"), "utf8"),
    "keep me\n",
  );
  assert.equal(
    sh(repoPath, "rev-parse", "HEAD").trim(),
    head,
    "clean must preserve branch commits",
  );

  const nothing = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/clean`,
    {},
  );
  assert.equal((nothing.body as { status: string }).status, "nothing-to-clean");

  // Worktree-page auto-commit uses the shared workflow without requiring a
  // session. A clean tree blocks before invoking the configured message agent.
  const auto = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/auto-commit`,
    {},
  );
  assert.equal(auto.status, 200);
  assert.equal(
    (auto.body as { result: { status: string } }).result.status,
    "blocked",
  );
});

test("push verb pushes to the remote, sets the upstream, and reports state", async () => {
  const id = mainWorktreeId("http-proj");
  const barePath = join(tmp, "bare.git");
  mkdirSync(barePath, { recursive: true });
  sh(barePath, "init", "--bare");
  sh(repoPath, "remote", "add", "origin", barePath);

  const pushed = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/push`,
    {},
  );
  assert.equal(pushed.status, 200);
  const result = pushed.body as {
    status: string;
    remote?: string;
    branch?: string;
    setUpstream: boolean;
  };
  assert.equal(result.status, "pushed");
  assert.equal(result.remote, "origin");
  assert.equal(result.branch, "main");
  assert.equal(result.setUpstream, true);
  assert.equal(
    sh(barePath, "rev-parse", "main").trim(),
    sh(repoPath, "rev-parse", "HEAD").trim(),
  );

  const again = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/push`,
    {},
  );
  assert.equal((again.body as { status: string }).status, "up-to-date");

  // The status surface now reports upstream push state (nothing unpushed).
  const status = await call(`/api/worktrees/${encodeURIComponent(id)}/status`);
  const upstream = (
    status.body as { upstream?: { ahead: number; behind: number } }
  ).upstream;
  assert.deepEqual(upstream, {
    ahead: 0,
    behind: 0,
    name: "origin/main",
  });
});

test("hosting status degrades to provider-less for repos without a matching remote", async () => {
  const id = mainWorktreeId("http-proj");
  const { status, body } = await call(
    `/api/worktrees/${encodeURIComponent(id)}/hosting`,
  );
  assert.equal(status, 200);
  // origin is a local bare path here — no provider resolves, no PR/CI fields.
  assert.deepEqual(body, { worktreeId: id });

  const createPr = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/create-pr`,
    { title: "x" },
  );
  assert.equal(createPr.status, 400);
});

// The merge method decides how history is rewritten, so it is validated at the
// edge rather than defaulted — and the main checkout has no PR of its own.
test("merge-pr validates the method and refuses the main checkout", async () => {
  const id = mainWorktreeId("http-proj");
  const badMethod = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/merge-pr`,
    { method: "octopus" },
  );
  assert.equal(badMethod.status, 400);
  assert.match((badMethod.body as { error: string }).error, /merge method/i);

  const onMain = await postJson(
    `/api/worktrees/${encodeURIComponent(id)}/merge-pr`,
    { method: "squash" },
  );
  assert.equal(onMain.status, 400);
  assert.match(
    (onMain.body as { error: string }).error,
    /main checkout has no pull request/i,
  );
});

test("merge-pr is POST-only", async () => {
  const id = mainWorktreeId("http-proj");
  const { status } = await call(
    `/api/worktrees/${encodeURIComponent(id)}/merge-pr`,
  );
  assert.equal(status, 405);
});

test("retire is POST-only and refuses the main checkout", async () => {
  const id = mainWorktreeId("http-proj");
  const path = `/api/worktrees/${encodeURIComponent(id)}/retire`;
  assert.equal((await call(path)).status, 405);
  const invalid = await postJson(path, { deleteBranch: "false" });
  assert.equal(invalid.status, 400);
  assert.match((invalid.body as { error: string }).error, /boolean values/i);

  const result = await postJson(path, {});
  assert.equal(result.status, 400);
  assert.match((result.body as { error: string }).error, /cannot be removed/i);
});

test("the Knowledge Base reads as a checkout: files, Changes, History and Commit", async () => {
  const { KnowledgeBaseStore } = await import("../knowledgeBaseStore.ts");
  const store = new KnowledgeBaseStore();
  await store.ensureInitialized();
  const base = "/api/worktrees/knowledge";

  const status = await call(`${base}/status`);
  assert.equal(status.status, 200);
  assert.equal((status.body as { ahead: number }).ahead, 0);

  // An edit made outside the app is an uncommitted change, nothing more.
  writeFileSync(join(store.root, "notes.md"), "# Notes\n");
  const changes = await call(`${base}/changes`);
  assert.deepEqual(
    (changes.body as { files: Array<{ path: string; status: string }> }).files
      .filter((file) => file.path === "notes.md")
      .map((file) => file.status),
    ["untracked"],
  );
  const file = await call(`${base}/file?path=notes.md`);
  assert.equal((file.body as { content: string }).content, "# Notes\n");

  const committed = await postJson(`${base}/commit`, {
    message: "Add notes",
    paths: ["notes.md"],
  });
  assert.equal(committed.status, 200);
  const after = await call(`${base}/changes`);
  assert.ok(
    !(after.body as { files: Array<{ path: string }> }).files.some(
      (item) => item.path === "notes.md",
    ),
  );
  const history = await call(`${base}/file-log?path=notes.md`);
  assert.deepEqual(
    (history.body as { entries: Array<{ subject: string }> }).entries.map(
      (entry) => entry.subject,
    ),
    ["Add notes"],
  );
});

test("the Knowledge Base refuses every delivery and rewrite verb", async () => {
  for (const verb of ["push", "create-pr", "merge-pr", "retire", "clean"]) {
    const res = await postJson(`/api/worktrees/knowledge/${verb}`, {});
    assert.equal(res.status, 404, verb);
    assert.match(
      (res.body as { error: string }).error,
      /Not available for the Knowledge Base/,
    );
  }
  assert.equal((await call("/api/worktrees/knowledge/hosting")).status, 404);
});
