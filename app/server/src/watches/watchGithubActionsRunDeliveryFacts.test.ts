/**
 * An Actions run delivery keeps the batch facts it was chosen for
 * (`docs/watches.md`), through real runtime admission and settlement: the
 * production scheduler and delivery, a fake session runtime, temporary
 * SQLite and a stubbed GitHub `/user` on the local PAT route. The real
 * `promptRuntimeSession` runs unchanged; a passthrough only lets a test
 * replace the stored batch under the same ID in one of two windows:
 *
 * - after the prompt call but before its admission (the runtime awaits
 *   before `admit`), or
 * - after the user entry is appended but before the delivery settles.
 *
 * No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubActionsRunDeliveryFacts.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubActionsRunWatchDefinition,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { findAdmittedUserEntry } from "../session/log/admittedUserEntry.ts";
import type { RuntimePromptFacadeOptions } from "../session/runtimePrompt.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import { fakeHub } from "../test/scheduledPromptSeams.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { changeWatch } from "./watchCommands.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import { WATCH_DELIVERY_REASONS } from "./watchDeliveryReasons.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";
import { makeWatchPoller } from "./watchPolling.ts";

/** Called with every Watch prompt's real receipt, right after the call. */
const seam = vi.hoisted(() => ({
  watchPrompt: undefined as
    ((receipt: PromiseLike<void>, eventId: string) => void) | undefined,
}));

vi.mock("../session/runtimePrompt.ts", async (load) => {
  const real = await load<typeof import("../session/runtimePrompt.ts")>();
  return {
    ...real,
    promptRuntimeSession: (
      ...args: Parameters<typeof real.promptRuntimeSession>
    ) => {
      const receipt = real.promptRuntimeSession(...args);
      const origin = (args[2] as RuntimePromptFacadeOptions | undefined)
        ?.origin as { kind?: string; eventId?: string } | undefined;
      if (origin?.kind === "watch" && origin.eventId)
        seam.watchPrompt?.(receipt, origin.eventId);
      return receipt;
    },
  };
});
vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);

useScheduledLaneHooks();

const TOKEN = "fake-github-actions-run-facts-token";
const RUN = 51288089270;
let calls: string[];
let throttled: boolean;

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  calls = [];
  throttled = false;
  seam.watchPrompt = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      init?.signal?.throwIfAborted();
      if (path !== "/user")
        throw new Error(`Unexpected GitHub request: ${path}`);
      // Once the window has been used, any later attempt is held, so only
      // the attempt under test could prompt.
      if (throttled)
        return new Response("{}", {
          status: 429,
          headers: { "retry-after": "600" },
        });
      return Response.json({ id: 42, login: "octo" });
    }),
  );
});

afterEach(() => {
  seam.watchPrompt = undefined;
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

const raw = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id) as { definition_json: string; progress_json: string };

/** Rewrite the stored definition and progress directly, under the same IDs. */
function rewrite(
  id: string,
  edit: (
    definition: Record<string, unknown>,
    progress: Record<string, unknown>,
  ) => void,
): void {
  const stored = raw(id);
  const definition = JSON.parse(stored.definition_json) as Record<
    string,
    unknown
  >;
  const progress = JSON.parse(stored.progress_json) as Record<string, unknown>;
  edit(definition, progress);
  getDb()
    .prepare(
      "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
    )
    .run(JSON.stringify(definition), JSON.stringify(progress), id);
}

/** A Watch owing a later check's completion of attempt 2, failed. */
function owedWatch(sessionId: string): { id: string; batch: string } {
  const now = Date.now();
  const batch = randomUUID();
  const definition: GithubActionsRunWatchDefinition = {
    name: "Owed run",
    source: { kind: "githubActionsRun", repo: "acme/web", runId: RUN },
    reaction: { kind: "promptSession", prompt: "Check the run." },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    actionsRunPin: {
      nodeId: "WFR_kwLOActionsRunFacts",
      repositoryId: 41,
      repositoryNodeId: "R_kgDOActionsRunFacts",
    },
  };
  const id = watchStore.createGithub(
    sessionId,
    definition,
    { actionsRun: { attempt: 2 } },
    now,
    now + GITHUB_WATCH_INTERVAL_MS,
    {
      id: batch,
      matchedAtMs: now,
      count: 1,
      actionsRun: {
        kind: "githubActionsRun",
        repo: "acme/web",
        runId: RUN,
        attempt: 2,
        conclusion: "failure",
        current: false,
      },
    },
  );
  return { id, batch };
}

type Progress = Record<string, unknown>;
const lastMatch = (p: Progress) => p.lastMatch as Record<string, unknown>;

/** Valid, same-ID replacements of the frozen batch facts. */
const REPLACEMENTS: Array<[string, (p: Progress) => void]> = [
  [
    "another conclusion",
    (p) =>
      void ((lastMatch(p).actionsRun as { conclusion: string }).conclusion =
        "success"),
  ],
  [
    "a later attempt with its cursor",
    (p) => {
      (lastMatch(p).actionsRun as { attempt: number }).attempt = 3;
      p.cursor = { actionsRun: { attempt: 3 } };
    },
  ],
  [
    "its match and check times moved together",
    (p) => {
      const match = lastMatch(p);
      match.matchedAtMs = (match.matchedAtMs as number) - 500;
      p.lastCheckedAtMs = (p.lastCheckedAtMs as number) - 500;
    },
  ],
];

const state = (id: string) =>
  (JSON.parse(raw(id).progress_json) as { delivery?: { state: string } })
    .delivery?.state;
const storedMatch = (id: string) =>
  lastMatch(JSON.parse(raw(id).progress_json) as Progress);
const origins = (sessionId: string) =>
  userEntries(sessionId).map(
    (entry) => entry.origin as { eventId?: string; actionsRun?: unknown },
  );

/** Settle the attempt the seam saw, and anything it queued. */
async function settle(receipt: () => PromiseLike<void> | undefined) {
  await until(() => receipt() !== undefined);
  await Promise.resolve(receipt()).then(
    () => {},
    () => {},
  );
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("an Actions run delivery admits only the batch facts it was chosen for", () => {
  it.each(REPLACEMENTS)(
    "%s under the same ID before admission prompts nothing and stays pending",
    async (_name, replace) => {
      const f = fixture();
      const { id, batch } = owedWatch(f.id);
      let seen: PromiseLike<void> | undefined;
      let replaced: Record<string, unknown> | undefined;
      seam.watchPrompt = (receipt, eventId) => {
        if (eventId !== batch || seen) return;
        // The runtime has not admitted it yet: it awaits before `admit`.
        expect(state(id)).toBe("pending");
        rewrite(id, (_d, p) => replace(p));
        replaced = storedMatch(id);
        throttled = true;
        seen = receipt;
      };
      await f.scheduler.wake(f.id);
      await settle(() => seen);
      expect(f.driver.promptTexts).toHaveLength(0);
      expect(userEntries(f.id)).toHaveLength(0);
      expect(state(id)).toBe("pending");
      expect(storedMatch(id)).toEqual(replaced);
    },
  );

  it("control: an unchanged batch is admitted and delivered once", async () => {
    const f = fixture();
    const { id, batch } = owedWatch(f.id);
    let seen: PromiseLike<void> | undefined;
    seam.watchPrompt = (receipt, eventId) => {
      if (eventId === batch) seen ??= receipt;
    };
    await f.scheduler.wake(f.id);
    await until(() => state(id) === "delivered");
    expect(seen).toBeDefined();
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(origins(f.id)).toMatchObject([
      { eventId: batch, actionsRun: { attempt: 2, conclusion: "failure" } },
    ]);
    expect(calls).toEqual(["/user"]);
  });
});

describe("an Actions run delivery settles only the batch facts it delivered", () => {
  it.each(REPLACEMENTS)(
    "%s under the same ID after the entry is appended is never settled or rewritten by that attempt",
    async (_name, replace) => {
      const f = fixture();
      const { id, batch } = owedWatch(f.id);
      let seen: PromiseLike<void> | undefined;
      let replaced: Record<string, unknown> | undefined;
      // Every write to the Watch once its batch was replaced.
      const writes: Array<Record<string, unknown>> = [];
      const save = watchStore.save.bind(watchStore);
      vi.spyOn(watchStore, "save").mockImplementation((before, after) => {
        if (replaced && after.id === id)
          writes.push(structuredClone(after.progress) as Progress);
        return save(before, after);
      });
      seam.watchPrompt = (receipt, eventId) => {
        if (eventId !== batch || seen) return;
        seen = receipt;
        // Registered before the delivery awaits the receipt, so it runs
        // after the append and before the delivery settles.
        void receipt.then(
          () => {
            expect(state(id)).toBe("delivering");
            rewrite(id, (_d, p) => replace(p));
            replaced = storedMatch(id);
            throttled = true;
          },
          () => {},
        );
      };
      await f.scheduler.wake(f.id);
      await settle(() => seen);
      expect(replaced).toBeDefined();
      // The original facts were delivered once…
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(origins(f.id)).toMatchObject([
        { eventId: batch, actionsRun: { attempt: 2, conclusion: "failure" } },
      ]);
      // …and the replaced batch is neither settled nor rewritten by that
      // attempt. Only recovery may later find the entry its ID admitted and
      // record that it won't be sent again; it never replays it.
      expect(storedMatch(id)).toEqual(replaced);
      expect(state(id)).not.toBe("delivered");
      for (const progress of writes)
        expect(progress).toMatchObject({
          lastMatch: replaced,
          delivery: {
            state: "interrupted",
            detail: WATCH_DELIVERY_REASONS.interrupted,
          },
        });
      expect(["delivering", "interrupted"]).toContain(state(id));
    },
  );

  it.each<[string, (d: Record<string, unknown>, p: Progress) => void]>([
    ["unchanged", () => {}],
    [
      "its name renamed, its batch facts kept",
      (d) => void (d.name = "Renamed run"),
    ],
    [
      "its delivery time moved, its batch facts kept",
      (_d, p) => {
        const delivery = p.delivery as { atMs: number };
        delivery.atMs += 1;
      },
    ],
  ])(
    "control: a delivering batch %s after the append settles delivered",
    async (_name, change) => {
      const f = fixture();
      const { id, batch } = owedWatch(f.id);
      let seen: PromiseLike<void> | undefined;
      seam.watchPrompt = (receipt, eventId) => {
        if (eventId !== batch || seen) return;
        seen = receipt;
        void receipt.then(
          () => rewrite(id, change),
          () => {},
        );
      };
      await f.scheduler.wake(f.id);
      await until(() => state(id) === "delivered");
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(storedMatch(id)).toMatchObject({
        id: batch,
        count: 1,
        actionsRun: { attempt: 2, conclusion: "failure" },
      });
    },
  );
});

describe("an Actions run receipt settles only the Watch it was admitted under", () => {
  type Definition = Record<string, unknown>;
  /** Replacements of the target or binding, each without a new revision. */
  const SUBSTITUTIONS: Array<
    [string, (id: string, replacement: string) => void]
  > = [
    [
      "another session",
      (id, replacement) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(replacement, id),
    ],
    [
      "a replaced run pin",
      (id) =>
        rewrite(
          id,
          (d) =>
            void ((d.actionsRunPin as Definition).nodeId =
              "WFR_kwLOAnotherRun"),
        ),
    ],
    [
      "another account",
      (id) =>
        rewrite(
          id,
          (d) =>
            void (d.authority = {
              route: "local-pat",
              accountId: 43,
              login: "other",
            }),
        ),
    ],
    [
      "another prompt",
      (id) =>
        rewrite(
          id,
          (d) =>
            void ((d.reaction as Definition).prompt = "Do something else."),
        ),
    ],
    [
      "another kind",
      (id) =>
        rewrite(id, (d) => {
          d.source = {
            kind: "githubReviewRequest",
            repo: "acme/web",
            recipient: "me",
            start: { kind: "includeCurrent" },
          };
          d.repositoryNodeId = "R_kgDOActionsRunFacts";
          d.frequency = "continuous";
          delete d.actionsRunPin;
        }),
    ],
  ];

  it.each(SUBSTITUTIONS)(
    "%s after the append is never settled, retried or recorded by that receipt",
    async (_name, substitute) => {
      const original = fixture();
      const replacement = fixture();
      const { id, batch } = owedWatch(original.id);
      let seen: PromiseLike<void> | undefined;
      let substituted = false;
      // Every write to the Watch once its target or binding was replaced.
      const writes: Array<{ sessionId: string; progress: unknown }> = [];
      const save = watchStore.save.bind(watchStore);
      vi.spyOn(watchStore, "save").mockImplementation((before, after) => {
        if (substituted && after.id === id)
          writes.push({
            sessionId: after.sessionId,
            progress: structuredClone(after.progress),
          });
        return save(before, after);
      });
      seam.watchPrompt = (receipt, eventId) => {
        if (eventId !== batch || seen) return;
        seen = receipt;
        void receipt.then(
          () => {
            expect(state(id)).toBe("delivering");
            substitute(id, replacement.id);
            substituted = true;
            throttled = true;
          },
          () => {},
        );
      };
      await original.scheduler.wake(original.id);
      await settle(() => seen);
      expect(substituted).toBe(true);
      // The real runtime admitted the wake once, to the original session.
      expect(original.driver.promptTexts).toHaveLength(1);
      expect(origins(original.id)).toMatchObject([
        { eventId: batch, actionsRun: { attempt: 2, conclusion: "failure" } },
      ]);
      expect(replacement.driver.promptTexts).toHaveLength(0);
      expect(userEntries(replacement.id)).toHaveLength(0);
      // Its outcome is attributed to nothing it no longer names: no settled,
      // retried or pending status, in the row or its history. Only recovery
      // may later record that the original session holds the entry.
      expect(state(id)).not.toBe("delivered");
      for (const write of writes)
        expect(write.progress).toMatchObject({
          delivery: {
            state: "interrupted",
            detail: WATCH_DELIVERY_REASONS.interrupted,
          },
        });
      expect(["delivering", "interrupted"]).toContain(state(id));
      const outcome = (
        JSON.parse(
          (
            getDb()
              .prepare(
                "SELECT entry_json FROM session_watch_history WHERE watch_id = ? AND batch_id = ?",
              )
              .get(id, batch) as { entry_json: string }
          ).entry_json,
        ) as { delivery?: { state: string } }
      ).delivery?.state;
      expect(["delivering", "interrupted"]).toContain(outcome);
    },
  );

  // The user's own commands check the session against the real public
  // session list: lend this file's hub stand-in the real hub's list.
  beforeEach(async () => {
    const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
    Object.assign(fakeHub, {
      listSessions: real.hub.listSessions.bind(real.hub),
    });
  });
  afterEach(() => {
    delete (fakeHub as { listSessions?: unknown }).listSessions;
  });

  type Changed = NonNullable<ReturnType<typeof watchStore.get>>;
  it.each<[string, (id: string) => unknown, (row: Changed) => void, string]>([
    [
      "paused by the user",
      (id) => changeWatch({ kind: "setPaused", id, paused: true }, () => false),
      (row) => expect(row.state).toBe("paused"),
      "completed",
    ],
    [
      "renamed with a later expiry by the user",
      (id) =>
        changeWatch(
          {
            kind: "update",
            id,
            version: watchStore.get(id)!.version,
            edit: { name: "Renamed run", expiresAtMs: Date.now() + 3_600_000 },
          },
          () => false,
        ),
      (row) => expect(row.definition.name).toBe("Renamed run"),
      "completed",
    ],
    [
      "past its expiry",
      (id) => rewrite(id, (d) => void (d.expiresAtMs = Date.now() - 1)),
      (row) => expect(row.definition.expiresAtMs).toBeLessThan(Date.now()),
      "expired",
    ],
  ])(
    "control: a delivering Watch %s after the append settles delivered once",
    async (_name, change, changed, ended) => {
      const f = fixture();
      // A session the user can see has a conversation.
      sessionStore.upsert({
        id: f.id,
        harness: "pi",
        agentType: "assistant",
        messageCount: 1,
      });
      const { id, batch } = owedWatch(f.id);
      let seen: PromiseLike<void> | undefined;
      let command: Promise<unknown> | undefined;
      let after: Changed | undefined;
      seam.watchPrompt = (receipt, eventId) => {
        if (eventId !== batch || seen) return;
        seen = receipt;
        void receipt.then(
          () => {
            // The command applies synchronously; its result is awaited below.
            command = Promise.resolve(change(id));
            command.catch(() => {});
            after = structuredClone(watchStore.get(id));
            throttled = true;
          },
          () => {},
        );
      };
      await f.scheduler.wake(f.id);
      await until(() => state(id) === "delivered");
      await settle(() => seen);
      await command;
      expect(after).toBeDefined();
      changed(after!);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(userEntries(f.id)).toHaveLength(1);
      expect(watchStore.get(id)?.state).toBe(ended);
      expect(watchStore.detail(id)?.history[0]?.delivery?.state).toBe(
        "delivered",
      );
    },
  );
});

describe("an Actions run admitted to one session is owed to no other", () => {
  const UNREADABLE =
    "This Watch's saved progress can't be read. Create a new Watch.";
  const history = (id: string, batch: string) =>
    JSON.parse(
      (
        getDb()
          .prepare(
            "SELECT entry_json FROM session_watch_history WHERE watch_id = ? AND batch_id = ?",
          )
          .get(id, batch) as { entry_json: string }
      ).entry_json,
    ) as { delivery?: { state: string } };

  /**
   * One owed match admitted to A by the real runtime; once its user entry is
   * appended and before the delivery settles, only the stored session is
   * replaced, by B, or only the prompt is (and, with `archive`, A archived). No throttle, cooldown or fake admission result masks what
   * follows. Every later write of the Watch is recorded.
   */
  async function admittedThenReplaced(
    change: "session" | "prompt",
    archive = false,
  ) {
    const original = fixture();
    const replacement = fixture();
    const { id, batch } = owedWatch(original.id);
    const receipts: PromiseLike<void>[] = [];
    let replaced: ReturnType<typeof raw> | undefined;
    const writes: Array<{ sessionId: string; progress: unknown }> = [];
    const save = watchStore.save.bind(watchStore);
    vi.spyOn(watchStore, "save").mockImplementation((before, after) => {
      if (replaced && after.id === id)
        writes.push({
          sessionId: after.sessionId,
          progress: structuredClone(after.progress),
        });
      return save(before, after);
    });
    seam.watchPrompt = (receipt, eventId) => {
      if (eventId !== batch) return;
      receipts.push(receipt);
      if (receipts.length !== 1) return;
      void receipt.then(
        () => {
          expect(state(id)).toBe("delivering");
          expect(origins(original.id).map((o) => o.eventId)).toEqual([batch]);
          if (change === "session")
            getDb()
              .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
              .run(replacement.id, id);
          else
            rewrite(
              id,
              (d) =>
                void ((d.reaction as Definition).prompt = "Another request."),
            );
          // Archived, its session drains nothing until a restart recovers it.
          if (archive) sessionStore.setArchived(original.id, true);
          replaced = raw(id);
        },
        () => {},
      );
    };
    await original.scheduler.wake(original.id);
    await settle(() => receipts[0]);
    const settled = async () => {
      await Promise.all(
        receipts.map((r) =>
          Promise.resolve(r).then(
            () => {},
            () => {},
          ),
        ),
      );
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    };
    return {
      original,
      replacement,
      id,
      batch,
      receipts,
      writes,
      settled,
      replaced: () => replaced,
    };
  }
  type Definition = Record<string, unknown>;

  /** What B must never see: A's one admission and nothing written since. */
  function expectOwedToNoOther(
    t: Awaited<ReturnType<typeof admittedThenReplaced>>,
  ) {
    const { original, replacement, id, batch } = t;
    // The substitution ran: the row names B, everything else as admitted.
    expect(t.replaced()).toBeDefined();
    expect(watchStore.get(id)?.sessionId).toBe(replacement.id);
    expect(raw(id)).toEqual(t.replaced());
    expect(t.writes).toEqual([]);
    // One proof and one prompt, both A's; B is never prompted or written to.
    expect(calls).toEqual(["/user"]);
    expect(t.receipts).toHaveLength(1);
    expect(original.driver.promptTexts).toHaveLength(1);
    expect(origins(original.id).map((o) => o.eventId)).toEqual([batch]);
    expect(replacement.driver.promptTexts).toHaveLength(0);
    expect(userEntries(replacement.id)).toEqual([]);
    expect(throttled).toBe(false);
    // The blocked obligation stays visible, as stored, under the fixed text.
    expect(state(id)).toBe("delivering");
    expect(history(id, batch).delivery?.state).toBe("delivering");
    const summary = watchStore.summary(id);
    expect(summary?.checkError).toBe(UNREADABLE);
    expect(summary?.delivery).toMatchObject({
      state: "delivering",
      detail: UNREADABLE,
    });
    expect(summary?.lastMatch).toBeUndefined();
  }

  it("a session substituted after the append prompts nothing on either session's next ordinary wake", async () => {
    const t = await admittedThenReplaced("session");
    await t.replacement.scheduler.wake(t.replacement.id);
    await t.original.scheduler.wake(t.original.id);
    await t.settled();
    expectOwedToNoOther(t);
  });

  it("a session substituted after the append is looked up nowhere and prompts nothing after a restart, recovery and a check pass", async () => {
    const t = await admittedThenReplaced("session");
    closeDb();
    const looked: string[] = [];
    recoverWatchDeliveries((sessionId, key) => {
      looked.push(`${sessionId} ${key}`);
      return "absent";
    });
    expect(looked).toEqual([]);
    recoverWatchDeliveries();
    await makeWatchPoller({ now: () => Date.now() }).tick(
      new AbortController().signal,
    );
    await t.replacement.scheduler.wake(t.replacement.id);
    await t.original.scheduler.wake(t.original.id);
    await t.settled();
    expectOwedToNoOther(t);
  });

  it("control: a prompt replaced in the same session recovers interrupted from that session's own entry, never replayed", async () => {
    const t = await admittedThenReplaced("prompt");
    await t.original.scheduler.wake(t.original.id);
    await t.settled();
    expect(t.replaced()).toBeDefined();
    expect(state(t.id)).toBe("interrupted");
    expect(history(t.id, t.batch).delivery?.state).toBe("interrupted");
    expect(calls).toEqual(["/user"]);
    expect(t.original.driver.promptTexts).toHaveLength(1);
    expect(origins(t.original.id).map((o) => o.eventId)).toEqual([t.batch]);
    expect(t.replacement.driver.promptTexts).toHaveLength(0);
  });

  it("control: a prompt replaced in the same session recovers interrupted after a restart from that session's own log", async () => {
    const t = await admittedThenReplaced("prompt", true);
    await t.settled();
    expect(state(t.id)).toBe("delivering");
    closeDb();
    const looked: string[] = [];
    recoverWatchDeliveries((sessionId, key) => {
      looked.push(`${sessionId} ${key}`);
      return findAdmittedUserEntry(sessionId, key);
    });
    expect(looked).toEqual([`${t.original.id} watch:${t.batch}`]);
    expect(state(t.id)).toBe("interrupted");
    expect(history(t.id, t.batch).delivery?.state).toBe("interrupted");
    sessionStore.setArchived(t.original.id, false);
    await t.original.scheduler.wake(t.original.id);
    await t.settled();
    expect(calls).toEqual(["/user"]);
    expect(t.original.driver.promptTexts).toHaveLength(1);
    expect(origins(t.original.id).map((o) => o.eventId)).toEqual([t.batch]);
  });

  it("control: an unchanged Watch delivered once prompts nothing more on later wakes", async () => {
    const f = fixture();
    const other = fixture();
    const { id, batch } = owedWatch(f.id);
    await f.scheduler.wake(f.id);
    await until(() => state(id) === "delivered");
    await f.scheduler.wake(f.id);
    await other.scheduler.wake(other.id);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(["/user"]);
    expect(origins(f.id).map((o) => o.eventId)).toEqual([batch]);
    expect(other.driver.promptTexts).toHaveLength(0);
    expect(watchStore.get(id)?.state).toBe("completed");
  });
});
