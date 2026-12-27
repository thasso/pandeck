/**
 * Gmail thread reply Watches end to end (`docs/watches.md`): temporary
 * SQLite, direct creation, the production poller and delivery scheduler, a
 * fake session runtime and a synthetic reader for `watchGmail.ts`
 * (`test/gmailWatchFake.ts`). Setup saves every visible message ID as a
 * silent baseline; each check reads one thread once for every compatible
 * Watch (same account, thread and sender filter), and each Watch judges it
 * by its own cursor: a message ID counts the first time a check sees it
 * qualifying, never again. A match is committed with its cursor, frozen
 * evidence and history before any wake, owes one turn and proves only the
 * account at delivery. No Google settings, vault, gateway, HTTP or model
 * calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGmailFlow.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchStore,
} from "../db/watchStore.ts";
import { GmailWatchError } from "../gmailWatchRead.ts";
import {
  gmailBinding,
  gmailFake,
  resetGmailFake,
  type FakeGmailMessage,
} from "../test/gmailWatchFake.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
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
  gmailWatchCooldown,
  resetGmailWatchCooldowns,
} from "./watchGmailPolling.ts";
import { GMAIL_WATCH_TEXTS } from "./watchGmailState.ts";
import { makeWatchPoller } from "./watchPolling.ts";

vi.mock("./watchGmail.ts", async () =>
  (await import("../test/gmailWatchFake.ts")).gmailWatchMock(),
);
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

const THREAD = "18c2f0a1b2c3d4e5";
const OTHER_THREAD = "18c2f0a1b2c3ffff";
const SENDER = "qa@example.com";
const ME = gmailBinding("me");

/** What a summary, list, history, origin or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "binding",
    "digest",
    "cursor",
    "gmailSeen",
    "gmailOwed",
    "gmailSessionId",
    "ids",
    "senderEmail",
  ],
  texts: [ME.digest, "msg-", SENDER, "Subject", "PRIVATE-BODY"],
};

let now: number;
const signal = () => new AbortController().signal;

beforeEach(async () => {
  const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
  Object.assign(fakeHub, {
    listSessions: real.hub.listSessions.bind(real.hub),
  });
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGmailWatchCooldowns();
  resetGmailFake(ME);
  gmailFake.threads.set(THREAD, [msg("a"), msg("b", SENDER)]);
  now = Date.now();
});

afterEach(() => {
  delete (fakeHub as { listSessions?: unknown }).listSessions;
  resetGmailWatchCooldowns();
});

function msg(
  id: string,
  from = "other@example.com",
  excluded = false,
): FakeGmailMessage {
  return { id: `msg-${id}`, from, ...(excluded ? { excluded } : {}) };
}

const thread = (id = THREAD) => gmailFake.threads.get(id)!;

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "Gmail session",
    messageCount: 1,
  });
  return id;
}

/** Create a Gmail Watch by hand, as the session's own connection would. */
async function create(
  sessionId: string,
  frequency: "once" | "continuous",
  options: { senderEmail?: string; threadId?: string } = {},
  prompt = `Check the thread ${frequency}.`,
): Promise<string> {
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: sessionStore.get(sessionId)?.agentType ?? "developer",
    title: "Gmail session",
    messageCount: 1,
  });
  await changeWatch(
    {
      kind: "create",
      source: "gmailThreadReply",
      sessionId,
      name: `Gmail ${frequency}`,
      prompt,
      threadId: options.threadId ?? THREAD,
      ...(options.senderEmail ? { senderEmail: options.senderEmail } : {}),
      frequency,
    },
    () => true,
  );
  const id = watchStore.forSession(sessionId).at(-1)!.id;
  now = Math.max(now, Date.now());
  return id;
}

const row = (id: string) => {
  const found = watchStore.get(id)!;
  if (!isGmailWatch(found)) throw new Error("Expected a Gmail Watch");
  return found;
};
const seen = (id: string) =>
  (row(id).progress.cursor as { gmailSeen: string[] }).gmailSeen;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | {
        id: string;
        count: number;
        gmailThread: { kind: string; threadId: string };
      }
    | undefined;
const raw = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json, revision FROM session_watches WHERE id = ?",
    )
    .get(id) as {
    definition_json: string;
    progress_json: string;
    revision: number;
  };
/** The checks one tick sent, as (thread, sender) pairs. */
const checks = () =>
  gmailFake.calls
    .filter((call) => call.op === "check")
    .map((call) => [call.thread!.threadId, call.thread!.sender ?? null]);

async function tick(abort?: AbortSignal): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(abort ?? signal());
}

/** One check interval (or `step`) later, then a tick and every resulting delivery. */
async function next(
  ids: string[] = [],
  step = WATCH_INTERVAL_MS,
): Promise<void> {
  now += step;
  gmailFake.calls = [];
  await tick();
  await until(
    () => ids.every((id) => !owed(id)),
    () =>
      JSON.stringify(
        ids.map((id) => [
          watchStore.get(id)?.state,
          watchStore.get(id)?.progress.delivery,
          watchStore.get(id)?.progress.checkError,
        ]),
      ),
  );
}

const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

/** Let the scheduler finish whatever the last step queued. */
async function settleQueued(): Promise<void> {
  for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r));
}

describe("Gmail Watches", () => {
  it("the plan's walk-through: baseline A,B; then B and an archived C, then A, B, C reversed: exactly one wake for C, carrying the thread and count alone", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    expect(seen(id)).toEqual(["msg-a", "msg-b"]);
    expect(f.driver.promptTexts).toEqual([]);

    // A disappears from the answer, C arrives archived (still qualifying).
    gmailFake.threads.set(THREAD, [msg("b", SENDER), msg("c")]);
    await next([id]);
    // One read, under the saved binding, without From.
    expect(gmailFake.calls.map((call) => [call.op, call.expected])).toEqual([
      ["check", ME],
      ["identify", ME],
    ]);
    expect(checks()).toEqual([[THREAD, null]]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      gmailThread: { kind: "gmailThreadReply", threadId: THREAD },
    });
    // The union of everything seen: A stays seen though it is gone.
    expect(seen(id)).toEqual(["msg-a", "msg-b", "msg-c"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    const text = f.driver.promptTexts[0]!;
    expect(text).toContain("untrusted external data");
    expect(text).toContain(`{"threadId":"${THREAD}","totalMatches":1}`);
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe(
      "Check the thread continuous.",
    );
    expect(JSON.parse(raw(id).progress_json)).not.toHaveProperty("gmailOwed");

    gmailFake.threads.set(THREAD, [msg("c"), msg("b", SENDER), msg("a")]);
    await next();
    expect(checks()).toEqual([[THREAD, null]]);
    expect(f.driver.promptTexts).toHaveLength(1);
    // And after a restart.
    closeDb();
    await next();
    expect(f.driver.promptTexts).toHaveLength(1);

    expect(history(id)).toEqual([
      {
        id: matchOf(id)!.id,
        count: 1,
        matchedAtMs: expect.any(Number),
        gmailThread: { kind: "gmailThreadReply", threadId: THREAD },
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toEqual([
      expect.objectContaining({
        kind: "watch",
        watchId: id,
        count: 1,
        gmailThread: { kind: "gmailThreadReply", threadId: THREAD },
      }),
    ]);
    expectNoPrivateValues(
      [
        watchStore.summary(id),
        watchStore.list(),
        history(id),
        f.driver.promptTexts,
        origins,
      ],
      PRIVATE,
    );
    expect(f.errors).toEqual([]);
  });

  it("independent filters: unfiltered Watches share one read, a sender-filtered one reads apart, and each judges by its own cursor", async () => {
    const any1 = fixture();
    const any2 = fixture();
    const only = fixture();
    const a = await create(any1.id, "continuous");
    const b = await create(any2.id, "continuous");
    const s = await create(only.id, "continuous", {
      senderEmail: "QA@Example.com",
    });
    expect(row(s).definition.source.senderEmail).toBe(SENDER);

    thread().push(msg("c", "else@example.com"));
    await next([a, b, s]);
    expect(checks().sort()).toEqual([
      [THREAD, null],
      [THREAD, SENDER],
    ]);
    expect([any1, any2, only].map((x) => x.driver.promptTexts.length)).toEqual([
      1, 1, 0,
    ]);
    // The filtered Watch saw C too: it never counts later.
    expect(seen(s)).toEqual(["msg-a", "msg-b", "msg-c"]);
    expect(row(s).progress.lastMatch).toBeUndefined();

    thread().push(msg("d", SENDER));
    await next([a, b]);
    // Two Gmail delivery proofs run at once; the third session waits for
    // its next wake.
    await only.scheduler.wake(only.id);
    await until(() => !owed(s));
    expect([any1, any2, only].map((x) => x.driver.promptTexts.length)).toEqual([
      2, 2, 1,
    ]);
    expect(matchOf(s)?.count).toBe(1);
    // The sender stays in settings, never in the prompt or origin.
    expectNoPrivateValues(
      [only.driver.promptTexts, userEntries(only.id).map((e) => e.origin)],
      PRIVATE,
    );
  });

  it("two new messages in one check: Continuous counts both in one turn; Once counts one and completes", async () => {
    const c = fixture();
    const o = fixture();
    const cont = await create(c.id, "continuous");
    const once = await create(o.id, "once");
    thread().push(msg("c"), msg("d"));
    await next([cont, once]);
    expect(matchOf(cont)?.count).toBe(2);
    expect(matchOf(once)?.count).toBe(1);
    expect(c.driver.promptTexts[0]).toContain('"totalMatches":2');
    expect(o.driver.promptTexts[0]).toContain('"totalMatches":1');
    expect(row(once).state).toBe("completed");
    expect(row(cont).state).toBe("active");
    // Both IDs are seen by both: nothing counts twice.
    expect(seen(once)).toEqual(["msg-a", "msg-b", "msg-c", "msg-d"]);
    thread().push(msg("e"));
    await next([cont]);
    expect(matchOf(cont)?.count).toBe(1);
    expect(o.driver.promptTexts).toHaveLength(1);
  });

  it("a message first seen excluded never counts, even after it is relabeled into the inbox", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    thread().push(msg("draft", "x@example.com", true));
    await next();
    expect(seen(id)).toContain("msg-draft");
    expect(f.driver.promptTexts).toEqual([]);
    thread().at(-1)!.excluded = false;
    await next();
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.lastMatch).toBeUndefined();
  });

  it("paused, it reads nothing; resumed, the next check catches up on messages that arrived meanwhile", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    await changeWatch({ kind: "setPaused", id, paused: true }, () => true);
    thread().push(msg("c"));
    await next();
    expect(gmailFake.calls).toEqual([]);
    await changeWatch({ kind: "setPaused", id, paused: false }, () => true);
    await next([id]);
    expect(matchOf(id)?.count).toBe(1);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("1,000 distinct messages over a life are followed; the 1,001st fails the check visibly and keeps the cursor", async () => {
    const f = fixture();
    gmailFake.threads.set(
      THREAD,
      Array.from({ length: 999 }, (_, i) => msg(String(i).padStart(4, "0"))),
    );
    const id = await create(f.id, "continuous");
    expect(seen(id)).toHaveLength(999);
    thread().push(msg("z1"));
    await next([id]);
    expect(seen(id)).toHaveLength(1000);
    expect(matchOf(id)?.count).toBe(1);
    const before = raw(id);
    // The thread's own answer can shrink: the life union still counts.
    gmailFake.threads.set(THREAD, [msg("z2")]);
    await next();
    expect(row(id).progress.checkError).toBe(GMAIL_WATCH_TEXTS.overflow);
    expect(row(id).progress.failures).toBe(1);
    expect(seen(id)).toEqual(
      (JSON.parse(before.progress_json) as { cursor: { gmailSeen: string[] } })
        .cursor.gmailSeen,
    );
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(watchStore.summary(id)?.checkError).toBe(GMAIL_WATCH_TEXTS.overflow);
  });

  it("an invalid answer fails the check with a fixed text and backs off; the retry counts the new message once", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    thread().push(msg("c"));
    gmailFake.fail = () => new GmailWatchError("invalid_answer");
    await next();
    expect(row(id).progress).toMatchObject({
      failures: 1,
      checkError: new GmailWatchError("invalid_answer").message,
    });
    expect(seen(id)).toEqual(["msg-a", "msg-b"]);
    expect(row(id).nextCheckAtMs).toBe(now + WATCH_INTERVAL_MS);
    gmailFake.fail = undefined;
    await next([id]);
    expect(row(id).progress.checkError).toBeUndefined();
    expect(row(id).progress.failures).toBeUndefined();
    expect(matchOf(id)?.count).toBe(1);
  });

  it.each([
    ["a transient identity change", "identity_changed"],
    ["a local unavailable answer", "unavailable"],
  ] as const)(
    "%s keeps the binding and progress and retries on schedule, never rebaselining",
    async (_name, code) => {
      const f = fixture();
      const id = await create(f.id, "continuous");
      const definition = raw(id).definition_json;
      thread().push(msg("c"));
      gmailFake.fail = () => new GmailWatchError(code);
      await next();
      expect(row(id).progress.checkError).toBe(
        new GmailWatchError(code).message,
      );
      expect(seen(id)).toEqual(["msg-a", "msg-b"]);
      expect(raw(id).definition_json).toBe(definition);
      gmailFake.fail = undefined;
      await next([id]);
      expect(matchOf(id)?.count).toBe(1);
      expect(raw(id).definition_json).toBe(definition);
    },
  );

  it("another account fails every check and is never adopted", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    const definition = raw(id).definition_json;
    gmailFake.binding = gmailBinding("other");
    thread().push(msg("c"));
    await next();
    await next([], 2 * WATCH_INTERVAL_MS);
    expect(row(id).progress.failures).toBe(2);
    expect(row(id).progress.checkError).toBe(
      new GmailWatchError("identity_changed").message,
    );
    expect(raw(id).definition_json).toBe(definition);
    expect(gmailFake.calls.map((call) => call.expected)).toEqual([ME]);
    expect(f.driver.promptTexts).toEqual([]);
  });

  it("authority lost while the read was out commits nothing for the group", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    thread().push(msg("c"));
    gmailFake.during = (call) => {
      if (call.op === "check") gmailFake.current = false;
    };
    await next();
    expect(seen(id)).toEqual(["msg-a", "msg-b"]);
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(f.driver.promptTexts).toEqual([]);
  });

  it("control: the caller's cancellation while the thread is read commits nothing and fails no one", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    const before = raw(id);
    thread().push(msg("c"));
    const controller = new AbortController();
    gmailFake.during = () => controller.abort();
    now += WATCH_INTERVAL_MS;
    await tick(controller.signal);
    expect(raw(id)).toEqual(before);
  });

  it("a busy reader leaves the Watch due and unfailed", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    const before = raw(id);
    gmailFake.fail = () => new GmailWatchError("busy");
    await next();
    expect(raw(id)).toEqual(before);
    gmailFake.fail = undefined;
    thread().push(msg("c"));
    await next([id]);
    expect(matchOf(id)?.count).toBe(1);
  });

  it("a rate limit holds every Watch of that account, read and delivery alike, until its cooldown ends; another account still reads", async () => {
    const f = fixture();
    const g = fixture();
    const h = fixture();
    gmailFake.threads.set(OTHER_THREAD, [msg("x")]);
    const id = await create(f.id, "continuous");
    const second = await create(g.id, "continuous", {
      threadId: OTHER_THREAD,
    });
    thread().push(msg("c"));
    gmailFake.fail = (call) =>
      call.thread?.threadId === THREAD
        ? new GmailWatchError("rate_limited", 600)
        : undefined;
    await next();
    expect(gmailWatchCooldown(ME, now)).toBe(now + 600_000);
    expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 600_000);
    // The other Watch of the account was read in the same tick, before the
    // limit was known, or is held now.
    gmailFake.fail = undefined;
    gmailFake.calls = [];
    now += WATCH_INTERVAL_MS;
    await tick();
    expect(gmailFake.calls).toEqual([]);
    // Another account is not held.
    gmailFake.binding = gmailBinding("other");
    gmailFake.threads.set("otheraccount", [msg("q")]);
    const third = await create(h.id, "continuous", {
      threadId: "otheraccount",
    });
    expect(row(third).definition.authority).toEqual(gmailBinding("other"));
    gmailFake.binding = ME;
    now += 600_000;
    await next([id]);
    expect(matchOf(id)?.count).toBe(1);
    expect(row(second).progress.checkError).toBeUndefined();
  });

  it("a saved expiry stops checks", async () => {
    const f = fixture();
    const id = await create(f.id, "continuous");
    const definition = JSON.parse(raw(id).definition_json) as Record<
      string,
      unknown
    >;
    definition.expiresAtMs = now + 1;
    getDb()
      .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
      .run(JSON.stringify(definition), id);
    thread().push(msg("c"));
    await next();
    expect(checks()).toEqual([]);
    expect(watchStore.summary(id)?.state).toBe("expired");
  });

  it("a deleted target session is never read for", async () => {
    const session = plainSession();
    const id = await create(session, "continuous");
    sessionStore.remove(session);
    thread().push(msg("c"));
    await next();
    expect(checks()).toEqual([]);
    expect(watchStore.get(id)?.progress.lastMatch).toBeUndefined();
  });

  it.each<[string, (progress: Record<string, unknown>) => void]>([
    [
      "unsorted IDs",
      (p) => void (p.cursor = { gmailSeen: ["msg-b", "msg-a"] }),
    ],
    [
      "too many IDs",
      (p) =>
        void (p.cursor = {
          gmailSeen: Array.from({ length: 1001 }, (_, i) => `x${1000 + i}`),
        }),
    ],
    ["no IDs at all", (p) => void (p.cursor = { gmailSeen: [] })],
    ["an extra key", (p) => void (p.actionsWorkflowOwed = [])],
    [
      "owed evidence with no pending delivery",
      (p) =>
        void (p.gmailOwed = {
          batchId: "x",
          matchedAtMs: 1,
          count: 1,
          ids: ["msg-a"],
        }),
    ],
  ])(
    "damaged progress (%s) is never read for or rewritten, and shows the fixed text",
    async (_name, edit) => {
      const f = fixture();
      const id = await create(f.id, "continuous");
      const progress = JSON.parse(raw(id).progress_json) as Record<
        string,
        unknown
      >;
      edit(progress);
      const saved = JSON.stringify(progress);
      getDb()
        .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
        .run(saved, id);
      closeDb();
      thread().push(msg("c"));
      await next();
      expect(checks()).toEqual([]);
      expect(raw(id).progress_json).toBe(saved);
      expect(watchStore.summary(id)?.checkError).toBe(
        GMAIL_WATCH_TEXTS.progress,
      );
      expect(f.driver.promptTexts).toEqual([]);
    },
  );
});

describe("owed matches and delivery", () => {
  /** A Continuous Watch owing message C while its archived target waits. */
  async function owedWhileArchived(sessionId: string): Promise<string> {
    const id = await create(sessionId, "continuous");
    sessionStore.setArchived(sessionId, true);
    thread().push(msg("c"));
    await next();
    sessionStore.setArchived(sessionId, false);
    expect(row(id).progress.delivery?.state).toBe("pending");
    gmailFake.calls = [];
    return id;
  }

  it("an owed Watch reads nothing until its match settles, and its frozen evidence is what it delivers", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    sessionStore.setArchived(f.id, true);
    const frozen = JSON.parse(raw(id).progress_json) as Record<string, unknown>;
    expect(frozen.gmailOwed).toEqual({
      batchId: matchOf(id)!.id,
      matchedAtMs: now,
      count: 1,
      ids: ["msg-c"],
      threadId: THREAD,
      frequency: "continuous",
      binding: ME,
      sessionId: f.id,
    });
    thread().push(msg("d"));
    await next();
    expect(gmailFake.calls).toEqual([]);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(gmailFake.calls.map((call) => [call.op, call.expected])).toEqual([
      ["identify", ME],
    ]);
    expect(f.driver.promptTexts[0]).toContain('"totalMatches":1');
    await next([id]);
    expect(matchOf(id)?.count).toBe(1);
    expect(f.driver.promptTexts).toHaveLength(2);
  });

  it("control: an unchanged Watch is delivered with the identity proof alone", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id));
    expect(gmailFake.calls).toEqual([
      { op: "identify", expected: ME, hasDemand: true, hasSignal: true },
    ]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("another account at delivery leaves the batch owed, unsent, its evidence frozen", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    gmailFake.binding = gmailBinding("other");
    await f.scheduler.wake(f.id);
    await until(() => gmailFake.calls.length > 0);
    await settleQueued();
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery?.state).toBe("pending");
    expect(JSON.parse(raw(id).progress_json)).toHaveProperty("gmailOwed");
    // The fixed reason, never the account; the binding is never replaced.
    expect(row(id).progress.delivery?.detail).toBe(
      new GmailWatchError("identity_changed").message,
    );
    expect(row(id).definition.authority).toEqual(ME);
  });

  /** Rewrite a Watch's saved definition and progress, as a restore would. */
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
    const progress = JSON.parse(stored.progress_json) as Record<
      string,
      unknown
    >;
    edit(definition, progress);
    getDb()
      .prepare(
        "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(definition), JSON.stringify(progress), id);
  }

  it.each<[string, (id: string, other: string) => void, "kept" | "held"]>([
    [
      "moved to another session",
      (id, other) =>
        void getDb()
          .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
          .run(other, id),
      "kept",
    ],
    [
      "given other frozen evidence under the same batch and revision",
      (id) =>
        rewrite(id, (_d, p) => {
          (p.gmailOwed as Record<string, unknown>).ids = ["msg-a"];
        }),
      "kept",
    ],
    [
      "given a larger count under the same batch and revision",
      (id) =>
        rewrite(id, (_d, p) => {
          (p.gmailOwed as Record<string, unknown>).count = 2;
          (p.gmailOwed as Record<string, unknown>).ids = ["msg-a", "msg-c"];
          (p.lastMatch as Record<string, unknown>).count = 2;
        }),
      "kept",
    ],
    [
      "bound to another session",
      (id, other) => rewrite(id, (_d, p) => void (p.gmailSessionId = other)),
      "kept",
    ],
    [
      "given another sender",
      (id) =>
        rewrite(
          id,
          (d) =>
            void ((d.source as Record<string, unknown>).senderEmail = SENDER),
        ),
      "kept",
    ],
    [
      "given another account binding",
      (id) => rewrite(id, (d) => void (d.authority = gmailBinding("other"))),
      "kept",
    ],
    ["paused", (id) => pause(id), "held"],
    ["renamed", (id) => rewrite(id, (d) => void (d.name = "New")), "kept"],
  ])(
    "a Watch %s during its delivery proof gets no turn from it",
    async (_name, change, outcome) => {
      const f = fixture();
      const other = fixture();
      const id = await owedWhileArchived(f.id);
      let changed: ReturnType<typeof watchStore.get>;
      gmailFake.during = (call) => {
        if (call.op !== "identify" || changed) return;
        change(id, other.id);
        changed = watchStore.get(id);
      };
      await f.scheduler.wake(f.id);
      await until(() => changed !== undefined);
      await settleQueued();
      expect(gmailFake.calls.map((call) => call.op)).toEqual(["identify"]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(other.driver.promptTexts).toEqual([]);
      if (outcome === "kept") expect(watchStore.get(id)).toEqual(changed);
      else expect(row(id).progress.delivery?.state).toBe("pending");
    },
  );

  it("a match not yet admitted at a crash is delivered exactly once after restart, proving only the account", async () => {
    const f = fixture();
    const id = await create(f.id, "once");
    sessionStore.setArchived(f.id, true);
    thread().push(msg("c"));
    await next();
    const pending = row(id);
    watchStore.save(pending, {
      ...pending,
      progress: {
        ...pending.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    expect(row(id).progress.delivery?.state).toBe("pending");
    expect(JSON.parse(raw(id).progress_json)).toHaveProperty("gmailOwed");
    sessionStore.setArchived(f.id, false);
    gmailFake.calls = [];
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(gmailFake.calls.map((call) => call.op)).toEqual(["identify"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
  });

  it.each([
    ["present", "once", "completed", "interrupted"],
    ["unknown", "once", "completed", "uncertain"],
    ["absent", "once", "active", "pending"],
    ["present", "continuous", "active", "interrupted"],
    ["unknown", "continuous", "active", "uncertain"],
    ["absent", "continuous", "active", "pending"],
  ] as const)(
    "a delivering match with %s admission evidence on a %s Watch settles %s/%s and is never replayed",
    async (evidence, frequency, state, delivery) => {
      const session = plainSession();
      const id = await create(session, frequency);
      sessionStore.setArchived(session, true);
      thread().push(msg("c"));
      await next();
      const pending = row(id);
      watchStore.save(pending, {
        ...pending,
        progress: {
          ...pending.progress,
          delivery: { state: "delivering", atMs: now },
        },
      });
      const keys: string[] = [];
      recoverWatchDeliveries((_session, key) => {
        keys.push(key);
        return evidence;
      });
      expect(keys).toEqual([`watch:${matchOf(id)!.id}`]);
      expect(row(id).state).toBe(state);
      expect(row(id).progress.delivery?.state).toBe(delivery);
      if (delivery !== "pending")
        expect(row(id).progress.delivery?.detail).toBe(
          WATCH_DELIVERY_REASONS[delivery],
        );
      expect(history(id)[0]?.delivery?.state).toBe(delivery);
      expect(
        Object.hasOwn(JSON.parse(raw(id).progress_json) as object, "gmailOwed"),
      ).toBe(delivery === "pending");
    },
  );

  it("an owed match that expires drops its frozen evidence and its history records the expiry", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    sessionStore.setArchived(f.id, true);
    rewrite(id, (d) => void (d.expiresAtMs = now + 1));
    await next();
    expect(watchStore.summary(id)?.state).toBe("expired");
    expect(JSON.parse(raw(id).progress_json)).not.toHaveProperty("gmailOwed");
    expect(history(id)[0]?.delivery?.state).not.toBe("pending");
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await settleQueued();
    expect(f.driver.promptTexts).toEqual([]);
  });

  it("repeated wakes deliver an owed match once", async () => {
    const f = fixture();
    const id = await owedWhileArchived(f.id);
    await Promise.all([
      f.scheduler.wake(f.id),
      f.scheduler.wake(f.id),
      f.scheduler.wake(f.id),
    ]);
    await until(() => !owed(id));
    await f.scheduler.wake(f.id);
    await settleQueued();
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(history(id)).toHaveLength(1);
  });
});
