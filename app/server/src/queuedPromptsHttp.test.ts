/**
 * POST `/api/sessions/<id>/queued-prompts`: the prompt queue's confirmed,
 * idempotent door for the browser's comment outbox. Asserted here: the answer
 * comes only after the row is persisted and delivery is offered, a repeat of
 * the same `clientRequestId` queues nothing (even once the row was sent, and
 * from a fresh module load, i.e. a restart), and bad bodies and sessions that
 * cannot take a queued message are refused. Run:
 *   pnpm --filter @assistant/server test src/queuedPromptsHttp.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, test, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "queued-prompts-http-test-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { handleQueuedPromptsApi, isQueuedPromptsPath } =
  await import("./queuedPromptsHttp.ts");
/** The handler requests go to; a "restart" swaps in a fresh module graph. */
let handler = handleQueuedPromptsApi;
const { sessionStore } = await import("./db/sessionStore.ts");
const { promptQueueStore } = await import("./db/promptQueueStore.ts");
const { setDeliveryWake } = await import("./deliveryWake.ts");

let wakes: string[] = [];
beforeEach(() => {
  wakes = [];
  setDeliveryWake((sessionId) => wakes.push(sessionId));
});
afterEach(() => setDeliveryWake(undefined));

let serial = 0;
function session(extra: { archived?: boolean } = {}) {
  serial += 1;
  const id = `http-queue-session-${serial}`;
  sessionStore.upsert({
    id,
    scope: "user",
    harness: "pi",
    agentType: "assistant",
  });
  if (extra.archived) sessionStore.setArchived(id, true);
  return id;
}

async function post(
  pathname: string,
  body: unknown,
  method = "POST",
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let raw = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      raw = chunk ?? "";
    },
  } as unknown as ServerResponse;
  const req = Object.assign(
    Readable.from([
      Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    ]),
    { method, headers: {} },
  ) as unknown as IncomingMessage;
  await handler(req, res, new URL(`http://x${pathname}`), () => ({}));
  return { status, body: JSON.parse(raw || "{}") as Record<string, unknown> };
}

const path = (id: string) => `/api/sessions/${id}/queued-prompts`;

test("claims only its own path", () => {
  assert.equal(isQueuedPromptsPath("/api/sessions/abc/queued-prompts"), true);
  assert.equal(
    isQueuedPromptsPath("/api/sessions/abc/queued-prompts/x"),
    false,
  );
  assert.equal(isQueuedPromptsPath("/api/sessions/a/b/queued-prompts"), false);
});

test("persists the row before answering, and offers it for delivery", async () => {
  const id = session();
  const { status, body } = await post(path(id), {
    text: "  Please look at these comments.  ",
    clientRequestId: "req-persist-0001",
  });

  assert.equal(status, 200);
  const rows = promptQueueStore.list(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, body.queuedId);
  assert.equal(rows[0]?.text, "Please look at these comments.");
  assert.deepEqual(wakes, [id]);
});

test("a repeat of the same request id queues nothing and answers the first result", async () => {
  const id = session();
  const request = { text: "once", clientRequestId: "req-repeat-0001" };
  const first = await post(path(id), request);
  const second = await post(path(id), request);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.body.queuedId, first.body.queuedId);
  assert.equal(promptQueueStore.list(id).length, 1);
  assert.deepEqual(wakes, [id], "the repeat offers nothing new");

  // Sent meanwhile (the row is gone), and the server restarted: the key is
  // durable, so the retry still queues nothing.
  promptQueueStore.remove(id, String(first.body.queuedId));
  vi.resetModules();
  const fresh = await import("./queuedPromptsHttp.ts");
  assert.notEqual(fresh.handleQueuedPromptsApi, handleQueuedPromptsApi);
  handler = fresh.handleQueuedPromptsApi;
  const third = await post(path(id), request);
  handler = handleQueuedPromptsApi;
  assert.equal(third.status, 200);
  assert.equal(third.body.queuedId, first.body.queuedId);
  assert.equal(promptQueueStore.list(id).length, 0);
});

test("a request id used for another session is a conflict, not a second row", async () => {
  const a = session();
  const b = session();
  await post(path(a), { text: "to a", clientRequestId: "req-conflict-01" });
  const { status, body } = await post(path(b), {
    text: "to b",
    clientRequestId: "req-conflict-01",
  });
  assert.equal(status, 409);
  assert.equal(typeof body.error, "string");
  assert.equal(promptQueueStore.list(b).length, 0);
});

test("refuses unknown, archived and internal sessions with 404", async () => {
  const archived = session({ archived: true });
  for (const id of ["no-such-session", archived]) {
    const { status, body } = await post(path(id), {
      text: "hello",
      clientRequestId: `req-404-${id}`.slice(0, 60),
    });
    assert.equal(status, 404, id);
    assert.equal(typeof body.error, "string");
    assert.equal(promptQueueStore.list(id).length, 0);
  }
  const internal = `http-queue-internal-${serial + 1}`;
  sessionStore.upsert({
    id: internal,
    scope: "internal",
    harness: "pi",
    agentType: "assistant",
  });
  const { status } = await post(path(internal), {
    text: "hello",
    clientRequestId: "req-404-internal",
  });
  assert.equal(status, 404);
  assert.deepEqual(wakes, []);
});

test("refuses a bad body with 400 before touching the queue", async () => {
  const id = session();
  for (const body of [
    "not json",
    { text: "   ", clientRequestId: "req-bad-body-01" },
    { text: "hello" },
    { text: "hello", clientRequestId: "short" },
    { text: "hello", clientRequestId: "has spaces in it" },
    { text: "x".repeat(200_001), clientRequestId: "req-bad-body-02" },
  ]) {
    const { status, body: answer } = await post(path(id), body);
    assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(typeof answer.error, "string");
  }
  assert.equal(promptQueueStore.list(id).length, 0);

  const wrongMethod = await post(path(id), {}, "GET");
  assert.equal(wrongMethod.status, 405);
});
