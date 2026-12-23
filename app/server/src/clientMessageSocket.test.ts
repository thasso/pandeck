import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage } from "@assistant/shared";
import { expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { attachClientMessageSocket } from "./clientMessageSocket.ts";
import { Connection } from "./connection.ts";
import { getDb } from "./db/index.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { hub } from "./hub.ts";
import { createScheduledRelease } from "./schedules/scheduledRelease.ts";
import {
  createScheduleWakePublisher,
  type ScheduleWakeLink,
} from "./schedules/scheduleWakePublisher.ts";
import { deferred } from "./test/deferred.ts";
import { resetSessionListAuditBaselineForTests } from "./sessionsTopic.ts";
import { takeStateTopicInvariantsForTests } from "./stateTopicKernel.ts";

/** V3: use the same handler index installs, on an actual socket frame. */
test("the socket boundary converts an audit rejection but cannot hide its ledger entry", async () => {
  const id = "socket-invariant-quiet";
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "assistant",
    title: "before",
    messageCount: 2,
  });
  await hub.flushPendingBroadcastsForTests();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  let connection: Connection | undefined;
  server.on("connection", (ws) => {
    connection = new Connection(ws);
    hub.register(connection);
    attachClientMessageSocket(ws, connection);
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  try {
    await once(client, "open");
    getDb()
      .prepare("UPDATE session_index SET title = ? WHERE id = ?")
      .run("behind the reporter", id);
    const answer = once(client, "message");
    client.send(JSON.stringify({ type: "subscribe", topics: ["sessions"] }));
    const [frame] = await answer;
    const reply = JSON.parse(String(frame)) as {
      type: string;
      message: string;
    };
    assert.equal(reply.type, "error");
    assert.match(reply.message, /unreported session row change/);
    const violations = takeStateTopicInvariantsForTests();
    assert.equal(violations.length, 1);
    assert.match(violations[0]!.message, new RegExp(`${id} title`));
  } finally {
    resetSessionListAuditBaselineForTests();
    if (connection) {
      hub.unregister(connection);
      connection.dispose();
    }
    const closed = once(client, "close");
    client.close();
    await closed;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    await hub.flushPendingBroadcastsForTests();
  }
});

test("the production browser message path records first interaction on an open draining socket and vetoes release after restart", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "draining-attendance-"));
  const file = join(dataDir, "schedule-wake-attendance.json");
  const store = {
    paused: () => false,
    earliestDueAtMs: () => undefined,
    claimedOccurrences: () => [],
    onWrite: () => () => {},
  };
  const noopSubscribe = () => () => {};
  const after = vi.fn(noopSubscribe);
  const release = vi.fn().mockResolvedValue(true);
  const controller = createScheduledRelease({
    store,
    readActivity: () => ({ busy: false }),
    onSettingsChange: noopSubscribe,
    onWorkChange: noopSubscribe,
    onTurnChange: noopSubscribe,
    after,
    log: () => {},
  });
  const wakeOptions = {
    enabled: true,
    clientMode: true,
    dataDir,
    store,
    onSettingsChange: noopSubscribe,
    log: () => {},
  };
  const run = createScheduleWakePublisher({
    ...wakeOptions,
    publish: () => {},
  })!;
  let restarted: ReturnType<typeof createScheduleWakePublisher>;
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (ws) => {
    const connection = new Connection(
      ws,
      undefined,
      undefined,
      undefined,
      run.noteDeliberateInteraction,
    );
    attachClientMessageSocket(ws, connection);
    ws.on("close", () => connection.dispose());
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const draining = vi.spyOn(hub, "isReloadQueued");
  const wire: string[] = [];
  type Port = NonNullable<Parameters<ScheduleWakeLink["connected"]>[0]>;
  function port(ack: Promise<boolean>): Port {
    return {
      attended() {
        wire.push("attended");
        return ack;
      },
      set() {
        wire.push("set");
        return {
          answer: Promise.resolve({
            status: { state: "available" },
            scheduledStart: {
              buildId: "fixture-build",
              dueAtMs: Date.now() - 10_000,
              attended: false,
            },
          }),
          retired: Promise.resolve(),
        };
      },
      release,
    };
  }
  const send = (msg: ClientMessage) => client.send(JSON.stringify(msg));
  const ping = async (id: string) => {
    const reply = once(client, "message");
    send({ type: "ping", id });
    const [frame] = await reply;
    expect(JSON.parse(String(frame))).toEqual({ type: "pong", id });
  };
  const closed = new Promise<void>((resolve) => server.once("close", resolve));
  try {
    await once(client, "open");
    draining.mockReturnValue(false);
    run.start();
    const subscribe = once(client, "message");
    send({ type: "subscribe", topics: ["watches"] });
    await subscribe;
    // An idle foreground tab, including one hydrating a view, is not input.
    send({ type: "clientPresence", visible: true, focused: true });
    send({ type: "loadSession", id: "missing-synthetic-route" });
    // A missing route's response is independent of the attendance signal.
    const rejected = once(client, "message");
    client.send(
      JSON.stringify({ type: "userInteraction", buildId: "invalid" }),
    );
    const [frame] = await rejected;
    expect(String(frame)).toContain("Rejected userInteraction message");
    expect(() => readFileSync(file, "utf8")).toThrow(/ENOENT/);

    server.close(); // stops upgrades, keeps the browser connected
    draining.mockReturnValue(true);
    run.stop();
    run.link.connected(port(Promise.resolve(true)));
    send({ type: "userInteraction" });
    await ping("during-drain");
    expect(wire).toEqual([]);
    expect(readFileSync(file, "utf8").trim()).toBe("true");

    // No set ever reached the edge from the first process. The successor
    // gets an otherwise releasable build but must deliver the veto first.
    const stale = deferred<boolean>();
    controller.start();
    restarted = createScheduleWakePublisher({
      ...wakeOptions,
      publish: controller.update,
    })!;
    restarted.link.connected(port(stale.promise));
    restarted.start();
    expect(wire).toEqual(["attended"]);
    restarted.link.disconnected();
    restarted.link.connected(port(Promise.resolve(false)));
    stale.resolve(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wire).toEqual(["attended", "attended", "set"]);
    expect(readFileSync(file, "utf8").trim()).toBe("true");
    restarted.link.connected(port(Promise.resolve(true)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wire).toEqual(["attended", "attended", "set", "attended", "set"]);
    expect(readFileSync(file, "utf8").trim()).toBe("false");
    expect(after).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  } finally {
    draining.mockRestore();
    run.stop();
    controller.stop();
    restarted?.stop();
    client.terminate();
    server.close();
    await closed;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
