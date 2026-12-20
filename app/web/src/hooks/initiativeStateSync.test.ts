/**
 * The reducer half of the `initiatives` topic (docs/initiatives.md): its
 * replica descriptor's policy. A newly seen row goes last, and a snapshot, a
 * digest or an event judges the held keyed reads; the digest and its catch-up
 * settle the list's refresh. The generic revision and identity mechanics are
 * the replica contract's (`lib/stateReplica.test.ts`).
 *   pnpm --filter @assistant/web test src/hooks/initiativeStateSync.test.ts
 */
import { describe, expect, it } from "vitest";
import type { InitiativeSummary, ServerMessage } from "@assistant/shared";
import {
  createInitialState,
  reduceAssistantState,
  type UIState,
} from "./useAssistant.ts";
import {
  HOSTED_LABS_DETAIL,
  HOSTED_LABS_LAYOUT,
} from "../../component-preview/fixtures/initiatives.ts";

function summary(
  partial: Partial<InitiativeSummary> & { id: string },
): InitiativeSummary {
  return {
    title: `Initiative ${partial.id}`,
    state: "active",
    progress: { total: 3, done: 1, doing: 1, startable: 1, blocked: 0 },
    sessionIds: [],
    sessionCount: 0,
    coordinatorSessionIds: [],
    createdAt: 1_799_000_000_000,
    updatedAt: 1_800_000_000_000,
    ...partial,
  };
}

const apply = (state = createInitialState(), ...messages: ServerMessage[]) =>
  messages.reduce(
    (current, msg) => reduceAssistantState(current, { kind: "server", msg }),
    state,
  );

const snapshot = (items: InitiativeSummary[]): ServerMessage => ({
  type: "initiativeList",
  items,
  seq: 1,
  revisions: items.map((item) => ({ id: item.id, revision: 1 })),
});

describe("the initiatives projection", () => {
  it("takes the subscribe snapshot as authoritative", () => {
    const state = apply(undefined, snapshot([summary({ id: "1" })]));
    expect(state.initiatives.map((item) => item.id)).toEqual(["1"]);
    expect(state.stateEventRevisions.initiatives).toEqual({ "1": 1 });
  });

  /** `ids` each with a ready keyed read, taken at revision 1. */
  const withReads = (state: UIState, ...ids: string[]) =>
    ids.reduce(
      (current, id) =>
        reduceAssistantState(
          reduceAssistantState(current, { kind: "initiativeDetailLoad", id }),
          {
            kind: "initiativeDetailResult",
            id,
            read: { item: { ...HOSTED_LABS_DETAIL, id } },
            revision: 1,
          },
        ),
      state,
    );

  it("appends a newly seen row and re-reads a held read an event moves past", () => {
    const seeded = withReads(
      apply(undefined, snapshot([summary({ id: "1" }), summary({ id: "2" })])),
      "1",
      "2",
    );
    const next = apply(seeded, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [
        { kind: "upsert", id: "3", revision: 1, item: summary({ id: "3" }) },
        { kind: "delete", id: "2", revision: 2 },
      ],
    });
    expect(next.initiatives.map((item) => item.id)).toEqual(["1", "3"]);
    expect(next.initiativeDetails["2"]?.status).toBe("refreshing");
    expect(next.initiativeDetails["1"]).toBe(seeded.initiativeDetails["1"]);

    const appended = apply(seeded, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [
        { kind: "upsert", id: "3", revision: 1, item: summary({ id: "3" }) },
      ],
    });
    expect(appended.initiatives.map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
  });

  it("judges held reads by a digest as a snapshot does, and settles only when nothing changed", () => {
    const seeded = withReads(
      apply(
        undefined,
        snapshot([
          summary({ id: "1" }),
          summary({ id: "2" }),
          summary({ id: "3" }),
        ]),
      ),
      "1",
      "2",
      "3",
    );
    const refreshing = reduceAssistantState(seeded, {
      kind: "initiativeListSubscribed",
    });
    const changed = apply(refreshing, {
      type: "stateDigest",
      topic: "initiatives",
      seq: 5,
      entries: [
        { id: "1", revision: 1 },
        { id: "3", revision: 2 },
      ],
    });
    // Left out, and named at a newer revision: both re-read.
    expect(changed.initiativeDetails["2"]?.status).toBe("refreshing");
    expect(changed.initiativeDetails["3"]?.status).toBe("refreshing");
    expect(changed.initiativeDetails["1"]?.status).toBe("ready");
    expect(changed.initiatives.map((item) => item.id)).toEqual(["1", "3"]);
    expect(changed.initiatives[0]).toBe(seeded.initiatives[0]);
    expect(changed.stateEventRevisions.initiatives).toEqual({ "1": 1, "3": 1 });
    expect([changed.initiativesFresh, changed.initiativesRefreshing]).toEqual([
      false,
      true,
    ]);

    const settled = apply(
      { ...refreshing, initiativeListError: "Failed to list Initiatives" },
      {
        type: "stateDigest",
        topic: "initiatives",
        seq: 5,
        entries: [
          { id: "1", revision: 1 },
          { id: "2", revision: 1 },
          { id: "3", revision: 1 },
        ],
      },
    );
    expect(settled.initiatives).toBe(seeded.initiatives);
    expect(settled.initiativeDetails).toBe(seeded.initiativeDetails);
    expect([
      settled.initiativesFresh,
      settled.initiativesRefreshing,
      settled.initiativeListError,
    ]).toEqual([true, false, null]);
  });

  it("ends the refresh when the digest's catch-up answers", () => {
    const refreshing = {
      ...reduceAssistantState(
        apply(undefined, snapshot([summary({ id: "1" })])),
        { kind: "initiativeListSubscribed" },
      ),
      initiativeListError: "Failed to list Initiatives",
    };
    const next = reduceAssistantState(refreshing, {
      kind: "replicaItems",
      purpose: "catchUp",
      msg: {
        type: "stateItems",
        topic: "initiatives",
        requestId: "r",
        events: [
          {
            kind: "upsert",
            id: "1",
            revision: 2,
            item: summary({ id: "1", title: "Renamed" }),
          },
        ],
      },
    });
    expect(next.initiatives[0]!.title).toBe("Renamed");
    expect([
      next.initiativesFresh,
      next.initiativesRefreshing,
      next.initiativeListError,
    ]).toEqual([true, false, null]);
  });

  it("leaves Task and Project state alone", () => {
    const seeded = apply(undefined, snapshot([summary({ id: "1" })]));
    const next = apply(seeded, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [{ kind: "delete", id: "1", revision: 2 }],
    });
    expect(next.taskList).toBe(seeded.taskList);
    expect(next.projectList).toBe(seeded.projectList);
    expect(next.stateEventRevisions.tasks).toBe(
      seeded.stateEventRevisions.tasks,
    );
  });
});

describe("the keyed Initiative read", () => {
  const read = (state: ReturnType<typeof createInitialState>, id = "1") =>
    state.initiativeDetails[id];
  const answer = (
    state: ReturnType<typeof createInitialState>,
    revision: number | undefined,
    partial: Partial<{ layoutError: string; item: null; error: string }> = {},
  ) =>
    reduceAssistantState(state, {
      kind: "initiativeDetailResult",
      id: "1",
      read:
        partial.item === null
          ? null
          : {
              item: { ...HOSTED_LABS_DETAIL, id: "1" },
              ...(partial.layoutError
                ? { layoutError: partial.layoutError }
                : { layout: HOSTED_LABS_LAYOUT }),
            },
      ...(revision !== undefined ? { revision } : {}),
      ...(partial.error ? { error: partial.error } : {}),
    });
  const loaded = () => {
    const seeded = apply(undefined, snapshot([summary({ id: "1" })]));
    const loading = reduceAssistantState(seeded, {
      kind: "initiativeDetailLoad",
      id: "1",
    });
    expect(read(loading)?.status).toBe("loading");
    return answer(loading, 1);
  };

  it("re-reads on a newer Initiative revision and keeps the old graph meanwhile", () => {
    const held = loaded();
    expect(read(held)?.status).toBe("ready");
    const bumped = apply(held, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [
        { kind: "upsert", id: "1", revision: 2, item: summary({ id: "1" }) },
      ],
    });
    const refreshing = read(bumped);
    expect(refreshing?.status).toBe("refreshing");
    expect(refreshing && "data" in refreshing && refreshing.data?.layout).toBe(
      HOSTED_LABS_LAYOUT,
    );
  });

  it("reads again when an answer predates a revision this tab already holds", () => {
    const held = loaded();
    const bumped = apply(held, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [
        { kind: "upsert", id: "1", revision: 3, item: summary({ id: "1" }) },
      ],
    });
    // The read in flight was taken at revision 2: shown, and marked stale.
    expect(read(answer(bumped, 2))?.status).toBe("refreshing");
    expect(read(answer(bumped, 3))?.status).toBe("ready");
  });

  it("is not touched by a Task event: the Tasks topic recolours the map", () => {
    const held = loaded();
    const next = apply(held, {
      type: "stateEvents",
      topic: "tasks",
      seq: 1,
      events: [
        {
          kind: "upsert",
          id: HOSTED_LABS_DETAIL.nodes[1]!.id,
          revision: 9,
          item: {
            id: HOSTED_LABS_DETAIL.nodes[1]!.id,
            title: "x",
            status: "done",
            source: { createdBy: "user" },
            createdAt: 1,
            updatedAt: 2,
          },
        },
      ],
    });
    expect(next.initiativeDetails).toBe(held.initiativeDetails);
  });

  it("lets a snapshot that leaves an Initiative out re-read it", () => {
    const held = loaded();
    const resubscribed = apply(held, snapshot([summary({ id: "2" })]));
    expect(read(resubscribed)?.status).toBe("refreshing");
    // An unchanged revision in the snapshot re-reads nothing.
    const same = apply(held, snapshot([summary({ id: "1" })]));
    expect(same.initiativeDetails).toBe(held.initiativeDetails);
  });

  it("answers a deleted Initiative as ready(null) after its delete event", () => {
    const held = loaded();
    const deleted = apply(held, {
      type: "stateEvents",
      topic: "initiatives",
      seq: 2,
      events: [{ kind: "delete", id: "1", revision: 2 }],
    });
    expect(read(deleted)?.status).toBe("refreshing");
    const gone = answer(deleted, undefined, { item: null });
    expect(read(gone)).toEqual({ status: "ready", data: null });
  });

  it("keeps the graph with a layout error, and the data through a failure", () => {
    const seeded = apply(undefined, snapshot([summary({ id: "1" })]));
    const failedLayout = answer(seeded, 1, {
      layoutError: "The layout timed out; it is laid out again shortly.",
    });
    const value = read(failedLayout);
    expect(value?.status).toBe("ready");
    expect(value && "data" in value ? value.data?.layoutError : null).toMatch(
      /timed out/,
    );
    const lost = answer(
      reduceAssistantState(failedLayout, {
        kind: "initiativeDetailLoad",
        id: "1",
      }),
      undefined,
      { item: null, error: "Connection lost while loading this Initiative." },
    );
    const kept = read(lost);
    expect(kept?.status).toBe("error");
    expect(kept && "data" in kept ? kept.data?.item.id : null).toBe("1");
  });

  it("keeps the open page plus exactly six idle reads, and prunes them together", () => {
    let state = reduceAssistantState(createInitialState(), {
      kind: "setOpenInitiative",
      id: "open",
    });
    const answerRead = (id: string, revision: number) => {
      state = reduceAssistantState(state, {
        kind: "initiativeDetailResult",
        id,
        read: { item: { ...HOSTED_LABS_DETAIL, id } },
        revision,
      });
    };
    function expectCache(expectedLru: string[]) {
      expect(state.initiativeDetailsLru).toEqual(expectedLru);
      expect(Object.keys(state.initiativeDetails).sort()).toEqual(
        [...expectedLru].sort(),
      );
      expect(Object.keys(state.initiativeDetailRevisions).sort()).toEqual(
        [...expectedLru].sort(),
      );
    }

    for (const id of ["open", "a", "b", "c", "d", "e", "f", "g", "h"])
      answerRead(id, 1);
    expectCache(["open", "c", "d", "e", "f", "g", "h"]);
    expect(state.initiativeDetails.open?.status).toBe("ready");

    // Re-reading an idle entry puts it at the recent end without changing size.
    answerRead("c", 2);
    expectCache(["open", "d", "e", "f", "g", "h", "c"]);
    expect(state.initiativeDetailRevisions.c).toBe(2);

    // Closing preserves the cache for the next page. The next answer prunes
    // to six reads when no page is open.
    state = reduceAssistantState(state, {
      kind: "setOpenInitiative",
      id: null,
    });
    expectCache(["open", "d", "e", "f", "g", "h", "c"]);
    answerRead("i", 1);
    expectCache(["e", "f", "g", "h", "c", "i"]);
  });
});
