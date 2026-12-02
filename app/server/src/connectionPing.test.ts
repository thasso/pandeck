import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";
import type { ClientMessage, ServerMessage } from "@assistant/shared";
import { parseServerFrame } from "./test/serverFrames.ts";
import { validateClientMessage } from "./validateClientMessage.ts";

const tmp = mkdtempSync(join(tmpdir(), "conn-ping-test-"));
process.env.ASSISTANT_CWD = tmp;

const { Connection } = await import("./connection.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("a liveness ping is answered with exactly one pong echoing its id", async () => {
  assert.equal(validateClientMessage({ type: "ping" }).ok, false);
  const validated = validateClientMessage({ type: "ping", id: "probe-1" });
  assert.ok(validated.ok);

  const sent: ServerMessage[] = [];
  const conn = new (
    Connection as unknown as new (ws: unknown) => {
      handle(msg: ClientMessage): Promise<void>;
    }
  )({
    OPEN: 1,
    readyState: 1,
    send: (frame: string | Buffer) => sent.push(parseServerFrame(frame)),
  });
  await conn.handle(validated.msg);
  assert.deepEqual(sent, [{ type: "pong", id: "probe-1" }]);
});

test("a session counts as attended only while its window is visible and focused", async () => {
  assert.equal(
    validateClientMessage({ type: "clientPresence", visible: true }).ok,
    false,
  );
  const conn = new (
    Connection as unknown as new (ws: unknown) => {
      handle(msg: ClientMessage): Promise<void>;
      attendedSessionId(): string | undefined;
      viewing: { id: string } | undefined;
    }
  )({ OPEN: 1, readyState: 1, send: () => {} });
  conn.viewing = { id: "session-1" };
  // Unknown until the client reports: never treated as watched.
  assert.equal(conn.attendedSessionId(), undefined);

  const report = async (visible: boolean, focused: boolean) => {
    const validated = validateClientMessage({
      type: "clientPresence",
      visible,
      focused,
    });
    assert.ok(validated.ok);
    await conn.handle(validated.msg);
  };
  await report(true, true);
  assert.equal(conn.attendedSessionId(), "session-1");
  await report(true, false);
  assert.equal(conn.attendedSessionId(), undefined);
  await report(false, true);
  assert.equal(conn.attendedSessionId(), undefined);
});
