/**
 * Gmail thread reply Watches over the production reader (`docs/watches.md`):
 * temporary SQLite, the real poller, delivery scheduler and `watchGmail.ts`,
 * on both its paths. Only Google's answers, the vault and the wire are
 * synthetic: locally the OAuth and Gmail HTTP answers, in client mode the
 * gateway's own `gmail.watch` operation over a synthetic vault and the same
 * Gmail answers. It proves what a stubbed reader can't: which request leaves
 * when a sibling's rate limit, a pause or a restore lands between two of
 * them, that a real rate limit binds its account whoever asked, and that a
 * lifetime set no check could have written is never read for or delivered.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGmailTransport.test.ts
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchStore,
} from "../db/watchStore.ts";
import { createGmailWatchApi } from "../gatewayTools/gmailWatchApi.ts";
import type { GmailWatchAnswer } from "../gmailWatchContract.ts";
import { GmailWatchError } from "../gmailWatchRead.ts";
import { installRemoteIntegrationPort } from "../remoteIntegrations.ts";
import { applyListing, markDisconnected } from "../remoteTools.ts";
import { gmailBinding } from "../test/gmailWatchFake.ts";
import { clearGoogleCredential } from "../test/googleUseOracle.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { fakeHub } from "../test/scheduledPromptSeams.ts";
import { installGmailWatchPort } from "./gmailWatchPort.ts";
import { changeWatch } from "./watchCommands.ts";
import { deliverWatchEvent, recoverWatchDeliveries } from "./watchDelivery.ts";
import {
  gmailWatchCooldown,
  noteGmailWatchRateLimit,
  resetGmailWatchCooldowns,
} from "./watchGmailPolling.ts";
import { GMAIL_WATCH_TEXTS } from "./watchGmailState.ts";
import { makeWatchPoller } from "./watchPolling.ts";

vi.mock("../config.ts", async (load) => ({
  ...(await load<typeof import("../config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: "synthetic-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "client",
}));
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
const SENDER = "qa@example.com";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const RETRY_AFTER = 540;
const HOLD_MS = RETRY_AFTER * 1000;
const LIMITED = new GmailWatchError("rate_limited").message;

/**
 * What left the reader, in order. Locally each HTTP request (`refresh`,
 * `profile`, `thread`); through the gateway each operation asked of it.
 */
type Sent = "refresh" | "profile" | "thread" | "identity";

let now: number;
let sent: Sent[];
let messages: string[];
/** Runs as a request arrives, before its answer; its own answer wins. */
let during:
  ((sent: Sent) => Response | GmailWatchAnswer | undefined) | undefined;
let disposers: Array<() => void>;

/** One qualifying message as Gmail lists it; `x` alone is another sender's. */
const gmailMessage = (id: string) => ({
  id: `msg-${id}`,
  labelIds: ["INBOX"],
  payload: {
    headers: [
      {
        name: "From",
        value: id.startsWith("x") ? "other@example.com" : `QA <${SENDER}>`,
      },
    ],
  },
});

const limited = () =>
  new Response(null, {
    status: 429,
    headers: { "retry-after": String(RETRY_AFTER) },
  });

function writeGoogleSettings(expiresAt: number): void {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(
    join(DATA_DIR, "settings", "google.json"),
    JSON.stringify({
      enabled: true,
      accountEmail: "me@example.com",
      grantedScopes: [SCOPE],
      refreshToken: "grant",
      accessToken: "access",
      accessTokenExpiresAt: expiresAt,
    }),
  );
}

/** Google's own answers, for the local reader and the gateway's alike. */
async function google(input: string, record: boolean): Promise<Response> {
  const url = new URL(input);
  const route: Sent | undefined =
    url.origin === "https://oauth2.googleapis.com"
      ? "refresh"
      : url.origin === "https://gmail.googleapis.com"
        ? url.pathname.endsWith("/users/me/profile")
          ? "profile"
          : url.pathname.endsWith(`/users/me/threads/${THREAD}`)
            ? "thread"
            : undefined
        : undefined;
  if (!route) throw new Error(`Unexpected synthetic request: ${url.origin}`);
  if (record) sent.push(route);
  const answer = during?.(route);
  if (answer instanceof Response) return answer;
  return Response.json(
    route === "refresh"
      ? { access_token: "renewed", expires_in: 3600, scope: SCOPE }
      : route === "profile"
        ? { emailAddress: "me@example.com" }
        : { id: THREAD, messages: messages.map(gmailMessage) },
  );
}

/** Client mode: the real gateway operation behind a synthetic vault. */
function connectGateway(): void {
  const api = createGmailWatchApi(() => {});
  const peer = {};
  disposers.push(
    installRemoteIntegrationPort({
      status: async () => ({ connected: false }),
      set: async () => ({ connected: false }),
      clear: async () => {},
    } as unknown as Parameters<typeof installRemoteIntegrationPort>[0]),
    installGmailWatchPort({
      peer: () => peer,
      call: async (_peer, request, signal) => {
        const op: Sent = request.kind === "identity" ? "identity" : "thread";
        sent.push(op);
        if (op === "identity") {
          const answer = during?.(op);
          if (answer && !(answer instanceof Response)) return answer;
        }
        return api(structuredClone(request), {
          signal,
          clientId: "synthetic",
          exposed: (name) => name === "google_gmail_read",
          credential: async () => ({
            ok: true,
            credential: JSON.stringify({
              kind: "google-oauth",
              subject: "synthetic-subject",
              email: "me@example.com",
              scope: SCOPE,
              accessToken: "carrier",
              expiresAt: now + 86_400_000,
            }),
          }),
        });
      },
    }),
    markDisconnected,
  );
  applyListing([
    {
      name: "google_gmail_read",
      product: "google",
      actionKey: "google:read",
      effect: "read",
      description: "Read Gmail",
      inputSchema: { type: "object" },
    },
  ]);
}

beforeEach(async () => {
  const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
  Object.assign(fakeHub, {
    listSessions: real.hub.listSessions.bind(real.hub),
  });
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGmailWatchCooldowns();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  writeGoogleSettings(now + 86_400_000);
  sent = [];
  messages = ["a", "b"];
  during = undefined;
  disposers = [];
});

afterEach(() => {
  for (const dispose of disposers) dispose();
  delete (fakeHub as { listSessions?: unknown }).listSessions;
  resetGmailWatchCooldowns();
  clearGoogleCredential();
  vi.unstubAllGlobals();
});

const row = (id: string) => {
  const found = watchStore.get(id)!;
  if (!isGmailWatch(found)) throw new Error("Expected a Gmail Watch");
  return found;
};
const stateOf = (id: string) => watchStore.get(id)?.progress.delivery?.state;
/** The row and its history exactly as stored, revision and all. */
const stored = (id: string) => ({
  row: getDb().prepare("SELECT * FROM session_watches WHERE id = ?").get(id),
  history: getDb()
    .prepare("SELECT * FROM session_watch_history WHERE watch_id = ?")
    .all(id),
});

/** Rewrites saved progress outside the app, as a restored backup would. */
function restore(
  id: string,
  edit: (progress: {
    cursor: { gmailSeen: string[] };
    gmailOwed?: { ids: string[] };
    delivery?: { state: string };
  }) => void,
): ReturnType<typeof stored> {
  const { progress_json } = getDb()
    .prepare("SELECT progress_json FROM session_watches WHERE id = ?")
    .get(id) as { progress_json: string };
  const progress = JSON.parse(progress_json) as Parameters<typeof edit>[0];
  edit(progress);
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
  closeDb();
  return stored(id);
}

/** Lets every queued wake, read and delivery finish. */
async function settle(): Promise<void> {
  for (let n = 0; n < 12; n++) await new Promise((r) => setImmediate(r));
}

async function tick(step = WATCH_INTERVAL_MS): Promise<void> {
  now += step;
  await makeWatchPoller({ now: () => now }).tick(new AbortController().signal);
  await settle();
}

async function create(
  sessionId: string,
  frequency: "once" | "continuous" = "continuous",
  filtered = false,
): Promise<string> {
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: sessionStore.get(sessionId)?.agentType ?? "developer",
    title: "Gmail session",
    messageCount: 1,
  });
  const before = new Set(watchStore.forSession(sessionId).map(({ id }) => id));
  await changeWatch(
    {
      kind: "create",
      source: "gmailThreadReply",
      sessionId,
      name: "Mail",
      prompt: "Read that thread.",
      threadId: THREAD,
      ...(filtered ? { senderEmail: SENDER } : {}),
      frequency,
    },
    () => true,
  );
  return watchStore.forSession(sessionId).find(({ id }) => !before.has(id))!.id;
}

/** `count` Watches of one session, each owing message C, nothing sent yet. */
async function owing(
  sessionId: string,
  count = 1,
  frequency: "once" | "continuous" = "continuous",
): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) ids.push(await create(sessionId, frequency));
  sessionStore.setArchived(sessionId, true);
  messages.push("c");
  await tick();
  expect(ids.map(stateOf)).toEqual(ids.map(() => "pending"));
  sessionStore.setArchived(sessionId, false);
  sent = [];
  return ids;
}

function pause(id: string): void {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
}

describe.each(["local", "gateway"] as const)("%s reader", (mode) => {
  const proof: Sent = mode === "local" ? "profile" : "identity";
  /** What one check sends. */
  const read: Sent[] = mode === "local" ? ["profile", "thread"] : ["thread"];

  beforeEach(() => {
    vi.stubGlobal("fetch", (input: string) => google(input, mode === "local"));
    if (mode === "gateway") connectGateway();
  });

  /** The account proof answered with a rate limit, however it travels. */
  const limitedProof = (): Response | GmailWatchAnswer =>
    mode === "local"
      ? limited()
      : { ok: false, code: "rate_limited", retryAfterSeconds: RETRY_AFTER };

  it("control: an owed match proves the account once and prompts once", async () => {
    const f = fixture();
    const [id] = await owing(f.id);
    await f.scheduler.wake(f.id);
    await until(() => stateOf(id!) === "delivered");
    expect(sent).toEqual([proof]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  describe("a lifetime set no check could have written", () => {
    it.each(["once", "continuous"] as const)(
      "an empty one never turns the setup message into a match, filtered and %s",
      async (frequency) => {
        const f = fixture();
        messages = ["a"];
        const id = await create(f.id, frequency, true);
        expect(row(id).progress.cursor.gmailSeen).toEqual(["msg-a"]);
        const before = restore(id, (p) => void (p.cursor.gmailSeen = []));
        sent = [];
        await tick();
        expect(sent).toEqual([]);
        expect(f.driver.promptTexts).toEqual([]);
        // Only its next check moved: nothing was repaired or settled.
        const after = stored(id);
        expect(after.row).toMatchObject({
          state: "active",
          progress_json: (before.row as { progress_json: string })
            .progress_json,
        });
        expect(after.history).toEqual([]);
        expect(watchStore.summary(id)?.checkError).toBe(
          GMAIL_WATCH_TEXTS.progress,
        );
      },
    );

    it.each(["once", "continuous"] as const)(
      "an owed match that is everything a %s Watch ever saw is never delivered",
      async (frequency) => {
        const f = fixture();
        const [id] = await owing(f.id, 1, frequency);
        const before = restore(
          id!,
          (p) => void (p.cursor.gmailSeen = p.gmailOwed!.ids),
        );
        await f.scheduler.wake(f.id);
        await tick();
        expect(sent).toEqual([]);
        expect(f.driver.promptTexts).toEqual([]);
        expect(stored(id!)).toEqual(before);
        expect(watchStore.summary(id!)).toMatchObject({
          state: "active",
          delivery: { state: "pending", detail: GMAIL_WATCH_TEXTS.progress },
        });
      },
    );

    it("a delivering match like that is never settled or looked up at a restart", async () => {
      const f = fixture();
      const [id] = await owing(f.id);
      const before = restore(id!, (p) => {
        p.delivery!.state = "delivering";
        p.cursor.gmailSeen = p.gmailOwed!.ids;
      });
      const lookups: string[] = [];
      recoverWatchDeliveries((_session, key) => {
        lookups.push(key);
        return "absent";
      });
      await f.scheduler.wake(f.id);
      expect(lookups).toEqual([]);
      expect(sent).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(stored(id!)).toEqual(before);
    });

    it("a settled match as large as the whole set never replays older mail", async () => {
      const f = fixture();
      const [id] = await owing(f.id);
      await f.scheduler.wake(f.id);
      await until(() => stateOf(id!) === "delivered");
      const before = restore(id!, (p) => void (p.cursor.gmailSeen = ["msg-c"]));
      sent = [];
      await tick();
      expect(sent).toEqual([]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect((stored(id!).row as { progress_json: string }).progress_json).toBe(
        (before.row as { progress_json: string }).progress_json,
      );
      expect(stored(id!).history).toEqual(before.history);
    });

    it("control: a one-message baseline is a real one, and its first match is delivered", async () => {
      const f = fixture();
      messages = ["a"];
      const id = await create(f.id, "once", true);
      messages.push("x1");
      await tick();
      expect(stateOf(id)).toBeUndefined();
      messages.push("c");
      await tick();
      await until(() => stateOf(id) === "delivered");
      expect(row(id).progress.cursor.gmailSeen).toEqual([
        "msg-a",
        "msg-c",
        "msg-x1",
      ]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(row(id).state).toBe("completed");
    });
  });

  describe("a rate limit answered to a Watch that no longer wants it", () => {
    it.each<[string, (id: string) => void]>([
      ["paused", pause],
      ["removed", (id) => void watchStore.remove(id, row(id).sessionId)],
    ])(
      "%s while its proof was out, it still holds the account for the exact Retry-After",
      async (_name, stop) => {
        const f = fixture();
        const [first, second] = await owing(f.id, 2);
        let stopped: ReturnType<typeof stored> | undefined;
        during = () => {
          if (stopped) return undefined;
          stop(first!);
          stopped = stored(first!);
          return limitedProof();
        };
        await f.scheduler.wake(f.id);
        await tick(1000);
        const held = now - 1000 + HOLD_MS;
        expect(sent).toEqual([proof]);
        expect(f.driver.promptTexts).toEqual([]);
        expect(gmailWatchCooldown(row(second!).definition.authority, now)).toBe(
          held,
        );
        expect(gmailWatchCooldown(gmailBinding("someone-else"), now)).toBe(0);
        // The stopped Watch keeps exactly what stopping it wrote.
        expect(stored(first!)).toEqual(stopped);
        expect(row(second!).progress).toMatchObject({
          delivery: { state: "pending", detail: LIMITED },
          deliveryRetryAtMs: held,
        });
        await tick(held - now - 1);
        await f.scheduler.wake(f.id);
        expect(sent).toEqual([proof]);
        await tick(1);
        await until(() => stateOf(second!) === "delivered");
        expect(sent).toEqual([proof, proof]);
        expect(f.driver.promptTexts).toHaveLength(1);
      },
    );

    it("holds a check due for the same account too", async () => {
      const f = fixture();
      const g = fixture();
      const [first] = await owing(f.id);
      const polled = await create(g.id);
      sent = [];
      let once = true;
      during = () => {
        if (!once) return undefined;
        once = false;
        pause(first!);
        return limitedProof();
      };
      await f.scheduler.wake(f.id);
      const before = stored(polled);
      await tick();
      expect(sent).toEqual([proof]);
      expect(stored(polled)).toEqual(before);
    });

    it("a check's own limit binds the account when its only Watch was paused meanwhile", async () => {
      const f = fixture();
      const id = await create(f.id);
      sent = [];
      during = (request) => {
        if (request !== "thread") return undefined;
        pause(id);
        return limited();
      };
      await tick();
      expect(sent).toEqual(read);
      expect(gmailWatchCooldown(row(id).definition.authority, now)).toBe(
        now + HOLD_MS,
      );
      expect(row(id).progress).not.toHaveProperty("checkError");
    });

    it("control: an ordinary answer to a paused Watch holds nothing, and its sibling is delivered", async () => {
      const f = fixture();
      const [first, second] = await owing(f.id, 2);
      let once = true;
      during = () => {
        if (once) pause(first!);
        once = false;
        return undefined;
      };
      await f.scheduler.wake(f.id);
      await tick(1000);
      await until(() => stateOf(second!) === "delivered");
      expect(gmailWatchCooldown(row(second!).definition.authority, now)).toBe(
        0,
      );
      expect(stateOf(first!)).toBe("pending");
      expect(f.driver.promptTexts).toHaveLength(1);
    });
  });

  describe("a sibling's rate limit after a delivery was chosen", () => {
    /** The first request after which more could leave. */
    const opening: Sent = mode === "local" ? "refresh" : "identity";

    /** Owed, with the next local proof needing a token refresh first. */
    async function owingBeforeRefresh(sessionId: string): Promise<string> {
      const [id] = await owing(sessionId);
      writeGoogleSettings(now + 1000);
      return id!;
    }

    const limit = (id: string) =>
      noteGmailWatchRateLimit(
        row(id).definition.authority,
        new GmailWatchError("rate_limited", RETRY_AFTER),
        now,
      )!;

    it("sends nothing more, keeps the match as frozen and retries exactly when the hold ends", async () => {
      const f = fixture();
      const id = await owingBeforeRefresh(f.id);
      const { gmailOwed, lastMatch, cursor } = row(id).progress;
      let held = 0;
      during = (request) => {
        if (request === opening && !held) held = limit(id);
        return undefined;
      };
      await f.scheduler.wake(f.id);
      await settle();
      expect(held).toBe(now + HOLD_MS);
      expect(sent).toEqual([opening]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(row(id).progress).toMatchObject({
        cursor,
        lastMatch,
        gmailOwed,
        delivery: { state: "pending", detail: LIMITED },
        deliveryRetryAtMs: held,
      });
      const yielded = stored(id);
      await tick(held - now - 1);
      await f.scheduler.wake(f.id);
      // Waiting neither reads, rewrites nor lengthens the hold.
      expect(sent).toEqual([opening]);
      expect(stored(id)).toEqual(yielded);
      expect(gmailWatchCooldown(row(id).definition.authority, now)).toBe(held);
      await tick(1);
      await until(() => stateOf(id) === "delivered");
      expect(sent).toEqual([opening, proof]);
      expect(f.driver.promptTexts).toHaveLength(1);
    });

    it("control: another account's limit stops nothing", async () => {
      const f = fixture();
      const id = await owingBeforeRefresh(f.id);
      during = () => {
        noteGmailWatchRateLimit(
          gmailBinding("someone-else"),
          new GmailWatchError("rate_limited", RETRY_AFTER),
          now,
        );
        return undefined;
      };
      await f.scheduler.wake(f.id);
      await until(() => stateOf(id) === "delivered");
      expect(f.driver.promptTexts).toHaveLength(1);
    });

    it("control: a hold that ended before the next request stops nothing", async () => {
      const f = fixture();
      const id = await owingBeforeRefresh(f.id);
      let once = true;
      during = () => {
        if (once) now = limit(id);
        once = false;
        return undefined;
      };
      await f.scheduler.wake(f.id);
      await until(() => stateOf(id) === "delivered");
      expect(f.driver.promptTexts).toHaveLength(1);
    });

    it("an attempt refused for its session, not a limit, leaves the match as stored even when the session is free again", async () => {
      const f = fixture();
      const id = await owingBeforeRefresh(f.id);
      const before = stored(id);
      let refuse = false;
      during = () => {
        refuse = true;
        return undefined;
      };
      await deliverWatchEvent(f.driver, () => {
        const free = !refuse;
        refuse = false;
        return free;
      });
      expect(sent).toEqual([opening]);
      expect(stored(id)).toEqual(before);
      expect(gmailWatchCooldown(row(id).definition.authority, now)).toBe(0);
      during = undefined;
      await f.scheduler.wake(f.id);
      await until(() => stateOf(id) === "delivered");
      expect(f.driver.promptTexts).toHaveLength(1);
    });
  });

  it("a match whose row names a session that doesn't exist is neither looked up, read for nor removed", async () => {
    const f = fixture();
    const [id] = await owing(f.id);
    const moved = randomUUID();
    getDb()
      .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
      .run(moved, id!);
    closeDb();
    const before = stored(id!);
    expect(before.history).toHaveLength(1);
    const lookups = vi.spyOn(sessionStore, "get");
    await tick();
    recoverWatchDeliveries();
    await f.scheduler.wake(f.id);
    expect(lookups.mock.calls.filter(([session]) => session === moved)).toEqual(
      [],
    );
    expect(sent).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(stored(id!)).toEqual(before);
  });
});
