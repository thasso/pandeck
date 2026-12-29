/**
 * A Gmail thread reply Watch belongs to the session it was created for
 * (`docs/watches.md`): its saved progress names that session, and only while
 * the row names the same one is it anybody's. A restore that leaves them
 * apart can't say which is right, so neither session is looked up, shown the
 * Watch or its settings, or able to change it: it is no member of any list,
 * and every byte of it stays as stored. Damage beside an intact binding is
 * still the owner's to see, pause and remove. Temporary SQLite, the real
 * connection, hub, approvals, tools and poller; a synthetic reader
 * (`test/gmailWatchFake.ts`) that must never be asked.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGmailTarget.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ServerMessage } from "@assistant/shared";
import type { WatchCommand } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchStore,
} from "../db/watchStore.ts";
import { setDeliveryWake } from "../deliveryWake.ts";
import { hub } from "../hub.ts";
import {
  approvalsForSession,
  resolveApproval,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import {
  SESSION_AUTO_ARCHIVE_AFTER_MS,
  sweepSettledSessionArchive,
} from "../sessionRetention.ts";
import { createStateTopic } from "../stateTopicKernel.ts";
import {
  gmailBinding,
  gmailFake,
  resetGmailFake,
} from "../test/gmailWatchFake.ts";
import { watchTools } from "../tools/watchTools.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import { resetGmailWatchCooldowns } from "./watchGmailPolling.ts";
import { GMAIL_WATCH_TEXTS } from "./watchGmailState.ts";
import { makeWatchPoller } from "./watchPolling.ts";
import { watchStateTopic } from "./watchTopic.ts";

vi.mock("./watchGmail.ts", async () =>
  (await import("../test/gmailWatchFake.ts")).gmailWatchMock(),
);

const [read, manage] = watchTools;
const THREAD = "18c2f0a1b2c3d4e5";
const SENDER = "qa.lead+watch@example.com";
const GONE = "This Watch no longer exists.";

const sessions: string[] = [];
/** The session every Watch here was created for, and an unrelated one. */
let owner: string;
let other: string;
let viewing: string;
let connection: Connection;
let sent: ServerMessage[];

function session(): string {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "Gmail session",
    messageCount: 1,
  });
  sessions.push(id);
  return id;
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGmailWatchCooldowns();
  resetGmailFake(gmailBinding("me"));
  gmailFake.threads.set(THREAD, [{ id: "m-a" }, { id: "m-b", from: SENDER }]);
  setDeliveryWake(() => {});
  owner = session();
  other = session();
  viewing = owner;
  sent = [];
  connection = new Connection({
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0]);
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => viewing);
  hub.register(connection);
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
});

afterEach(() => {
  hub.unregister(connection);
  connection.dispose();
  setApprovalBroadcastForTests(null);
  setDeliveryWake(undefined);
  resetGmailWatchCooldowns();
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  vi.restoreAllMocks();
});

async function change(command: WatchCommand): Promise<string> {
  const requestId = randomUUID();
  sent = [];
  await connection.handle({ type: "changeWatch", requestId, command });
  const error = sent.find((message) => message.type === "error");
  return error?.type === "error" ? error.message : "";
}

async function create(sessionId = owner): Promise<string> {
  viewing = sessionId;
  const before = new Set(watchStore.all().map(({ id }) => id));
  expect(
    await change({
      kind: "create",
      source: "gmailThreadReply",
      sessionId,
      name: "QA reply",
      threadId: THREAD,
      senderEmail: SENDER,
      prompt: "PRIVATE PROMPT",
      frequency: "continuous",
    }),
  ).toBe("");
  viewing = owner;
  gmailFake.calls = [];
  return watchStore.all().find(({ id }) => !before.has(id))!.id;
}

const poll = (now: number) =>
  makeWatchPoller({ now: () => now }).tick(new AbortController().signal);

/** Owed while its session is archived, so nothing is delivered. */
async function owe(id: string): Promise<void> {
  const { sessionId } = watchStore.get(id)!;
  sessionStore.setArchived(sessionId, true);
  gmailFake.threads.get(THREAD)!.push({ id: "m-c", from: SENDER });
  await poll(Date.now() + WATCH_INTERVAL_MS);
  sessionStore.setArchived(sessionId, false);
  expect(watchStore.get(id)!.progress.delivery?.state).toBe("pending");
  gmailFake.calls = [];
}

type Saved = {
  session_id: string;
  definition: Record<string, unknown>;
  progress: Record<string, unknown>;
};

/** Rewrites one row outside the app, as a restored backup would. */
function restore(id: string, edit: (saved: Saved) => void): void {
  const row = getDb()
    .prepare("SELECT * FROM session_watches WHERE id = ?")
    .get(id) as Record<string, string>;
  const saved: Saved = {
    session_id: row.session_id!,
    definition: JSON.parse(row.definition_json!) as Record<string, unknown>,
    progress: JSON.parse(row.progress_json!) as Record<string, unknown>,
  };
  edit(saved);
  getDb()
    .prepare(
      "UPDATE session_watches SET session_id = ?, definition_json = ?, progress_json = ? WHERE id = ?",
    )
    .run(
      saved.session_id,
      JSON.stringify(saved.definition),
      JSON.stringify(saved.progress),
      id,
    );
  closeDb();
}

const stored = (id: string) => ({
  row: getDb().prepare("SELECT * FROM session_watches WHERE id = ?").get(id),
  history: getDb()
    .prepare("SELECT * FROM session_watch_history WHERE watch_id = ?")
    .all(id),
});

/** Every session a target lookup named since: the hub's list or the store. */
function watchLookups() {
  const list = vi.spyOn(hub, "listSessions");
  const get = vi.spyOn(sessionStore, "get");
  return () => [
    ...list.mock.calls.flatMap(([options]) => [...(options?.onlyIds ?? [])]),
    ...get.mock.calls.map(([id]) => id),
  ];
}

const ctx = (sessionId: string) => ({
  toolCallId: `gmail-target-${randomUUID()}`,
  session: {
    sessionId,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
});

/** Every way a restore leaves the row and its original session apart. */
const APART: Array<[string, (saved: Saved) => void]> = [
  ["its row names another session", (s) => void (s.session_id = other)],
  [
    "its binding names another session",
    (s) => void (s.progress.gmailSessionId = other),
  ],
  ["its binding is lost", (s) => void delete s.progress.gmailSessionId],
  ["its binding is malformed", (s) => void (s.progress.gmailSessionId = [])],
  [
    "its row names another session and its source is lost",
    (s) => {
      s.session_id = other;
      delete s.definition.source;
    },
  ],
  [
    "its row names another session and its source names another kind",
    (s) => {
      s.session_id = other;
      s.definition.source = {
        kind: "jiraComment",
        site: "fake.atlassian.net",
        issueId: "42",
        issueKey: "TEST-42",
      };
    },
  ],
  [
    "only its owed evidence still names the original session",
    (s) => {
      s.session_id = other;
      s.progress.gmailSessionId = other;
    },
  ],
];

describe.each(APART)("a Gmail Watch when %s", (_name, apart) => {
  let id: string;
  let sibling: string;
  let before: ReturnType<typeof stored>;

  beforeEach(async () => {
    id = await create();
    await owe(id);
    sibling = await create(other);
    restore(id, apart);
    before = stored(id);
  });

  it("is no member of the topic: list, summary, digest and events agree, and its sibling stays", () => {
    expect(before.history).toHaveLength(1);
    expect(watchStore.list().map((watch) => watch.id)).toEqual([sibling]);
    expect(watchStore.summary(id)).toBeUndefined();
    expect(watchStore.detail(id)).toBeNull();
    expect(watchStore.digest().map((entry) => entry.id)).toEqual([sibling]);
    const { revision } = before.row as { revision: number };
    expect(watchStore.revisionsFor([id])).toEqual(
      new Map([[id, { revision, live: false }]]),
    );
    const topic = createStateTopic(watchStateTopic);
    expect(topic.items([id])).toEqual([{ kind: "delete", id, revision }]);
    expect(watchStore.activeUnexpiredCount(Date.now())).toBe(1);
  });

  it("shows and changes nothing for a person, who looks up neither session", async () => {
    const lookups = watchLookups();
    await connection.handle({ type: "getWatchDetail", id, requestId: "one" });
    expect(
      sent.filter((message) => message.type === "watchDetail"),
    ).toMatchObject([{ id, detail: null }]);
    const { version } = watchStore.get(id)!;
    const commands: WatchCommand[] = [
      { kind: "setPaused", id, paused: true },
      { kind: "setPaused", id, paused: false },
      { kind: "update", id, version, edit: { name: "Mine" } },
      { kind: "delete", id },
    ];
    for (const command of commands) expect(await change(command)).toBe(GONE);
    expect(lookups()).not.toContain(other);
    expect(lookups()).not.toContain(owner);
    expect(stored(id)).toEqual(before);
    expect(gmailFake.calls).toEqual([]);
  });

  it("is not found by any agent, listed or counted for either session, and gets no card", async () => {
    const lookups = watchLookups();
    await expect(read!.execute({ id }, ctx(owner))).rejects.toThrow(
      "Watch not found",
    );
    const { version } = watchStore.get(id)!;
    for (const operation of ["pause", "resume", "delete"])
      await expect(
        manage!.execute({ request: { operation, id, version } }, ctx(owner)),
      ).rejects.toThrow("Watch not found");
    expect(lookups()).not.toContain(other);
    expect(approvalsForSession(owner)).toEqual([]);
    for (const [target, expected] of [
      [owner, []],
      [other, [{ id: sibling }]],
    ] as const) {
      const listed = await read!.execute({}, ctx(target));
      expect(listed.details).toMatchObject({
        count: expected.length,
        truncated: false,
        watches: expected,
      });
    }
    expect(stored(id)).toEqual(before);
  });

  it("is passed over by maintenance, checks, expiry and recovery, looking up neither session", async () => {
    restore(id, (s) => {
      s.definition.expiresAtMs = Date.now() + 1;
      (s.progress.delivery as { state: string }).state = "delivering";
    });
    const kept = stored(id);
    const sessionsFound: string[] = [];
    recoverWatchDeliveries((target) => {
      sessionsFound.push(target);
      return "absent";
    });
    sessionStore.remove(other);
    // Its session gone, the sibling goes too; this one names it only by row.
    await poll(Date.now() + WATCH_INTERVAL_MS);
    expect(sessionsFound).toEqual([]);
    expect(watchStore.get(sibling)).toBeUndefined();
    expect(gmailFake.calls).toEqual([]);
    expect(stored(id)).toEqual(kept);
  });

  it("outlives the deletion of either session, which still takes that session's own", () => {
    watchStore.removeForSession(other);
    watchStore.removeForSession(owner);
    expect(watchStore.remove(id, other)).toBe(false);
    expect(watchStore.remove(id, owner)).toBe(false);
    expect(watchStore.get(sibling)).toBeUndefined();
    expect(stored(id)).toEqual(before);
  });
});

it("a card issued before the row moved changes nothing and never looks the new session up", async () => {
  const id = await create();
  const { version } = watchStore.get(id)!;
  await manage!.execute(
    { request: { operation: "delete", id, version } },
    ctx(owner),
  );
  const card = approvalsForSession(owner).at(-1)!;
  restore(id, (s) => void (s.session_id = other));
  const before = stored(id);
  const lookups = watchLookups();
  const result = await resolveApproval(card.id, "approved", undefined, {
    forSession: false,
  });
  expect(result.card.status).toBe("failed");
  expect(lookups()).not.toContain(other);
  expect(stored(id)).toEqual(before);
});

it("a row under another session doesn't use up that session's limit, but still counts toward the total", async () => {
  const id = await create();
  restore(id, (s) => void (s.session_id = other));
  const copy = getDb().prepare(
    `INSERT INTO session_watches(id, session_id, state, next_check_at_ms, definition_json, progress_json)
     SELECT ?, session_id, state, next_check_at_ms, definition_json, progress_json FROM session_watches WHERE id = ?`,
  );
  for (let n = 1; n < 20; n++) copy.run(randomUUID(), id);
  const own = await create(other);
  expect(watchStore.list().map((watch) => watch.id)).toEqual([own]);
  for (let n = 21; n < 200; n++) copy.run(randomUUID(), id);
  viewing = other;
  expect(
    await change({
      kind: "create",
      source: "gmailThreadReply",
      sessionId: other,
      name: "One too many",
      threadId: THREAD,
      prompt: "Look.",
      frequency: "once",
    }),
  ).toContain("Watch limit reached");
});

it("a row under another session doesn't keep that session from being archived; a Watch of its own does", async () => {
  const now = Date.now();
  const settledAt = now - SESSION_AUTO_ARCHIVE_AFTER_MS - 86_400_000;
  const id = await create();
  for (const target of [owner, other]) {
    sessionStore.upsert({
      id: target,
      harness: "pi",
      agentType: "developer",
      title: "Settled",
      messageCount: 1,
      updatedAt: settledAt - 86_400_000,
    });
    sessionStore.setSettled(target, true, settledAt);
  }
  const mine = await create(other);
  viewing = "none";
  expect(await sweepSettledSessionArchive(now)).not.toContain(other);
  watchStore.remove(mine, other);
  restore(id, (s) => void (s.session_id = other));
  expect(await sweepSettledSessionArchive(now)).toContain(other);
});

it("a Watch put back under its original session is whole again", async () => {
  const id = await create();
  restore(id, (s) => void (s.session_id = other));
  await poll(Date.now() + WATCH_INTERVAL_MS);
  restore(id, (s) => void (s.session_id = owner));
  gmailFake.threads.get(THREAD)!.push({ id: "m-c", from: SENDER });
  await poll(Date.now() + 2 * WATCH_INTERVAL_MS);
  expect(watchStore.summary(id)).toMatchObject({
    sessionId: owner,
    state: "active",
    lastMatch: { count: 1 },
  });
});

describe("control: damage beside an intact binding", () => {
  /** Damaged, but its binding still names exactly the row's session. */
  async function damaged(): Promise<string> {
    const id = await create();
    restore(id, (s) => {
      s.progress.cursor = { gmailSeen: ["m-b", "m-a"] };
    });
    return id;
  }

  it("shows its owner the fixed text and can be paused, then removed, rewriting no progress", async () => {
    const id = await damaged();
    const saved = watchStore.get(id)!.progress;
    expect(watchStore.summary(id)).toMatchObject({
      sessionId: owner,
      checkError: GMAIL_WATCH_TEXTS.progress,
    });
    expect(await change({ kind: "setPaused", id, paused: true })).toBe("");
    const row = watchStore.get(id)!;
    expect(isGmailWatch(row) && row.state).toBe("paused");
    expect(row.progress).toEqual(saved);
    expect(await change({ kind: "delete", id })).toBe("");
    expect(watchStore.get(id)).toBeUndefined();
  });

  it("goes with its session, by its deletion or by the next sweep", async () => {
    const first = await damaged();
    const second = await damaged();
    watchStore.removeForSession(owner);
    expect(watchStore.get(first)).toBeUndefined();
    expect(watchStore.get(second)).toBeUndefined();
    const third = await damaged();
    sessionStore.remove(owner);
    await poll(Date.now());
    expect(watchStore.get(third)).toBeUndefined();
  });
});
