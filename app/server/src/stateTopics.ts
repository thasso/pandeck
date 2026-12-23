/**
 * The topics that run on the state topic kernel, one kernel each, and their
 * wiring: committed change sets report into them, and the hub's topic
 * broadcaster publishes from them (`docs/state-sync.md`).
 */
import type { BroadcastTopic, ServerMessage } from "@assistant/shared";
import { backgroundWorkTopic } from "./backgroundWorkRegistry.ts";
import { setStateChangeSink } from "./db/changeSet.ts";
import { dbIsOpen, getDb } from "./db/index.ts";
import { initiativeStateTopic } from "./initiatives.ts";
import { projectStateTopic } from "./projectRegistry.ts";
import { pullRequestReviewJobStateTopic } from "./pullRequestReviewJobTopic.ts";
import { scheduleStateTopic } from "./schedules/scheduleTopic.ts";
import { sessionsStateTopic } from "./sessionsTopic.ts";
import { createStateTopic, type StateTopic } from "./stateTopicKernel.ts";
import { taskStateTopic } from "./tasks.ts";
import { watchStateTopic } from "./watches/watchTopic.ts";

const background = createStateTopic(backgroundWorkTopic);
const projects = createStateTopic(projectStateTopic);
// A Task write stamps the Initiatives holding it in the same change set, and
// both topics keep the kernel's default window, so a burst of Task writes
// flushes both together.
const tasks = createStateTopic(taskStateTopic);
const initiatives = createStateTopic(initiativeStateTopic);
const schedules = createStateTopic(scheduleStateTopic);
const watches = createStateTopic(watchStateTopic);
const reviewJobs = createStateTopic(pullRequestReviewJobStateTopic);

const topics = new Map<
  BroadcastTopic,
  StateTopic<BroadcastTopic, unknown, ServerMessage>
>([
  ["sessions", sessionsStateTopic],
  ["background", background],
  ["projects", projects],
  ["tasks", tasks],
  ["initiatives", initiatives],
  ["schedules", schedules],
  ["watches", watches],
  ["pullRequestReviewJobs", reviewJobs],
]);

/** The kernel answering `topic`, when that topic runs on one. */
export function stateTopicFor(
  topic: BroadcastTopic,
): StateTopic<BroadcastTopic, unknown, ServerMessage> | undefined {
  return topics.get(topic);
}

const committedObservers = new Set<{
  topics: ReadonlySet<BroadcastTopic>;
  sample: () => void;
}>();

/** Read-only observers see each commit, before any debounce can hide an edge. */
export function onStateTopicCommitted(
  topics: readonly BroadcastTopic[],
  sample: () => void,
): () => void {
  const observer = { topics: new Set(topics), sample };
  committedObservers.add(observer);
  return () => committedObservers.delete(observer);
}

/**
 * Start publishing: every kernel sends through `broadcast`, and every
 * committed change set reports into its topic's kernel. Called once, by the
 * hub.
 */
export function attachStateTopics(
  broadcast: (topic: BroadcastTopic, message: ServerMessage) => void,
): void {
  sessionsStateTopic.attach(broadcast);
  background.attach(broadcast);
  projects.attach(broadcast);
  tasks.attach(broadcast);
  initiatives.attach(broadcast);
  schedules.attach(broadcast);
  watches.attach(broadcast);
  reviewJobs.attach(broadcast);
  setStateChangeSink((topic, ids) => {
    topics.get(topic)?.report(ids);
    for (const observer of [...committedObservers]) {
      if (!observer.topics.has(topic)) continue;
      try {
        // touchStateTopic can report inside a non-change-set transaction.
        // That report schedules a flush, but it is not an observed commit.
        if (!getDb().isTransaction) observer.sample();
      } catch {
        console.warn(`[${topic}] committed observer failed`);
      }
    }
  });
}

/** Test seam: run every kernel's SCHEDULED flush now, and nothing more. */
export function flushStateTopicsForTests(): void {
  for (const kernel of topics.values()) kernel.flushNow();
}

/**
 * Publish the Watch rows touched so far, now: a user write's echo precedes its
 * `mutationSettled`. Never inside a transaction.
 */
export function publishWatchRowsNow(): void {
  if (dbIsOpen() && getDb().isTransaction)
    throw new Error(
      "publishWatchRowsNow inside a transaction would publish uncommitted rows",
    );
  watches.flushNow();
}

/**
 * Publish the session-list rows touched so far, now: a caller whose reply,
 * error or other broadcast must FOLLOW the rows calls it after its writes.
 * Synchronous; a read or send failure stays inside the kernel (logged, ids
 * retained), so only a test-mode invariant throws. Never inside a transaction,
 * which would publish uncommitted rows.
 */
export function publishSessionRowsNow(): void {
  if (dbIsOpen() && getDb().isTransaction)
    throw new Error(
      "publishSessionRowsNow inside a transaction would publish uncommitted rows",
    );
  sessionsStateTopic.flushNow();
}
