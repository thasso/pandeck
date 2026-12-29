/**
 * Creating and managing a Gmail thread reply Watch (`docs/watches.md`): one
 * exact thread on the connected Google account and an optional single
 * sender, refused rather than corrected before any read; by hand on the open
 * session's own connection, and by an agent through a card that pins the
 * account binding. Setup proves the account, reads the thread's message IDs
 * without From, and saves only the baseline: messages already there never
 * prompt. A proposal reads the same and owes nothing; execution proves the
 * reviewed binding again and keeps the reviewed settings through every read.
 * The sender appears only in settings and the card; summaries, lists and
 * agent lists show the thread alone. A synthetic reader stands in for
 * `watchGmail.ts` (`test/gmailWatchFake.ts`); no Google settings, vault,
 * gateway or HTTP.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGmailCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchStore,
} from "../db/watchStore.ts";
import { setDeliveryWake } from "../deliveryWake.ts";
import { normalizeGmailWatchSender } from "../gmailWatchContract.ts";
import { GmailWatchError } from "../gmailWatchRead.ts";
import { hub } from "../hub.ts";
import {
  approvalForId,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  revokeApprovalGrant,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import {
  gmailBinding,
  gmailFake,
  resetGmailFake,
  type FakeGmailCall,
} from "../test/gmailWatchFake.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import { gmailWatchSender } from "@assistant/shared/watches";
import { changeWatch } from "./watchCommands.ts";
import { GMAIL_WATCH_TEXTS } from "./watchGmailState.ts";

vi.mock("./watchGmail.ts", async () =>
  (await import("../test/gmailWatchFake.ts")).gmailWatchMock(),
);

const [read, manage] = watchTools;
const THREAD = "18c2f0a1b2c3d4e5";
const SENDER = "qa.lead+watch@example.com";
const ME = gmailBinding("me");

/** What no summary, list, card or read may show of a Gmail Watch. */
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
  ],
  texts: [ME.digest, "m-a", "m-b", "m-c"],
};
/** Settings surfaces may show the sender; lists and summaries never do. */
const LISTED = { ...PRIVATE, texts: [...PRIVATE.texts, SENDER] };

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let wakes: string[];

const fields = {
  kind: "create",
  source: "gmailThreadReply",
  name: "  QA   reply ",
  threadId: THREAD,
  prompt: "Answer QA.",
  frequency: "continuous",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "gmailThreadReply",
  name: "QA reply",
  threadId: THREAD,
  senderEmail: SENDER,
  prompt: "Answer QA.",
  frequency: "continuous",
} as const;

const SOURCE = { kind: "gmailThreadReply", threadId: THREAD } as const;
const DEFINITION = {
  name: "QA reply",
  source: SOURCE,
  reaction: { kind: "promptSession", prompt: "Answer QA." },
  frequency: "continuous",
  authority: ME,
};

/** The reads a create makes: the account, then the thread without From. */
const SETUP = (expected?: typeof ME): FakeGmailCall[] => [
  {
    op: "identify",
    ...(expected ? { expected } : {}),
    hasDemand: true,
    hasSignal: true,
  },
  {
    op: "check",
    expected: ME,
    thread: { threadId: THREAD },
    hasDemand: true,
    hasSignal: true,
  },
];

function session() {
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

function socket(out: ServerMessage[]) {
  return {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => out.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0];
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGmailFake(ME);
  gmailFake.threads.set(THREAD, [
    { id: "m-b", from: SENDER },
    { id: "m-a", from: "other@example.com" },
    { id: "m-c", excluded: true },
  ]);
  wakes = [];
  setDeliveryWake((sessionId) => void wakes.push(sessionId));
  caller = session();
  sent = [];
  connection = new Connection(socket(sent));
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => caller);
  vi.spyOn(connection, "wantsTopic").mockImplementation(
    (topic) => topic === "watches",
  );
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
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  vi.restoreAllMocks();
});

async function create(
  command: Record<string, unknown> = {},
  requestId = "create",
) {
  await connection.handle({
    type: "changeWatch",
    requestId,
    command: { ...fields, sessionId: caller, ...command },
  });
  return sent.find(
    (msg) => msg.type === "error" && msg.requestId === requestId,
  );
}

const ctx = () => ({
  toolCallId: "gmail-watch-call",
  session: {
    sessionId: caller,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
});

async function propose(request: Record<string, unknown> = TOOL_CREATE) {
  await manage!.execute({ request }, ctx());
  const card = approvalsForSession(caller).at(-1)!;
  expect(card.body.kind).toBe("watchChange");
  return card;
}

const approve = (card: ApprovalCard) =>
  resolveApproval(card.id, "approved", undefined, { forSession: false });

function only() {
  const rows = watchStore.forSession(caller);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  if (!isGmailWatch(row)) throw new Error("Expected a Gmail Watch");
  return row;
}

const text = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? "").join("\n");

it("a direct create proves the account, reads every message ID without From and saves only the baseline: nothing owed, no history, no wake", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(gmailFake.calls).toEqual(SETUP());
  const row = only();
  expect(row.definition).toEqual(DEFINITION);
  // Every visible ID, excluded mail included, sorted: nothing here counts.
  expect(row.progress.cursor).toEqual({ gmailSeen: ["m-a", "m-b", "m-c"] });
  expect(row.progress.gmailSessionId).toBe(caller);
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(row.progress.gmailOwed).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(wakes).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(before + WATCH_INTERVAL_MS);
  expect(watchStore.summary(row.id)).toMatchObject({
    frequency: "continuous",
    source: SOURCE,
  });
  expect(watchStore.detail(row.id)!.source).toEqual(SOURCE);
  expectNoPrivateValues(
    [
      watchStore.summary(row.id),
      watchStore.list(),
      watchStore.detail(row.id),
      sent,
    ],
    LISTED,
  );
});

it("a sender is saved canonical, shown in settings only, and setup still reads without From", async () => {
  expect(
    await create({ senderEmail: "  QA.Lead+Watch@Example.COM " }),
  ).toBeUndefined();
  expect(gmailFake.calls).toEqual(SETUP());
  const row = only();
  expect(row.definition.source).toEqual({ ...SOURCE, senderEmail: SENDER });
  expect(watchStore.detail(row.id)!.source).toEqual({
    ...SOURCE,
    senderEmail: SENDER,
  });
  // Summaries and lists carry the thread alone.
  expect(watchStore.summary(row.id)!.source).toEqual(SOURCE);
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list()],
    LISTED,
  );
  expectNoPrivateValues([watchStore.detail(row.id)], PRIVATE);
});

it("an empty thread is never a create: Gmail can't find it", async () => {
  gmailFake.threads.delete(THREAD);
  const error = await create();
  expect(error).toMatchObject({
    message: new GmailWatchError("not_found").message,
  });
  expect(watchStore.list()).toEqual([]);
  // Nor is an answer without a message: a thread always has one.
  gmailFake.threads.set(THREAD, []);
  expect(await create({}, "none")).toMatchObject({
    message: new GmailWatchError("invalid_answer").message,
  });
  expect(watchStore.list()).toEqual([]);
});

it("a thread already past 1,000 messages is refused at setup; exactly 1,000 is a baseline", async () => {
  const ids = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `x${String(i).padStart(4, "0")}`,
    }));
  gmailFake.threads.set(THREAD, ids(1001));
  expect(await create()).toMatchObject({ message: GMAIL_WATCH_TEXTS.overflow });
  expect(watchStore.list()).toEqual([]);
  gmailFake.threads.set(THREAD, ids(1000));
  expect(await create({}, "again")).toBeUndefined();
  const seen = (only().progress.cursor as { gmailSeen: string[] }).gmailSeen;
  expect(seen).toHaveLength(1000);
});

it.each([
  [
    "a Gmail link",
    { threadId: `https://mail.google.com/mail/u/0/#inbox/${THREAD}` },
  ],
  ["a search", { threadId: "in:inbox from:qa@example.com" }],
  ["an inner space", { threadId: "18c2 f0a1" }],
  ["a control character", { threadId: `${THREAD}\n` }],
  ["overlength padding", { threadId: `${" ".repeat(250)}${THREAD}` }],
  ["a display name sender", { senderEmail: `QA <${SENDER}>` }],
  ["two senders", { senderEmail: `${SENDER}, a@b.co` }],
  ["a sender without a domain", { senderEmail: "qa@localhost" }],
  ["a control character in the sender", { senderEmail: `${SENDER}\r` }],
  ["an empty sender", { senderEmail: "" }],
  ["a numeric thread", { threadId: 18 }],
  ["a foreign key", { repo: "acme/web" }],
  ["a recipient filter", { recipientEmail: SENDER }],
])("refuses %s before any read", async (_name, patch) => {
  expect(await create(patch)).toBeDefined();
  expect(gmailFake.calls).toEqual([]);
  expect(watchStore.list()).toEqual([]);
});

it("the client validator keeps raw controls and overlength input for the runtime to refuse, never trimming it", () => {
  const message = (command: Record<string, unknown>) => ({
    type: "changeWatch",
    requestId: "r",
    command: { ...fields, sessionId: caller, ...command },
  });
  expect(validateClientMessage(message({})).ok).toBe(true);
  const raw = message({ threadId: ` ${THREAD}\t`, senderEmail: ` ${SENDER}` });
  const padded = validateClientMessage(raw);
  expect(padded).toEqual({ ok: true, msg: raw });
  expect(raw.command).toMatchObject({
    threadId: ` ${THREAD}\t`,
    senderEmail: ` ${SENDER}`,
  });
  // Past the wire bounds, or another type, never reaches the runtime.
  for (const patch of [
    { threadId: "a".repeat(257) },
    { senderEmail: "a".repeat(321) },
    { threadId: 1 },
    { senderEmail: null },
    { repo: "acme/web" },
  ])
    expect(validateClientMessage(message(patch)).ok).toBe(false);
});

it("the shared sender rule is the server's, on every accepted and refused form", () => {
  for (const value of [
    SENDER,
    "  A@B.CO ",
    "a@b",
    "a..b@c.co",
    "ä@b.co",
    "QA <a@b.co>",
    `${"l".repeat(64)}@example.com`,
    `${"l".repeat(65)}@example.com`,
    "a@-b.co",
    "\ta@b.co",
    "a@b.co\u0085",
    `a@${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(60)}`,
    `a@${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(61)}`,
  ])
    expect([value, gmailWatchSender(value)]).toEqual([
      value,
      normalizeGmailWatchSender(value),
    ]);
});

it.each([
  [
    "not connected",
    (): void => {
      gmailFake.binding = undefined;
    },
    "not_connected",
  ],
  [
    "rate limited",
    (): void => {
      gmailFake.fail = () => new GmailWatchError("rate_limited", 30);
    },
    "rate_limited",
  ],
  [
    "an unknown failure",
    (): void => {
      gmailFake.fail = () =>
        Object.assign(new Error("PRIVATE-UPSTREAM-TEXT"), {
          code: "x",
        }) as unknown as GmailWatchError;
    },
    "unavailable",
  ],
] as const)(
  "a create that is %s writes nothing and shows only the fixed text",
  async (_name, change, code) => {
    change();
    const error = await create();
    expect(error).toMatchObject({
      message: new GmailWatchError(code).message,
    });
    expect(JSON.stringify(sent)).not.toContain("PRIVATE-UPSTREAM-TEXT");
    expect(watchStore.list()).toEqual([]);
  },
);

it("the published watch_manage schema refuses what the runtime refuses at its bounds", () => {
  const schema = manage!.parameters;
  const ok = (request: Record<string, unknown>) =>
    Value.Check(schema, { request });
  expect(ok(TOOL_CREATE)).toBe(true);
  const { senderEmail: _drop, ...noSender } = TOOL_CREATE;
  expect(ok(noSender)).toBe(true);
  expect(ok({ ...TOOL_CREATE, threadId: "a".repeat(257) })).toBe(false);
  expect(ok({ ...TOOL_CREATE, senderEmail: "a".repeat(321) })).toBe(false);
  expect(ok({ ...TOOL_CREATE, start: "now" })).toBe(false);
  expect(ok({ ...TOOL_CREATE, recipientEmail: SENDER })).toBe(false);
});

it("a proposal reads what setup reads and owes nothing; execution proves the reviewed account and its baseline is what it saw then", async () => {
  const card = await propose();
  expect(gmailFake.calls).toEqual(SETUP());
  expect(card.body).toMatchObject({
    operation: "create",
    settings: {
      frequency: "continuous",
      source: { ...SOURCE, senderEmail: SENDER },
    },
  });
  // The card shows the exact sender, never the binding or any message.
  expectNoPrivateValues(card.body, PRIVATE);
  expect(watchStore.list()).toEqual([]);
  gmailFake.threads.get(THREAD)!.push({ id: "m-d", from: SENDER });
  gmailFake.calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(gmailFake.calls).toEqual(SETUP(ME));
  const row = only();
  expect(row.definition).toEqual({
    ...DEFINITION,
    source: { ...SOURCE, senderEmail: SENDER },
  });
  expect(row.progress.cursor).toEqual({
    gmailSeen: ["m-a", "m-b", "m-c", "m-d"],
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(wakes).toEqual([]);
});

it.each([
  ["another account", () => void (gmailFake.binding = gmailBinding("other"))],
  [
    "the same account through the gateway",
    () => void (gmailFake.binding = gmailBinding("me", "gateway")),
  ],
  ["a disconnected account", () => void (gmailFake.binding = undefined)],
  ["a deleted thread", () => void gmailFake.threads.delete(THREAD)],
])(
  "refuses execution after %s, with no Watch written",
  async (_name, change) => {
    const card = await propose();
    change();
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(ME.digest);
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

/** Rewrite a pending card's private server context, then reopen the DB. */
function restore(
  card: ApprovalCard,
  edit: (binding: Record<string, unknown>) => void,
) {
  const stored = approvalStore.get(card.id)!;
  edit(stored.context.createBinding as Record<string, unknown>);
  approvalStore.update(stored);
  closeDb();
}

it.each<[string, (binding: Record<string, unknown>) => void]>([
  ["a missing authority", (b) => void delete b.authority],
  [
    "another account's binding",
    (b) => void (b.authority = gmailBinding("other")),
  ],
  [
    "an extra binding key",
    (b) => void ((b.authority as Record<string, unknown>).email = "x"),
  ],
  [
    "another thread in its source",
    (b) => void ((b.source as Record<string, unknown>).threadId = "other"),
  ],
  [
    "a dropped sender",
    (b) => void delete (b.source as Record<string, unknown>).senderEmail,
  ],
  ["an extra key", (b) => void (b.cursor = { gmailSeen: [] })],
])(
  "refuses a restored create with %s, reading no thread and writing nothing",
  async (_name, edit) => {
    const card = await propose();
    restore(card, edit);
    gmailFake.calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(gmailFake.calls.filter((call) => call.op === "check")).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it("a session grant executes the create with the same reads", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  gmailFake.calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(gmailFake.calls).toEqual(SETUP(ME));
});

const CUTS = [
  ["the account proof", "identify"],
  ["the thread read", "check"],
] as const;

it.each(CUTS)(
  "a granted create whose grant is revoked during %s reads nothing after it and writes nothing",
  async (_name, op) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    gmailFake.calls = [];
    gmailFake.during = (call) => {
      if (call.op === op) revokeApprovalGrant(caller, "watch:create");
    };
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("revoked"),
    });
    expect(gmailFake.calls.at(-1)?.op).toBe(op);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

/** The card's stored record, replaced as another writer or a restore could. */
function replaceCard(
  card: ApprovalCard,
  edit: (stored: {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
    binding: Record<string, unknown> & { source: Record<string, unknown> };
  }) => void,
) {
  const stored = approvalStore.get(card.id)!;
  const body = stored.card.body as unknown as {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
  };
  edit({
    settings: body.settings,
    binding: stored.context.createBinding as Record<string, unknown> & {
      source: Record<string, unknown>;
    },
  });
  approvalStore.update(stored);
}

type Replacement = Parameters<Parameters<typeof replaceCard>[1]>[0];
const CARD_REPLACEMENTS = [
  [
    "another thread on the card and its binding",
    (r: Replacement) => {
      r.settings.source.threadId = "other";
      r.binding.source.threadId = "other";
    },
  ],
  [
    "another sender on the card and its binding",
    (r: Replacement) => {
      r.settings.source.senderEmail = "else@example.com";
      r.binding.source.senderEmail = "else@example.com";
    },
  ],
  [
    "its private binding swapped",
    (r: Replacement) => void (r.binding.authority = gmailBinding("other")),
  ],
  [
    "Once on the card",
    (r: Replacement) => void (r.settings.frequency = "once"),
  ],
] as const;

it.each(
  CUTS.flatMap(([stage, op]) =>
    CARD_REPLACEMENTS.map(([name, edit]) => [name, stage, op, edit] as const),
  ),
)(
  "an executing create whose card has %s during %s reads nothing more, writes nothing and wakes nothing",
  async (_name, _stage, op, edit) => {
    const card = await propose();
    gmailFake.calls = [];
    gmailFake.during = (call) => {
      if (call.op === op) replaceCard(card, edit);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(gmailFake.calls.at(-1)?.op).toBe(op);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each(CUTS)(
  "a manual create whose view moves away during %s reads nothing after it",
  async (_name, op) => {
    const other = session();
    gmailFake.during = (call) => {
      if (call.op === op)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(gmailFake.calls.at(-1)?.op).toBe(op);
    expect(watchStore.list()).toEqual([]);
  },
);

it("watch_read lists the thread alone, never the sender, account or cursor; reading the Watch shows its sender", async () => {
  expect(await create({ senderEmail: SENDER })).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [{ frequency: "continuous", source: SOURCE }],
  });
  expectNoPrivateValues([listed.details, text(listed)], LISTED);
  const detail = await read!.execute({ id: only().id }, ctx());
  expect(detail.details).toMatchObject({
    source: { ...SOURCE, senderEmail: SENDER },
  });
  expectNoPrivateValues([detail.details, text(detail)], PRIVATE);
});

/** A paused Watch, nothing owed. */
async function pausedWatch(): Promise<string> {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

it("an edit can rename, reprompt and switch Once and Continuous, by hand or by card, reading nothing and keeping the cursor; the source never changes", async () => {
  const id = await pausedWatch();
  const cursor = structuredClone(only().progress.cursor);
  let { version } = watchStore.get(id)!;
  gmailFake.calls = [];
  await changeWatch(
    { kind: "update", id, version, edit: { frequency: "once" } },
    () => false,
  );
  expect(only().definition.frequency).toBe("once");
  ({ version } = watchStore.get(id)!);
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed", prompt: "Look again.", frequency: "continuous" },
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(gmailFake.calls).toEqual([]);
  expect(only()).toMatchObject({
    definition: {
      ...DEFINITION,
      name: "Renamed",
      reaction: { kind: "promptSession", prompt: "Look again." },
      frequency: "continuous",
    },
    progress: { cursor },
  });
  ({ version } = watchStore.get(id)!);
  for (const edit of [{ threadId: "other" }, { senderEmail: SENDER }])
    await expect(
      manage!.execute(
        { request: { operation: "update", id, version, edit } },
        ctx(),
      ),
    ).rejects.toThrow();
  expect(only().definition.source).toEqual(SOURCE);
});

it("an agent resume proves the Watch's own account again and reads no thread, keeping the cursor", async () => {
  const id = await pausedWatch();
  const cursor = structuredClone(only().progress.cursor);
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  gmailFake.calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(gmailFake.calls.map((call) => [call.op, call.expected])).toEqual([
    ["identify", ME],
  ]);
  expect(only()).toMatchObject({ state: "active", progress: { cursor } });
});

it.each([
  ["another account", () => void (gmailFake.binding = gmailBinding("other"))],
  [
    "a transient rotation",
    () => void (gmailFake.fail = () => new GmailWatchError("identity_changed")),
  ],
])(
  "an agent resume refused by %s leaves the Watch paused, its cursor untouched",
  async (_name, change) => {
    const id = await pausedWatch();
    const before = structuredClone(watchStore.get(id)!);
    const card = await propose({
      operation: "resume",
      id,
      version: before.version,
    });
    change();
    expect((await approve(card)).card.status).toBe("failed");
    expect(watchStore.get(id)).toMatchObject({
      state: "paused",
      version: before.version,
      progress: before.progress,
    });
  },
);

it("an agent resume of a Watch restored with damaged progress is refused at proposal: no card and no read", async () => {
  const id = await pausedWatch();
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  progress.cursor = { gmailSeen: ["m-b", "m-a"] };
  const saved = JSON.stringify(progress);
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(saved, id);
  closeDb();
  const { version } = watchStore.get(id)!;
  gmailFake.calls = [];
  await expect(
    manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
  ).rejects.toThrow("saved progress can't be read");
  expect(approvalsForSession(caller)).toEqual([]);
  expect(gmailFake.calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
  // The damaged progress is kept exactly, never rewritten.
  expect(
    (
      getDb()
        .prepare("SELECT progress_json FROM session_watches WHERE id = ?")
        .get(id) as { progress_json: string }
    ).progress_json,
  ).toBe(saved);
  expect(watchStore.summary(id)?.checkError).toBe(GMAIL_WATCH_TEXTS.progress);
});

it("an edit card whose Watch's binding was replaced after the proposal changes nothing", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed" },
  });
  const definition = structuredClone(
    watchStore.get(id)!.definition,
  ) as unknown as Record<string, unknown>;
  definition.authority = gmailBinding("other");
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
  closeDb();
  const replaced = watchStore.get(id)!;
  expect((await approve(card)).card.status).toBe("failed");
  expect(watchStore.get(id)!.version).toBe(version);
  expect(watchStore.get(id)!.definition).toEqual(replaced.definition);
});

it("a resume whose card is replaced during its account proof is refused before any write", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  gmailFake.calls = [];
  gmailFake.during = () => {
    const stored = approvalStore.get(card.id)!;
    (
      stored.card.body as unknown as { settings: { name: string } }
    ).settings.name = "Swapped";
    approvalStore.update(stored);
  };
  expect((await approve(card)).card.status).toBe("failed");
  expect(gmailFake.calls.map((call) => call.op)).toEqual(["identify"]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("control: a paused Gmail Watch can be removed by card, reading nothing", async () => {
  const id = await pausedWatch();
  const { version } = watchStore.get(id)!;
  gmailFake.calls = [];
  const card = await propose({ operation: "delete", id, version });
  expect((await approve(card)).card.status).toBe("executed");
  expect(watchStore.list()).toEqual([]);
  expect(gmailFake.calls).toEqual([]);
});
