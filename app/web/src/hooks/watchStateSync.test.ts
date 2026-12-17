/**
 * The reducer half of the always-held `watches` topic (`docs/watches.md`):
 * the snapshot is authoritative, a delete drops the row and turns an open
 * detail into not-found, a detail answer lands only while its page holds it,
 * and a list-read failure stays on the list until an answer clears it.
 *   cd app/web && pnpm exec vitest run src/hooks/watchStateSync.test.ts
 */
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import type { WatchDetail, WatchSummary } from "@assistant/shared/watches";
import { createInitialState, reduceAssistantState } from "./useAssistant.ts";

function summary(id: string): WatchSummary {
  return {
    id,
    sessionId: "s1",
    name: `Watch ${id}`,
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
    },
    frequency: "once",
    state: "active",
  };
}

const detail = (id: string, version = 1): WatchDetail => ({
  id,
  version,
  name: `Watch ${id}`,
  frequency: "once",
  source: {
    kind: "jiraComment",
    site: "fake.atlassian.net",
    issueKey: "TEST-1",
    issueId: "1",
    start: { kind: "now" },
  },
  prompt: "Assess it.",
  history: [],
});

const apply = (state = createInitialState(), ...messages: ServerMessage[]) =>
  messages.reduce(
    (current, msg) => reduceAssistantState(current, { kind: "server", msg }),
    state,
  );

const snapshot = (items: WatchSummary[]): ServerMessage => ({
  type: "watchList",
  items,
  seq: 1,
  revisions: items.map((item) => ({ id: item.id, revision: 1 })),
});

describe("the watches projection", () => {
  it("takes the snapshot as authoritative and clears a list failure", () => {
    const failed = apply(undefined, {
      type: "error",
      message: "Failed to list Watches: database is locked",
      watchList: true,
    });
    expect(failed.watchListError).toBe(
      "Failed to list Watches: database is locked",
    );
    const state = apply(failed, snapshot([summary("w1"), summary("w2")]));
    expect(state.watches.map((item) => item.id)).toEqual(["w1", "w2"]);
    expect(state.stateEventRevisions.watches).toEqual({ w1: 1, w2: 1 });
    expect(state.watchListError).toBeNull();
  });

  it("applies a detail answer only while the detail is open", () => {
    const seeded = apply(undefined, snapshot([summary("w1")]));
    const unasked = apply(seeded, {
      type: "watchDetail",
      id: "w1",
      requestId: "r1",
      detail: detail("w1"),
    });
    expect(unasked.watchDetails).toEqual({});

    const open = reduceAssistantState(seeded, {
      kind: "watchDetailRequested",
      id: "w1",
    });
    const answered = apply(open, {
      type: "watchDetail",
      id: "w1",
      requestId: "r1",
      detail: detail("w1"),
    });
    expect(answered.watchDetails.w1).toMatchObject({
      status: "ready",
      data: { prompt: "Assess it." },
    });
    const released = reduceAssistantState(answered, {
      kind: "watchDetailReleased",
      id: "w1",
    });
    expect(released.watchDetails).toEqual({});
  });

  it("turns an open detail into not-found when its Watch is deleted", () => {
    const seeded = apply(undefined, snapshot([summary("w1"), summary("w2")]));
    const open = apply(
      reduceAssistantState(seeded, { kind: "watchDetailRequested", id: "w1" }),
      { type: "watchDetail", id: "w1", requestId: "r1", detail: detail("w1") },
    );
    const next = apply(open, {
      type: "stateEvents",
      topic: "watches",
      seq: 2,
      events: [{ kind: "delete", id: "w1", revision: 5 }],
    });
    expect(next.watches.map((item) => item.id)).toEqual(["w2"]);
    expect(next.watchDetails.w1).toMatchObject({
      status: "ready",
      data: null,
    });
  });
});

describe("a Watch edit's acknowledgement", () => {
  it("records the applied version on its own write and keeps it once settled", () => {
    const pending = reduceAssistantState(createInitialState(), {
      kind: "watchMutation",
      key: "edit:w1",
      mutation: { requestId: "r1", load: { status: "loading" } },
    });
    const other = apply(pending, {
      type: "watchSaved",
      requestId: "r0",
      id: "w1",
      version: 9,
    });
    expect(other.watchMutations["edit:w1"]?.savedVersion).toBeUndefined();
    const saved = apply(pending, {
      type: "watchSaved",
      requestId: "r1",
      id: "w1",
      version: 4,
    });
    const settled = reduceAssistantState(saved, {
      kind: "watchMutation",
      key: "edit:w1",
      mutation: { requestId: "r1", load: { status: "ready", data: true } },
    });
    expect(settled.watchMutations["edit:w1"]).toEqual({
      requestId: "r1",
      load: { status: "ready", data: true },
      savedVersion: 4,
    });
  });

  it("never replaces a detail with an older edit's", () => {
    const open = apply(
      reduceAssistantState(apply(undefined, snapshot([summary("w1")])), {
        kind: "watchDetailRequested",
        id: "w1",
      }),
      {
        type: "watchDetail",
        id: "w1",
        requestId: "r2",
        detail: detail("w1", 3),
      },
    );
    const late = apply(
      reduceAssistantState(open, { kind: "watchDetailRequested", id: "w1" }),
      {
        type: "watchDetail",
        id: "w1",
        requestId: "r1",
        detail: detail("w1", 2),
      },
    );
    expect(late.watchDetails.w1).toMatchObject({
      status: "ready",
      data: { version: 3 },
    });
  });
});
