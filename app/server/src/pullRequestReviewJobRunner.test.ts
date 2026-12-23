import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import type {
  PullRequestCheckoutOutcome,
  PullRequestInventoryItem,
  PullRequestReviewSettings,
} from "@assistant/shared";
import { pullRequestReviewJobInFlight } from "@assistant/shared/pullRequestReviewJobs";
import type { FirstSendRequest } from "./harnesses/firstSend.ts";
import type { FirstSendHost } from "./firstSendFlow.ts";
import type { LiveSession } from "./harness.ts";
import type { ReviewJobOperations } from "./pullRequestReviewJobRunner.ts";

const dataDir = mkdtempSync(join(tmpdir(), "review-job-runner-test-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { PromptDeliveryReceipt } =
  await import("./session/runtime/promptDelivery.ts");
const {
  pullRequestReviewJobStore,
  REVIEW_JOB_FORMAT_VERSION,
  REVIEW_JOB_RETENTION_MS,
} = await import("./db/pullRequestReviewJobStore.ts");
const { getDb } = await import("./db/index.ts");
const {
  recoverPullRequestReviewJobs,
  resetReviewJobRunnerForTests,
  retryPullRequestReviewJob,
  reviewJobTask,
  setReviewJobOperationsForTests,
  settleReviewJobsForTests,
  startPullRequestReviewJob,
} = await import("./pullRequestReviewJobRunner.ts");

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
let serial = 0;

function identity(number: number) {
  return {
    projectId: "pandeck",
    provider: "github" as const,
    repositoryKey: "acme/widgets",
    number,
  };
}

function settings(
  overrides: Partial<PullRequestReviewSettings> = {},
): PullRequestReviewSettings {
  return {
    defaultsSaved: true,
    provider: "claude-sdk",
    modelId: "claude-opus-5-5",
    thinkingLevel: "high",
    agentType: "developer",
    agent: "",
    promptTemplate: "",
    ...overrides,
  };
}

/** A pinned Claude runtime, for rows a test writes straight to the store. */
const SELECTION = {
  harness: "claude-sdk" as const,
  provider: "claude-sdk",
  modelId: "claude-opus-5-5",
  thinkingLevel: "high" as const,
  agentType: "developer" as const,
  agent: "",
  promptTemplate: "",
};

function inventoryItem(
  number: number,
  overrides: Partial<PullRequestInventoryItem> = {},
): PullRequestInventoryItem {
  return {
    ...identity(number),
    title: `Widget fix ${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: "open",
    taskIds: [],
    ...overrides,
  } as PullRequestInventoryItem;
}

/** What a real first send says as it creates a session, in its order. */
function create(host: FirstSendHost, live: LiveSession): void {
  host.creating();
  host.sessionExists(live);
  host.created(live, undefined as never);
}

function liveSession(sessionId: string): LiveSession {
  return { sessionId } as unknown as LiveSession;
}

function appendedReceipt() {
  return new PromptDeliveryReceipt(async (receipt) => {
    receipt.appended({
      entryId: "entry-1",
      runId: "run-1",
      accepted: true,
      joined: false,
    });
  });
}

function failingReceipt(message: string) {
  return new PromptDeliveryReceipt(async () => {
    throw new Error(message);
  });
}

interface Harness {
  sends: FirstSendRequest[];
  prompts: { sessionId: string; text: string }[];
  sessions: Set<string>;
  deleted: Set<string>;
  messageCounts: Map<string, number>;
  checkouts: number;
  rechecks: number;
}

/**
 * Fakes for every side effect: an open pull request at HEAD, a checkout that
 * lands there, and a first send that creates the session and appends the
 * prompt. A test overrides the step it is about.
 */
function install(
  overrides: Partial<ReviewJobOperations> & {
    item?: PullRequestInventoryItem | null;
    outcome?: PullRequestCheckoutOutcome;
    now?: { state: "open" | "merged" | "closed"; headSha: string };
    send?: (
      msg: FirstSendRequest,
      host: FirstSendHost,
      h: Harness,
    ) => Promise<unknown>;
  } = {},
): Harness {
  const h: Harness = {
    sends: [],
    prompts: [],
    sessions: new Set(),
    deleted: new Set(),
    messageCounts: new Map(),
    checkouts: 0,
    rechecks: 0,
  };
  const { item, outcome, now, send, ...rest } = overrides;
  setReviewJobOperationsForTests({
    settings: () => settings(),
    inventoryItem: (request) =>
      item === null ? undefined : (item ?? inventoryItem(request.number)),
    checkout: async (request) => {
      h.checkouts++;
      return {
        number: request.number,
        headBranch: "fix-widgets",
        outcome: outcome ?? {
          status: "created",
          worktreeId: `wt-${request.number}`,
          branch: "fix-widgets",
          path: "/tmp/never-used",
          head: HEAD,
          base: { status: "unknown" } as never,
          taskIds: [],
        },
      };
    },
    readPullRequest: async () => {
      h.rechecks++;
      return {
        state: now?.state ?? "open",
        headSha: now?.headSha ?? HEAD,
        headBranch: "fix-widgets",
        baseBranch: "main",
      };
    },
    claimingTaskIds: () => [],
    isLiveTask: () => true,
    pinnedRuntimeRefusal: () => undefined,
    firstSend: async (msg, host) => {
      h.sends.push(msg);
      if (send) return send(msg, host, h);
      const live = liveSession(msg.id);
      h.sessions.add(msg.id);
      create(host, live);
      const receipt = appendedReceipt();
      host.prompted(live, receipt);
      await receipt;
      return live;
    },
    acquireSession: async (sessionId) =>
      h.sessions.has(sessionId) ? liveSession(sessionId) : undefined,
    sessionDeleted: (sessionId) => h.deleted.has(sessionId),
    messageCount: (sessionId) => h.messageCounts.get(sessionId),
    prompt: (live, text) => {
      h.prompts.push({ sessionId: live.sessionId, text });
      return appendedReceipt();
    },
    sessionRowsChanged: () => undefined,
    newSessionId: () => `session-${++serial}`,
    ...rest,
  });
  return h;
}

function nextNumber(): number {
  return 1000 + ++serial;
}

async function start(number: number, headSha = HEAD) {
  const response = startPullRequestReviewJob({ ...identity(number), headSha });
  await settleReviewJobsForTests();
  return { response, job: pullRequestReviewJobStore.get(response.job.id)! };
}

beforeEach(() => resetReviewJobRunnerForTests());
afterEach(async () => {
  await settleReviewJobsForTests();
  setReviewJobOperationsForTests(null);
});

test("a job runs queued → preparing → starting → started in the verified checkout", async () => {
  const states: string[] = [];
  const number = nextNumber();
  const h = install({
    checkout: async (request) => {
      states.push(
        pullRequestReviewJobStore.forHead({ ...request, headSha: HEAD })!.state,
      );
      return {
        number,
        headBranch: "fix-widgets",
        outcome: {
          status: "created",
          worktreeId: "wt-verified",
          branch: "fix-widgets",
          path: "/tmp/never-used",
          head: HEAD,
          base: { status: "unknown" } as never,
          taskIds: ["task-checkout"],
        },
      };
    },
  });
  const response = startPullRequestReviewJob({
    ...identity(number),
    headSha: HEAD,
  });
  assert.equal(response.created, true);
  // Answered at once, the job already on its way.
  assert.ok(pullRequestReviewJobInFlight(response.job.state));
  assert.equal(response.job.title, `Widget fix ${number}`);
  await settleReviewJobsForTests();

  assert.deepEqual(states, ["preparing"]);
  const job = pullRequestReviewJobStore.get(response.job.id)!;
  assert.equal(job.state, "started");
  assert.equal(job.worktreeId, "wt-verified");
  assert.equal(job.promptAppended, true);
  assert.equal(h.sends.length, 1);
  const [msg] = h.sends;
  // Claude takes our id, recorded before creation.
  assert.equal(job.sessionId, msg!.id);
  assert.equal(msg!.harness, "claude-sdk");
  assert.equal(msg!.worktreeId, "wt-verified");
  assert.equal(msg!.projectId, "pandeck");
  assert.equal(msg!.agentType, "developer");
  assert.equal(msg!.modelId, "claude-opus-5-5");
  assert.equal(msg!.thinkingLevel, "high");
  assert.equal(msg!.attachTaskId, "task-checkout");
  assert.match(msg!.text, new RegExp(`#${number}`));
  assert.match(msg!.text, /Review-report convention/);
  assert.equal(h.rechecks, 1);
});

test("a second Start review for the same head returns the existing job", async () => {
  const number = nextNumber();
  const h = install();
  const first = startPullRequestReviewJob({
    ...identity(number),
    headSha: HEAD,
  });
  const second = startPullRequestReviewJob({
    ...identity(number),
    headSha: HEAD,
  });
  assert.equal(second.created, false);
  assert.equal(second.job.id, first.job.id);
  await settleReviewJobsForTests();
  const third = startPullRequestReviewJob({
    ...identity(number),
    headSha: HEAD,
  });
  assert.equal(third.created, false);
  assert.equal(third.job.state, "started");
  assert.equal(h.sends.length, 1);
  assert.equal(h.checkouts, 1);
  // Another head is another job.
  const other = startPullRequestReviewJob({
    ...identity(number),
    headSha: MOVED,
  });
  assert.equal(other.created, true);
  assert.notEqual(other.job.id, first.job.id);
});

test("Start review on a head whose job failed with Retry runs that Retry", async () => {
  const number = nextNumber();
  install({
    outcome: { status: "refused", reason: "The checkout is busy." } as never,
  });
  const first = await start(number);
  assert.equal(first.job.state, "refused");
  assert.equal(first.job.retryable, true);
  const h = install();
  const again = startPullRequestReviewJob({
    ...identity(number),
    headSha: HEAD,
  });
  assert.equal(again.created, false);
  assert.equal(again.job.id, first.job.id, "the same job, not a second");
  assert.ok(
    pullRequestReviewJobInFlight(again.job.state),
    "the press re-ran it",
  );
  await settleReviewJobsForTests();
  assert.equal(pullRequestReviewJobStore.get(first.job.id)!.state, "started");
  assert.equal(h.checkouts, 1);
});

test("Start review refuses without saved defaults, outside the inventory and on a closed pull request", () => {
  install({ settings: () => settings({ defaultsSaved: false }) });
  assert.throws(
    () =>
      startPullRequestReviewJob({ ...identity(nextNumber()), headSha: HEAD }),
    (err: Error & { status?: number }) =>
      /no saved defaults/.test(err.message) && err.status === 409,
  );
  install({ item: null });
  assert.throws(
    () =>
      startPullRequestReviewJob({ ...identity(nextNumber()), headSha: HEAD }),
    (err: Error & { status?: number }) => err.status === 404,
  );
  const number = nextNumber();
  install({ item: inventoryItem(number, { state: "merged" }) });
  assert.throws(
    () => startPullRequestReviewJob({ ...identity(number), headSha: HEAD }),
    (err: Error & { status?: number }) =>
      /merged/.test(err.message) && err.status === 409,
  );
});

test("a refused checkout ends the job refused with its reason, and Retry runs it again", async () => {
  const number = nextNumber();
  install({
    outcome: {
      status: "refused",
      kind: "dirty",
      reason: "The checkout has uncommitted changes.",
    } as PullRequestCheckoutOutcome,
  });
  const { job } = await start(number);
  assert.equal(job.state, "refused");
  assert.equal(job.reason, "The checkout has uncommitted changes.");
  assert.equal(job.retryable, true);

  const h = install();
  const retried = retryPullRequestReviewJob(job.id);
  assert.ok(pullRequestReviewJobInFlight(retried.job.state));
  assert.equal(retried.job.reason, undefined);
  await settleReviewJobsForTests();
  assert.equal(pullRequestReviewJobStore.get(job.id)!.state, "started");
  assert.equal(h.sends.length, 1);
});

test("a checkout that lands on another head refuses without retry", async () => {
  const number = nextNumber();
  const h = install({
    outcome: {
      status: "updated",
      worktreeId: "wt-1",
      branch: "fix-widgets",
      previousHead: HEAD,
      head: MOVED,
      base: { status: "unknown" } as never,
      taskIds: [],
    },
  });
  const { job } = await start(number);
  assert.equal(job.state, "refused");
  assert.equal(job.retryable, false);
  assert.match(job.reason!, /head is now bbbbbbb/);
  assert.equal(h.sends.length, 0);
  assert.throws(
    () => retryPullRequestReviewJob(job.id),
    (err: Error & { status?: number }) => err.status === 409,
  );
});

test("the pull request closing before the session starts refuses the job and starts nothing", async () => {
  const h = install({ now: { state: "closed", headSha: HEAD } });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "refused");
  assert.equal(job.retryable, false);
  assert.match(job.reason!, /was closed before its review started/);
  assert.equal(h.sends.length, 0);
});

test("the head moving before the session starts refuses the job and starts nothing", async () => {
  const h = install({ now: { state: "open", headSha: MOVED } });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "refused");
  assert.equal(job.retryable, false);
  assert.match(job.reason!, /head moved to bbbbbbb/);
  assert.equal(h.sends.length, 0);
  assert.equal(job.sessionId, undefined);
});

test("Retry after the session was created prompts that session and never creates a second", async () => {
  const number = nextNumber();
  const first = install({
    send: async (msg, host, h) => {
      const live = liveSession(msg.id);
      h.sessions.add(msg.id);
      create(host, live);
      const receipt = failingReceipt("provider unavailable");
      host.prompted(live, receipt);
      await receipt.catch((err: unknown) => host.promptFailed(live, err));
      return live;
    },
  });
  const { job } = await start(number);
  assert.equal(job.state, "failed");
  assert.equal(job.retryable, true);
  assert.match(job.reason!, /provider unavailable/);
  const sessionId = job.sessionId!;
  assert.ok(sessionId);

  const second = install({
    acquireSession: async (id) =>
      first.sessions.has(id) ? liveSession(id) : undefined,
  });
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  const done = pullRequestReviewJobStore.get(job.id)!;
  assert.equal(done.state, "started");
  assert.equal(done.sessionId, sessionId);
  assert.equal(second.sends.length, 0, "no second first send");
  assert.equal(second.checkouts, 0, "the session keeps its own checkout");
  assert.deepEqual(
    second.prompts.map((p) => p.sessionId),
    [sessionId],
  );
  assert.match(second.prompts[0]!.text, new RegExp(`#${number}`));
});

test("Retry finds a prompt that already landed and marks the job started without asking twice", async () => {
  install({
    send: async (msg, host, h) => {
      const live = liveSession(msg.id);
      h.sessions.add(msg.id);
      create(host, live);
      throw new Error("connection dropped");
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  const second = install({
    acquireSession: async (id) => liveSession(id),
    messageCount: () => 2,
  });
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  assert.equal(pullRequestReviewJobStore.get(job.id)!.state, "started");
  assert.equal(second.prompts.length, 0);
  assert.equal(second.sends.length, 0);
});

test("a Claude id reserved before a refused creation stays off the wire, and Retry creates under it", async () => {
  install({
    send: async (_msg, host) => {
      host.refuse({ message: "The account is out of quota." } as never);
      return undefined;
    },
  });
  const { response, job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  assert.equal(job.reason, "The account is out of quota.");
  assert.equal(job.retryable, true);
  const reserved = job.reservedSessionId!;
  assert.ok(reserved, "Claude's id is reserved before creation");
  assert.equal(job.sessionId, undefined, "no session exists under it");
  assert.equal(response.job.sessionId, undefined);
  assert.equal(pullRequestReviewJobStore.summary(job.id)!.sessionId, undefined);

  const h = install();
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  const done = pullRequestReviewJobStore.get(job.id)!;
  assert.equal(done.state, "started");
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0]!.id, reserved, "the same id: never a second session");
  assert.equal(done.sessionId, reserved);
  assert.equal(done.reservedSessionId, undefined);
});

test("Retry runs the runtime pinned at the press, not the defaults saved since", async () => {
  install({
    send: async (_msg, host) => {
      host.refuse({ message: "The account is out of quota." } as never);
      return undefined;
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(job.selection.harness, "claude-sdk");
  const reserved = job.reservedSessionId!;
  const h = install({
    settings: () =>
      settings({
        provider: "openai-codex",
        modelId: "gpt-5",
        thinkingLevel: "low",
        promptTemplate: "Review {number} now",
      }),
  });
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  assert.equal(h.sends.length, 1);
  const [sent] = h.sends;
  assert.equal(sent!.harness, "claude-sdk");
  assert.equal(sent!.modelProvider, "claude-sdk");
  assert.equal(sent!.modelId, "claude-opus-5-5");
  assert.equal(sent!.thinkingLevel, "high");
  assert.equal(sent!.id, reserved, "under the reservation it pinned");
  assert.doesNotMatch(sent!.text, /Review \d+ now/);
  assert.equal(pullRequestReviewJobStore.get(job.id)!.state, "started");
});

test("a pinned runtime that cannot run fails before the checkout without Retry", async () => {
  const h = install({
    pinnedRuntimeRefusal: () => "The claude-sdk engine is switched off.",
  });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  assert.equal(job.retryable, false);
  assert.match(job.reason!, /switched off.*Press Start review/);
  assert.equal(h.checkouts, 0);
  assert.equal(h.sends.length, 0);
});

test("Retry finds a session a reserved Claude id holds and resumes it", async () => {
  install({
    send: async (msg, host, h) => {
      // Created, but the engine never reported back (a crash in between).
      h.sessions.add(msg.id);
      host.creating();
      throw new Error("lost the creation's answer");
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  assert.equal(job.retryable, true, "the reserved id makes Retry safe");
  assert.equal(pullRequestReviewJobStore.summary(job.id)!.sessionId, undefined);
  const reserved = job.reservedSessionId!;
  const second = install({
    acquireSession: async (id) =>
      id === reserved ? liveSession(id) : undefined,
  });
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  const done = pullRequestReviewJobStore.get(job.id)!;
  assert.equal(done.state, "started");
  assert.equal(done.sessionId, reserved);
  assert.equal(second.sends.length, 0, "no second first send");
  assert.deepEqual(
    second.prompts.map((p) => p.sessionId),
    [reserved],
  );
});

test("a pi session created and then refused is on the job, and Retry resumes it", async () => {
  const pi = () => settings({ provider: "openai-codex", modelId: "gpt-5" });
  const first = install({
    settings: pi,
    send: async (_msg, host, h) => {
      // The window step refused after creation: no `created`, no prompt.
      h.sessions.add("pi-refused");
      host.creating();
      host.sessionExists(liveSession("pi-refused"));
      host.refuse({
        message:
          "Session pi-refused was created, but its compaction window could not be saved.",
        onSession: true,
      });
      return undefined;
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  assert.equal(job.sessionId, "pi-refused");
  assert.equal(job.retryable, true);
  const second = install({
    settings: pi,
    acquireSession: async (id) =>
      first.sessions.has(id) ? liveSession(id) : undefined,
  });
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  assert.equal(pullRequestReviewJobStore.get(job.id)!.state, "started");
  assert.equal(second.sends.length, 0, "no second session");
  assert.deepEqual(
    second.prompts.map((p) => p.sessionId),
    ["pi-refused"],
  );
});

test("a pi creation that began and never named its session fails without Retry", async () => {
  install({
    settings: () => settings({ provider: "openai-codex", modelId: "gpt-5" }),
    send: async (_msg, host) => {
      host.creating();
      throw new Error("pi crashed mid-creation");
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(job.state, "failed");
  assert.equal(job.retryable, false);
  assert.match(job.reason!, /crashed mid-creation.*never learned of/);
  assert.throws(() => retryPullRequestReviewJob(job.id), /never learned of/);
  // Pressing Start review again answers with it; it does not retry it.
  const again = startPullRequestReviewJob({
    ...identity(job.number),
    headSha: HEAD,
  });
  assert.equal(again.created, false);
  assert.equal(again.job.state, "failed");
  assert.equal(again.job.retryable, false);
});

test("Retry of a job whose session was deleted fails without retry", async () => {
  install({
    send: async (msg, host, h) => {
      h.sessions.add(msg.id);
      create(host, liveSession(msg.id));
      throw new Error("boom");
    },
  });
  const { job } = await start(nextNumber());
  const h = install();
  h.deleted.add(job.sessionId!);
  retryPullRequestReviewJob(job.id);
  await settleReviewJobsForTests();
  const done = pullRequestReviewJobStore.get(job.id)!;
  assert.equal(done.state, "failed");
  assert.equal(done.retryable, false);
  assert.match(done.reason!, /was deleted/);
  assert.equal(h.sends.length, 0);
});

test("a pi session's id is recorded the moment it is created", async () => {
  let recordedAtPrompt: string | undefined;
  const h = install({
    settings: () => settings({ provider: "openai-codex", modelId: "gpt-5" }),
    send: async (_msg, host, harness) => {
      const live = liveSession("pi-minted");
      harness.sessions.add("pi-minted");
      create(host, live);
      recordedAtPrompt = pullRequestReviewJobStore
        .all()
        .find(
          (job) => job.state === "starting" && job.harness === "pi",
        )?.sessionId;
      const receipt = appendedReceipt();
      host.prompted(live, receipt);
      await receipt;
      return live;
    },
  });
  const { job } = await start(nextNumber());
  assert.equal(h.sends[0]!.harness, "pi");
  assert.equal(recordedAtPrompt, "pi-minted");
  assert.equal(job.state, "started");
  assert.equal(job.sessionId, "pi-minted");
});

test("restart recovery resumes jobs that created nothing and never leaves one in flight", async () => {
  install();
  const make = (state: "queued" | "preparing" | "starting", patch = {}) => {
    const number = nextNumber();
    const { job } = pullRequestReviewJobStore.findOrCreate({
      ...identity(number),
      headSha: HEAD,
      title: `Recovered ${number}`,
      url: `https://github.com/acme/widgets/pull/${number}`,
      selection: SELECTION,
      now: Date.now(),
    });
    if (state !== "queued")
      pullRequestReviewJobStore.transition(job.id, ["queued"], {
        state,
        ...patch,
      });
    return job.id;
  };
  const queued = make("queued");
  const preparing = make("preparing");
  const appended = make("starting", {
    sessionId: "s-appended",
    promptAppended: true,
  });
  const withSession = make("starting", {
    sessionId: "s-known",
    sessionAttemptedAt: Date.now(),
    harness: "claude-sdk",
  });
  const piUnknown = make("starting", {
    sessionAttemptedAt: Date.now(),
    harness: "pi",
  });
  const claudeReserved = make("starting", {
    reserveSessionId: "s-reserved",
    sessionAttemptedAt: Date.now(),
    harness: "claude-sdk",
  });

  const result = recoverPullRequestReviewJobs();
  assert.equal(result.resumed, 2);
  assert.equal(result.failed, 3);
  await settleReviewJobsForTests();

  assert.equal(pullRequestReviewJobStore.get(queued)!.state, "started");
  assert.equal(pullRequestReviewJobStore.get(preparing)!.state, "started");
  assert.equal(pullRequestReviewJobStore.get(appended)!.state, "started");
  const known = pullRequestReviewJobStore.get(withSession)!;
  assert.equal(known.state, "failed");
  assert.equal(known.retryable, true);
  assert.equal(known.sessionId, "s-known");
  const reserved = pullRequestReviewJobStore.get(claudeReserved)!;
  assert.equal(reserved.state, "failed");
  assert.equal(reserved.retryable, true, "Retry creates under the same id");
  assert.equal(
    pullRequestReviewJobStore.summary(claudeReserved)!.sessionId,
    undefined,
  );
  const unknown = pullRequestReviewJobStore.get(piUnknown)!;
  assert.equal(unknown.state, "failed");
  assert.equal(unknown.retryable, false);
  assert.match(unknown.reason!, /never learned of/);
  for (const job of pullRequestReviewJobStore.all())
    assert.ok(
      !["queued", "preparing", "starting"].includes(job.state),
      `${job.id} is still ${job.state}`,
    );
});

test("closed admissions leave a queued job for the restart", async () => {
  const { closeReviewJobAdmissions } =
    await import("./pullRequestReviewJobRunner.ts");
  const h = install();
  closeReviewJobAdmissions();
  const response = startPullRequestReviewJob({
    ...identity(nextNumber()),
    headSha: HEAD,
  });
  await settleReviewJobsForTests();
  assert.equal(pullRequestReviewJobStore.get(response.job.id)!.state, "queued");
  assert.equal(h.checkouts, 0);
});

test("the Task derivation takes the strongest tier with exactly one live Task", () => {
  const live = (id: string) => !id.startsWith("gone");
  assert.equal(reviewJobTask([["t1"], ["t2"], ["t3"]], live), "t1");
  assert.equal(reviewJobTask([[], ["t2"], ["t3"]], live), "t2");
  assert.equal(reviewJobTask([["gone-1"], [], ["t3"]], live), "t3");
  // Several live candidates are ambiguity: none, and no weaker tier guesses.
  assert.equal(reviewJobTask([["t1", "t2"], ["t3"]], live), undefined);
  assert.equal(reviewJobTask([["t1", "t1"]], live), "t1");
  assert.equal(reviewJobTask([[], []], live), undefined);
});

test("a row of another format version is not read as this one", () => {
  const number = nextNumber();
  getDb()
    .prepare(
      `INSERT INTO pull_request_review_jobs (
        id, project_id, provider, repository_key, number, head_sha, state,
        format_version, selection_json, created_at_ms, updated_at_ms,
        detail_json
      ) VALUES (?, 'pandeck', 'github', 'acme/widgets', ?, ?, 'queued', ?, '{}', 1, 1, '{}')`,
    )
    .run("future-row", number, HEAD, REVIEW_JOB_FORMAT_VERSION + 1);
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.equal(pullRequestReviewJobStore.get("future-row"), undefined);
    assert.ok(
      !pullRequestReviewJobStore.all().some((job) => job.id === "future-row"),
    );
    assert.equal(
      pullRequestReviewJobStore.transition("future-row", ["queued"], {
        state: "failed",
      }),
      undefined,
    );
  } finally {
    console.warn = warn;
  }
});

test("a recorded session id is never replaced by another", () => {
  const number = nextNumber();
  const { job } = pullRequestReviewJobStore.findOrCreate({
    ...identity(number),
    headSha: HEAD,
    title: "t",
    url: "u",
    selection: SELECTION,
    now: 1,
  });
  pullRequestReviewJobStore.transition(job.id, ["queued"], {
    sessionId: "first",
  });
  assert.throws(
    () =>
      pullRequestReviewJobStore.transition(job.id, ["queued"], {
        sessionId: "second",
      }),
    /already names session first/,
  );
  // A transition from a state the job is not in writes nothing.
  assert.equal(
    pullRequestReviewJobStore.transition(job.id, ["starting"], {
      state: "started",
    }),
    undefined,
  );
  const forgotten = pullRequestReviewJobStore.transition(job.id, ["queued"], {
    sessionId: null,
  })!;
  assert.equal(forgotten.sessionId, undefined);
  assert.equal(forgotten.sessionAttemptedAt, undefined);
});

test("boot pruning drops settled jobs past retention and keeps in-flight ones", () => {
  const old = (state: "queued" | "failed") => {
    const number = nextNumber();
    const { job } = pullRequestReviewJobStore.findOrCreate({
      ...identity(number),
      headSha: HEAD,
      title: "t",
      url: "u",
      selection: SELECTION,
      now: 1,
    });
    if (state === "failed")
      pullRequestReviewJobStore.transition(job.id, ["queued"], { state }, 1);
    return job.id;
  };
  const settled = old("failed");
  const inFlight = old("queued");
  pullRequestReviewJobStore.pruneAtBoot(1 + REVIEW_JOB_RETENTION_MS + 1);
  assert.equal(pullRequestReviewJobStore.get(settled), undefined);
  assert.ok(pullRequestReviewJobStore.get(inFlight));
  // Leave no queued row behind for the recovery test's count.
  pullRequestReviewJobStore.transition(inFlight, ["queued"], {
    state: "failed",
  });
});
