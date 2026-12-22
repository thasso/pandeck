/**
 * A review request delivery keeps the batch facts it was chosen for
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
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewRequestDeliveryFacts.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db/index.ts";
import {
  watchStore,
  type GithubReviewRequestWatchDefinition,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import type { RuntimePromptFacadeOptions } from "../session/runtimePrompt.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { WATCH_DELIVERY_REASONS } from "./watchDeliveryReasons.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";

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

const TOKEN = "fake-github-review-request-facts-token";
const REPO_ID = "R_kgDOReviewRequestFacts";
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

/** A Me Watch owing a later check's match of 2 and 6, both in its set. */
function owedWatch(sessionId: string): { id: string; batch: string } {
  const now = Date.now();
  const batch = randomUUID();
  const definition: GithubReviewRequestWatchDefinition = {
    name: "Owed review requests",
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "me",
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: "Review for me." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryNodeId: REPO_ID,
  };
  const id = watchStore.createGithub(
    sessionId,
    definition,
    {
      reviewRequests: [2, 6].map((number) => ({
        number,
        requestIds: [`RR_${number}a`],
      })),
    },
    now,
    now + GITHUB_WATCH_INTERVAL_MS,
    {
      id: batch,
      matchedAtMs: now,
      count: 2,
      reviewRequests: {
        kind: "githubReviewRequest",
        repo: "acme/web",
        recipient: "me",
        numbers: [2, 6],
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
    "a later check's subset of 6 alone, count 1",
    (p) => {
      const match = lastMatch(p);
      match.count = 1;
      (match.reviewRequests as { numbers: number[] }).numbers = [6];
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
    (entry) => entry.origin as { eventId?: string; reviewRequests?: unknown },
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

describe("a review request delivery admits only the batch facts it was chosen for", () => {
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
      { eventId: batch, reviewRequests: { numbers: [2, 6] } },
    ]);
    expect(calls).toEqual(["/user"]);
  });
});

describe("a review request delivery settles only the batch facts it delivered", () => {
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
        { eventId: batch, reviewRequests: { numbers: [2, 6] } },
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
      (d) => void (d.name = "Renamed review requests"),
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
        count: 2,
        reviewRequests: { numbers: [2, 6] },
      });
    },
  );
});
