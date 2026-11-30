/**
 * One phase of `schedules/scheduledSessionRestart.test.ts`, run as its own
 * Node process (`node --import tsx <this file>`) on a disposable `DATA_DIR`
 * the parent shares between phases: only SQLite and the files under
 * `DATA_DIR` carry facts from one phase to the next. Free of Vitest.
 *
 * Environment (the parent passes nothing else): `DATA_DIR`, `HOME`, `TMPDIR`,
 * `ASSISTANT_CWD`, `PATH`, `PHASE`, `HARNESS` (`pi` | `claude`), `CRASH_AT`
 * and `ENDPOINT` (the loopback compat endpoint's base URL, for the record).
 *
 * Phases:
 * - `seed` / `seed-daily`: a Project, a `todo` Task and a `once` (or daily)
 *   new-session Schedule, one claimed occurrence, then the public
 *   `startScheduledSession`. `CRASH_AT` picks where this process SIGKILLs
 *   itself (`after-claim`, `after-mark`, `after-create`, `mid-init`,
 *   `after-append`) or
 *   what it sets up for the parent's kill (`before-first-reply`,
 *   `during-hold`).
 * - `boot` / `verify`: boot recovery as `index.ts` wires it, then idle.
 * - `user-edit`: the user sets the compaction window to `W2`.
 * - `next`: the daily Schedule's next due time is claimed and started.
 *
 * Wiring mirrors `index.ts` (the real delivery scheduler, the production
 * lanes, the real admission reader and `runtimePrompt`); the harness host is
 * a stub with the real state builder. Provider doors: pi reaches only the
 * loopback endpoint its account names; Claude runs on the canned
 * `claudeTurnSeam`, every query appended to `<DATA_DIR>/claude-queries.jsonl`
 * so the count survives the processes. No CLI process is spawned.
 *
 * Initialization's owning writes are counted per process (`inits`), so a
 * phase that must not initialize can prove it did not: wrapped store methods,
 * plus TEMP triggers on this process's own SQLite connection for the link
 * edges, which module functions write. Nothing of either is persisted.
 *
 * Each phase prints one `RESULT <json>` line on stdout (written
 * synchronously, before a self-kill), and `MARK <name>` lines the parent
 * may wait for.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  SCHEDULE_INTERRUPTED_START_REASON,
  type ScheduleNewSessionTarget,
  type ScheduleOccurrenceState,
} from "@assistant/shared/schedules";
import {
  agentLibraryStore,
  formatAgentManifest,
} from "../agents/agentLibrary.ts";
import * as hold from "../automaticTurnHold.ts";
import { offerBackgroundCompletion } from "../backgroundCompletionNotices.ts";
import { BackgroundCompletionDelivery } from "../backgroundWork/completionDelivery.ts";
import { claudeSdkStore } from "../claudeSdk/claudeSdkStore.ts";
import { getDb } from "../db/index.ts";
import { incoming, outgoing } from "../db/links.ts";
import { projectStore } from "../db/projectStore.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { taskStore } from "../db/taskStore.ts";
import { createDeliveryScheduler } from "../deliveryScheduler.ts";
import { setDeliveryWake } from "../deliveryWake.ts";
import { harnessRegistry } from "../harnesses/registry.ts";
import { piStore } from "../piSdk/piStore.ts";
import { piSessionFile } from "../piSessionFile.ts";
import * as queue from "../promptQueue.ts";
import type { PromptQueueDriver } from "../promptQueue.ts";
import { upsertProject } from "../projectRegistry.ts";
import { findAdmittedUserEntry } from "../session/log/admittedUserEntry.ts";
import { setSessionIdleHook } from "../session/runtime/liveSession.ts";
import { promptRuntimeSession } from "../session/runtimePrompt.ts";
import { setSessionCompactionWindow } from "../sessionCompactionWindow.ts";
import { sessionDeliveryLanes } from "../sessionDeliveryLanes.ts";
import { buildSessionState } from "../sessionState.ts";
import { canonicalSessionLogPath } from "../sessionStorage.ts";
import {
  recoverScheduledPromptsOnBoot,
  scheduledPromptKey,
} from "../schedules/scheduledPrompts.ts";
import {
  setScheduledSessionStepHookForTests,
  startScheduledSession,
} from "../schedules/scheduledSessions.ts";
import { createTask, readTask } from "../tasks.ts";
import { enableClaudeSdkForTests } from "./claudeSdkEnabled.ts";
import { claudeTurnSeam } from "./claudeTurnSeam.ts";
import { seedLegacyDefaultAccounts } from "./legacyDefaultAccounts.ts";
import { keyed, userEntries } from "./scheduledOccurrenceReads.ts";

/**
 * The compaction window the definition of SR3/SR8 carries (`W`) and the
 * user's later edit (`W2`): both in the harness's range (Claude's starts at
 * 100k, `shared/compactionWindow.ts`), and different.
 */
const WINDOWS = {
  pi: { definition: 60_000, user: 70_000 },
  claude: { definition: 120_000, user: 150_000 },
} as const;
const MINUTE = 60_000;
/** The first due time, far from the real clock, as the lane fixtures use. */
const DEC1 = Date.parse("2027-12-01T09:00:00Z");
const DAY = 24 * 60 * MINUTE;
const GRACE = { graceMs: 60 * MINUTE };
const IDLE_LIMIT_MS = 30_000;

/** What one occurrence and its session look like in SQLite and on disk. */
interface RestartObservation {
  occId: string;
  dueAtMs: number;
  state: ScheduleOccurrenceState;
  error?: string;
  /** The row's own `session_id`. */
  sessionId?: string;
  attempted: boolean;
  previousSessionId?: string;
  /** Sessions with a `session_index` row and this occurrence's link. */
  rows: string[];
  /** The session the link names, row or not; the fields below are its. */
  linked?: string;
  keyed: number;
  /** The real canonical reader's verdict on the admission key. */
  reader?: "present" | "absent" | "unknown";
  users: Array<string | null>;
  canonicalLogPath?: string;
  nativePiTranscript: boolean;
  piLive: boolean;
  claudeLive: boolean;
  compactionWindow?: number;
  /** Task → session `context` edges, by origin. */
  taskEdgeOrigins: string[];
  /** Session → Task `context` edges whose source is `initial-context`. */
  initialContext: number;
  project?: string;
}

/** One phase's report: the parent reads it from the `RESULT` line. */
export interface RestartPhaseResult {
  phase: string;
  /** Where this process killed itself, when it did. */
  crashed?: string;
  scheduleId?: string;
  taskId?: string;
  schedule?: {
    doneAtMs?: number;
    lastOccurrenceState?: ScheduleOccurrenceState;
  };
  task?: { status: string; statusEvents: string[] };
  occurrences: RestartObservation[];
  /** Harness opens this process attempted, by door: the session ids. */
  opens: { registry: string[]; pi: string[]; claude: string[] };
  /** The sessions this process offered delivery to. */
  offered: string[];
  /** Lines of the Claude query log, across every phase so far. */
  queries: number;
  /** The user prompt KH sent, as its receipt settled (if it did). */
  userPrompt?: string;
  interrupted: string;
  /** Every `session_index` id, deleted or not: no unlinked second session. */
  sessionIds: string[];
  /** Initialization's owning writes THIS process made, by kind. */
  inits: InitWrites;
}

/**
 * The owning writes a new session's initialization makes
 * (`schedules/scheduledSessions.ts` `initialize`), each counted on every call,
 * whatever it writes: the Project (`projectStore.setSessionProject` and the
 * session's `in_project` edge it sets), the Task (the Task → session and
 * session → Task `context` edges, the Task store's link, status and status
 * event writers) and the limits (`sessionStore.setCompactionWindow`). The
 * title is committed with the row at creation, not here.
 */
interface InitWrites {
  project: number;
  inProjectEdge: number;
  taskSessionEdge: number;
  sessionTaskEdge: number;
  taskLink: number;
  taskUpdate: number;
  taskStatus: number;
  taskStatusEvent: number;
  compactionWindow: number;
}

const env = process.env;
const PHASE = env.PHASE ?? "";
const HARNESS = env.HARNESS === "claude" ? "claude" : "pi";
const CRASH_AT = env.CRASH_AT ?? "";
const QUERY_LOG = join(env.DATA_DIR ?? "", "claude-queries.jsonl");

const opens: RestartPhaseResult["opens"] = { registry: [], pi: [], claude: [] };
const offered: string[] = [];
const wakes: Array<Promise<unknown>> = [];
let userPrompt: string | undefined;
const initCalls = {
  project: 0,
  taskLink: 0,
  taskUpdate: 0,
  taskStatus: 0,
  taskStatusEvent: 0,
  compactionWindow: 0,
};

function queryCount(): number {
  if (!existsSync(QUERY_LOG)) return 0;
  return readFileSync(QUERY_LOG, "utf8").split("\n").filter(Boolean).length;
}

function linkedTo(occurrenceId: string): string[] {
  const occurrence = scheduleStore.getOccurrence(occurrenceId);
  if (!occurrence) return [];
  return incoming(
    { type: "schedule", id: occurrence.scheduleId },
    "scheduled_by",
  )
    .filter(
      (link) =>
        link.fromType === "session" &&
        (link.metadata as { occurrenceId?: unknown } | undefined)
          ?.occurrenceId === occurrenceId,
    )
    .map((link) => link.fromId);
}

function observe(occurrence: ScheduleOccurrenceRecord): RestartObservation {
  const linkedIds = linkedTo(occurrence.id);
  const linked = linkedIds[0];
  const target = occurrence.target as ScheduleNewSessionTarget;
  const out: RestartObservation = {
    occId: occurrence.id,
    dueAtMs: occurrence.dueAtMs,
    state: occurrence.state,
    ...(occurrence.error !== undefined ? { error: occurrence.error } : {}),
    ...(occurrence.sessionId !== undefined
      ? { sessionId: occurrence.sessionId }
      : {}),
    attempted: occurrence.attemptedAtMs !== undefined,
    ...(occurrence.previousSessionId !== undefined
      ? { previousSessionId: occurrence.previousSessionId }
      : {}),
    rows: linkedIds.filter((id) => sessionStore.get(id) !== undefined),
    keyed: 0,
    users: [],
    nativePiTranscript: false,
    piLive: false,
    claudeLive: false,
    taskEdgeOrigins: [],
    initialContext: 0,
  };
  if (linked === undefined) return out;
  const meta = sessionStore.get(linked);
  const project = projectStore.sessionProjectOf(linked);
  return {
    ...out,
    linked,
    keyed: keyed(linked, occurrence.id).length,
    reader: findAdmittedUserEntry(linked, scheduledPromptKey(occurrence.id)),
    users: userEntries(linked).map((e) => e.clientRequestId ?? null),
    canonicalLogPath: canonicalSessionLogPath(linked),
    nativePiTranscript: existsSync(piSessionFile(linked)),
    piLive: piStore.getLiveById(linked) !== undefined,
    claudeLive: claudeSdkStore.get(linked) !== undefined,
    ...(meta?.compactionWindow !== undefined
      ? { compactionWindow: meta.compactionWindow }
      : {}),
    taskEdgeOrigins:
      target.taskId === undefined
        ? []
        : outgoing({ type: "task", id: target.taskId }, "context")
            .filter((e) => e.toId === linked)
            .map((e) =>
              String((e.metadata as { origin?: unknown } | undefined)?.origin),
            ),
    initialContext: outgoing({ type: "session", id: linked }, "context").filter(
      (e) =>
        e.toType === "task" &&
        e.toId === target.taskId &&
        (e.metadata as { source?: unknown } | undefined)?.source ===
          "initial-context",
    ).length,
    ...(project !== undefined ? { project } : {}),
  };
}

function snapshot(extra: Partial<RestartPhaseResult> = {}): RestartPhaseResult {
  const ids = getDb()
    .prepare("SELECT id FROM schedule_occurrences ORDER BY due_at_ms, id")
    .all() as Array<{ id: string }>;
  const occurrences = ids
    .map(({ id }) => scheduleStore.getOccurrence(id))
    .filter((o): o is ScheduleOccurrenceRecord => o !== undefined);
  const first = occurrences[0];
  const scheduleId = first?.scheduleId;
  const summary =
    scheduleId === undefined ? undefined : scheduleStore.get(scheduleId);
  const taskId =
    first === undefined
      ? undefined
      : (first.target as ScheduleNewSessionTarget).taskId;
  const task = taskId === undefined ? null : readTask(taskId);
  const statusEvents =
    taskId === undefined
      ? []
      : taskStore
          .statusEventsForTask(Number(taskId))
          .map((e) => `${e.fromStatus}->${e.toStatus}`);
  return {
    phase: PHASE,
    ...(scheduleId !== undefined ? { scheduleId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(summary
      ? {
          schedule: {
            ...(summary.doneAtMs !== undefined
              ? { doneAtMs: summary.doneAtMs }
              : {}),
            ...(summary.lastOccurrence
              ? { lastOccurrenceState: summary.lastOccurrence.state }
              : {}),
          },
        }
      : {}),
    ...(task ? { task: { status: task.status, statusEvents } } : {}),
    occurrences: occurrences.map(observe),
    opens,
    offered: [...offered],
    queries: queryCount(),
    ...(userPrompt !== undefined ? { userPrompt } : {}),
    interrupted: SCHEDULE_INTERRUPTED_START_REASON,
    sessionIds: (
      getDb()
        .prepare("SELECT id FROM session_index ORDER BY id")
        .all() as Array<{
        id: string;
      }>
    ).map((r) => r.id),
    inits: initWrites(),
    ...extra,
  };
}

function report(result: RestartPhaseResult): void {
  writeSync(1, `RESULT ${JSON.stringify(result)}\n`);
}

function mark(name: string): void {
  writeSync(1, `MARK ${name}\n`);
}

/** Report what is durable right now, then die as a crash would. */
function crash(at: string): never {
  report(snapshot({ crashed: at }));
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable: SIGKILL did not end the process");
}

/** Both harness drivers qualify, as `index.ts` checks. */
function asDriver(live: unknown): PromptQueueDriver | undefined {
  return typeof live === "object" &&
    live !== null &&
    "createRuntimeAdapter" in live &&
    "canSteer" in live
    ? (live as PromptQueueDriver)
    : undefined;
}

/** Count every harness open this process attempts. */
function countOpens(): void {
  const registryAcquire = harnessRegistry.acquireById.bind(harnessRegistry);
  harnessRegistry.acquireById = (id) => {
    opens.registry.push(id);
    return registryAcquire(id);
  };
  const piAcquire = piStore.acquireByRecordId.bind(piStore);
  piStore.acquireByRecordId = (id, agentType) => {
    opens.pi.push(id);
    return piAcquire(id, agentType);
  };
  const claudeAcquire = claudeSdkStore.acquire.bind(claudeSdkStore);
  claudeSdkStore.acquire = (id, ...rest) => {
    opens.claude.push(id);
    return claudeAcquire(id, ...rest);
  };
}

/** Count each call of `target[name]`, then make it. */
function countCalls<T extends object>(
  target: T,
  name: keyof T & string,
  key: keyof typeof initCalls,
): void {
  const original = target[name] as unknown as (...args: unknown[]) => unknown;
  (target as Record<string, unknown>)[name] = (...args: unknown[]) => {
    initCalls[key] += 1;
    return original.apply(target, args);
  };
}

/**
 * Count initialization's owning writes from here on. The link edges are
 * written by module functions (`addLink`, `setOutgoing`), so TEMP triggers on
 * this connection record every insert and upsert of `links`; TEMP objects
 * live only as long as the connection and never reach the database file.
 */
function countInits(): void {
  countCalls(projectStore, "setSessionProject", "project");
  countCalls(taskStore, "linkSession", "taskLink");
  countCalls(taskStore, "update", "taskUpdate");
  countCalls(taskStore, "setStatus", "taskStatus");
  countCalls(taskStore, "addStatusEvent", "taskStatusEvent");
  countCalls(sessionStore, "setCompactionWindow", "compactionWindow");
  getDb().exec(`
    CREATE TEMP TABLE restart_link_writes (relation TEXT, from_type TEXT, to_type TEXT);
    CREATE TEMP TRIGGER restart_link_insert AFTER INSERT ON main.links BEGIN
      INSERT INTO restart_link_writes VALUES (NEW.relation, NEW.from_type, NEW.to_type);
    END;
    CREATE TEMP TRIGGER restart_link_update AFTER UPDATE ON main.links BEGIN
      INSERT INTO restart_link_writes VALUES (NEW.relation, NEW.from_type, NEW.to_type);
    END;
  `);
}

/** Forget what was counted so far: the seed's own setup is no initialization. */
function forgetInits(): void {
  for (const key of Object.keys(initCalls) as Array<keyof typeof initCalls>)
    initCalls[key] = 0;
  getDb().exec("DELETE FROM restart_link_writes");
}

function initWrites(): InitWrites {
  const edges = (relation: string, from: string, to: string): number =>
    (
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM restart_link_writes WHERE relation = ? AND from_type = ? AND to_type = ?",
        )
        .get(relation, from, to) as { n: number }
    ).n;
  return {
    project: initCalls.project,
    inProjectEdge: edges("in_project", "session", "project"),
    taskSessionEdge: edges("context", "task", "session"),
    sessionTaskEdge: edges("context", "session", "task"),
    taskLink: initCalls.taskLink,
    taskUpdate: initCalls.taskUpdate,
    taskStatus: initCalls.taskStatus,
    taskStatusEvent: initCalls.taskStatusEvent,
    compactionWindow: initCalls.compactionWindow,
  };
}

/** The canned Claude seam; every query lands in the shared query log. */
function cannedClaude(): void {
  claudeSdkStore.setSeam(() =>
    Promise.resolve({
      ...claudeTurnSeam,
      query: (params) => {
        appendFileSync(
          QUERY_LOG,
          `${JSON.stringify({ phase: PHASE, at: Date.now(), resume: params.options?.resume ?? null })}\n`,
        );
        return claudeTurnSeam.query(params);
      },
    }),
  );
}

/** Delivery wired as `index.ts` wires it; returns the offer function. */
function wireDelivery(
  beforeOffer?: (sessionId: string) => Promise<void>,
): (sessionId: string) => void {
  harnessRegistry.setHost({
    sessionRowsChanged: () => {},
    noteRunStarted: () => {},
    checkPendingReload: () => {},
    isReloadQueued: () => false,
    buildSessionState: (sessionId, facts) =>
      buildSessionState(sessionId, facts, () => undefined),
  });
  const background = new BackgroundCompletionDelivery({
    offer: offerBackgroundCompletion(async (id) =>
      asDriver(
        harnessRegistry.residentById(id) ??
          (await harnessRegistry.acquireById(id)),
      ),
    ),
  });
  const scheduler = createDeliveryScheduler({
    ...sessionDeliveryLanes(background),
    runAutoApprovals: async () => {},
    live: (id) => asDriver(harnessRegistry.residentById(id)),
    acquire: async (id) => asDriver(await harnessRegistry.acquireById(id)),
    held: hold.automaticTurnsHeld,
    shutdown: () => false,
    reportError: (id, lane) =>
      console.warn(`[delivery] ${lane} for ${id} failed`),
  });
  const offer = (sessionId: string): void => {
    offered.push(sessionId);
    wakes.push(
      (beforeOffer ? beforeOffer(sessionId) : Promise.resolve()).then(() =>
        scheduler.wake(sessionId),
      ),
    );
  };
  setDeliveryWake(offer);
  queue.setPromptQueueHost({
    live: (id) => asDriver(harnessRegistry.residentById(id)),
    publish: () => {},
    reportError: () => {},
    yieldToOthers: (id) => offer(id),
  });
  setSessionIdleHook((id) => offer(id));
  hold.setAutomaticTurnHoldHost({
    changed: () => {},
    resumed: (id) => offer(id),
  });
  return offer;
}

/** Bounded: until every occurrence is terminal and no session runs. */
async function settle(): Promise<void> {
  const deadline = Date.now() + IDLE_LIMIT_MS;
  for (;;) {
    const seen = wakes.length;
    await Promise.allSettled(wakes);
    const busy = harnessRegistry.resident().some((s) => s.isRunning);
    if (!busy && wakes.length === seen) return;
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function untilTrue(
  check: () => boolean,
  limitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

function defineAgent(name: string, model: string): void {
  const dir = join(agentLibraryStore.root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "AGENT.md"),
    formatAgentManifest({
      name,
      description: "Writes the roadmap update.",
      persona: "assistant",
      models: [model],
      compactionWindow: WINDOWS[HARNESS].definition,
      body: "You update the roadmap.",
    }),
  );
}

async function seed(daily: boolean): Promise<ScheduleOccurrenceRecord> {
  upsertProject({ id: "restart-project", name: "Restart", key: "RST" });
  const task = createTask({
    title: "Roadmap",
    status: "todo",
    projectId: "restart-project",
    source: { createdBy: "user" },
  });
  const withDefinition = CRASH_AT === "mid-init";
  if (withDefinition) {
    await agentLibraryStore.ensureInitialized();
    defineAgent("roadmap", HARNESS === "pi" ? "chosen" : "sonnet");
  }
  const target: ScheduleNewSessionTarget = {
    kind: "newSession",
    agentType: "assistant",
    ...(withDefinition ? { agent: "roadmap" } : {}),
    projectId: "restart-project",
    taskId: task.id,
    runtime:
      HARNESS === "pi"
        ? {
            provider: "openai-compatible",
            modelId: "chosen",
            thinkingLevel: "off",
            credentialProfileId: "openai-compatible",
          }
        : {
            provider: "claude-sdk",
            modelId: "sonnet",
            thinkingLevel: "low",
            credentialProfileId: "claude-default",
          },
  };
  const created = scheduleStore.create(
    {
      name: "Roadmap update",
      prompt: "Update the roadmap",
      timing: daily
        ? { kind: "daily", time: "09:00", timeZone: "UTC" }
        : { kind: "once", date: "2027-12-01", time: "09:00", timeZone: "UTC" },
      target,
      createdBy: { kind: "user" },
    },
    DEC1 - 60 * MINUTE,
  );
  return claimAt(created.id, DEC1);
}

function claimAt(
  scheduleId: string,
  dueAtMs: number,
): ScheduleOccurrenceRecord {
  const claimed = scheduleStore.claimDue(scheduleId, dueAtMs, GRACE).claimed;
  if (!claimed)
    throw new Error(`nothing claimed for ${scheduleId} at ${dueAtMs}`);
  return claimed;
}

/** Set up `CRASH_AT` for `occurrence`. */
function armCrash(occurrence: ScheduleOccurrenceRecord): void {
  const at: Record<string, string> = {
    "after-claim": "admit",
    "after-create": "created",
    "mid-init": "init:title",
  };
  const stepAt = at[CRASH_AT];
  if (stepAt !== undefined)
    setScheduledSessionStepHookForTests((step) => {
      if (step === stepAt) crash(CRASH_AT);
    });
  if (CRASH_AT === "after-mark") {
    const markAttempted = scheduleStore.markAttempted.bind(scheduleStore);
    scheduleStore.markAttempted = (id, ...rest) => {
      const marked = markAttempted(id, ...rest);
      if (marked && id === occurrence.id) crash(CRASH_AT);
      return marked;
    };
  }
  if (CRASH_AT === "after-append") {
    const settleOccurrence = scheduleStore.settleOccurrence.bind(scheduleStore);
    scheduleStore.settleOccurrence = (id, state, ...rest) => {
      if (id === occurrence.id && state === "started") crash(CRASH_AT);
      return settleOccurrence(id, state, ...rest);
    };
  }
  if (CRASH_AT === "during-hold")
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      const sessionId = scheduleStore.linkedSessionForOccurrence(occurrence.id);
      const driver = asDriver(
        sessionId === undefined
          ? undefined
          : harnessRegistry.residentById(sessionId),
      );
      if (!driver) throw new Error("KH: the started session is not resident");
      // The user's own turn, sent before the opening is offered.
      promptRuntimeSession(driver, "What is on the roadmap?", {
        clientRequestId: "user-1",
      }).then(
        (r) => {
          userPrompt = JSON.stringify(r);
        },
        (err: unknown) => {
          userPrompt = `rejected: ${String(err)}`;
        },
      );
      mark("user-prompt-sent");
    });
}

async function main(): Promise<void> {
  await seedLegacyDefaultAccounts();
  if (HARNESS === "claude") await enableClaudeSdkForTests();
  cannedClaude();
  countOpens();
  countInits();
  if (PHASE === "seed" || PHASE === "seed-daily") {
    let khSession: string | undefined;
    // KH: the opening is offered only once the user's prompt is in the log,
    // so it meets that running turn, as the scenario requires.
    wireDelivery(async (sessionId) => {
      if (CRASH_AT !== "during-hold" || khSession !== undefined) return;
      khSession = sessionId;
      const admitted = await untilTrue(
        () =>
          userEntries(sessionId).some((e) => e.clientRequestId === "user-1"),
        20_000,
      );
      mark(admitted ? "user-prompt-admitted" : "user-prompt-not-admitted");
    });
    const occurrence = await seed(PHASE === "seed-daily");
    armCrash(occurrence);
    mark("claimed");
    forgetInits();
    await startScheduledSession(occurrence);
    mark("started");
    if (CRASH_AT === "during-hold") {
      await Promise.allSettled(wakes);
      // What the offer left: still owed, nothing keyed, the user's turn on.
      const held = observe(scheduleStore.getOccurrence(occurrence.id)!);
      const running = harnessRegistry.resident().some((r) => r.isRunning);
      mark(
        `opening-offered state=${held.state} keyed=${held.keyed} running=${running}`,
      );
    }
    await settle();
    report(snapshot());
    process.exit(0);
  }
  const offerOnBoot = wireDelivery();
  if (PHASE === "boot" || PHASE === "verify") {
    recoverScheduledPromptsOnBoot(offerOnBoot);
  } else if (PHASE === "user-edit") {
    const first = snapshot().occurrences[0];
    if (!first?.linked) throw new Error("user-edit: no session to edit");
    const result = await setSessionCompactionWindow(
      first.linked,
      WINDOWS[HARNESS].user,
      "user",
    );
    if (!result.ok) throw new Error(`user-edit refused: ${result.message}`);
  } else if (PHASE === "next") {
    const first = snapshot().occurrences[0];
    if (!first) throw new Error("next: no earlier occurrence");
    const occurrence = claimAt(
      scheduleStore.getOccurrence(first.occId)!.scheduleId,
      first.dueAtMs + DAY,
    );
    await startScheduledSession(occurrence);
  } else throw new Error(`unknown phase ${PHASE}`);
  await settle();
  report(snapshot());
  process.exit(0);
}

main().catch((err: unknown) => {
  writeSync(
    2,
    `phase ${PHASE} failed: ${err instanceof Error ? err.stack : String(err)}\n`,
  );
  process.exit(1);
});
