/**
 * The `watches` topic's read half (`docs/state-sync.md`, `docs/watches.md`).
 * Every live Watch is a member, ended ones included; a removal leaves as a
 * delete at its tombstone's revision. Prompts, filters and history are the
 * `getWatchDetail` read and never travel on the topic.
 */
import type { ServerMessage } from "@assistant/shared";
import type { WatchSummary } from "@assistant/shared/watches";
import { watchStore } from "../db/watchStore.ts";
import type { StateTopicDescriptor } from "../stateTopicKernel.ts";

export const watchStateTopic = {
  topic: "watches",
  revisions: (ids) => watchStore.revisionsFor(ids),
  summary: (id) => watchStore.summary(id),
  snapshot: (seq) => ({
    type: "watchList",
    items: watchStore.list(),
    seq,
    revisions: watchStore.digest(),
  }),
  digest: () => watchStore.digest(),
  batchMax: 200,
} satisfies StateTopicDescriptor<
  "watches",
  WatchSummary,
  Extract<ServerMessage, { type: "watchList" }>
>;
