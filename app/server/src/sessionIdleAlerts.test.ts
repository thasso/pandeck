import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  createIdleAlertGate,
  IDLE_ALERT_GRACE_MS,
  type AwaitedBackgroundWork,
  type HeldAlert,
  type IdleAlertHost,
} from "./sessionIdleAlerts.ts";
import type { AppWebPushNotification } from "./webPush.ts";

const HOLD_MS = 10 * 60_000;

interface World {
  running: boolean;
  deliveryPending: boolean;
  autoApprovalPending: boolean;
  background: AwaitedBackgroundWork[];
  attended: boolean;
  exists: boolean;
  sent: AppWebPushNotification[];
}

function setup() {
  const world: World = {
    running: false,
    deliveryPending: false,
    autoApprovalPending: false,
    background: [],
    attended: false,
    exists: true,
    sent: [],
  };
  const host: IdleAlertHost = {
    exists: () => world.exists,
    running: () => world.running,
    deliveryPending: () => world.deliveryPending,
    autoApprovalPending: () => world.autoApprovalPending,
    awaitedBackgroundWork: () => world.background,
    attended: () => world.attended,
    backgroundHoldMs: () => HOLD_MS,
    send: async (notification) => {
      world.sent.push(notification);
    },
  };
  return { world, gate: createIdleAlertGate(host) };
}

function alert(title: string, failed = false): HeldAlert {
  return {
    notification: { title, body: "Session", navigatePath: "/s/1" },
    failed,
    waiting: (label) => ({
      title: "Waiting on background work",
      body: `Session — ${label}`,
      navigatePath: "/s/1",
    }),
  };
}

/** One provider run, as the runtime reports it: start, then completion. */
function run(
  gate: ReturnType<typeof setup>["gate"],
  world: World,
  earned?: HeldAlert,
) {
  world.running = true;
  gate.runStarted("s1");
  world.running = false;
  gate.runCompleted("s1", earned?.failed ? "error" : "end");
  if (earned) gate.hold("s1", earned);
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

const titles = (world: World) => world.sent.map((n) => n.title);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("sends a held alert once the session stays idle for the grace window", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS - 1);
  assert.deepEqual(titles(world), []);
  await advance(1);
  assert.deepEqual(titles(world), ["Turn finished"]);
  assert.equal(gate.holds("s1"), false);
});

test("a chain of queued turns ends in ONE alert", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  // A queued prompt drains before the grace window runs out.
  await advance(1_000);
  run(gate, world); // an intermediate peer wake earns nothing itself
  await advance(1_000);
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn finished"]);
});

test("a run in flight when the grace window ends waits for its completion", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  // The next run started, but its start was not observed before the timer.
  world.running = true;
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
  world.running = false;
  gate.runCompleted("s1", "end");
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn finished"]);
});

test("a failure in the chain is never downgraded by a later success", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn failed", true));
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn failed"]);
});

test("owed delivery and pending auto-approvals keep the alert held", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  world.autoApprovalPending = true;
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
  // The approval executed and its outcome is queued for the agent.
  world.autoApprovalPending = false;
  world.deliveryPending = true;
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
  // The outcome turn runs; that is the end of the chain.
  world.deliveryPending = false;
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn finished"]);
});

test("delivery that never admits a turn cannot hold the alert past the cap", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  world.deliveryPending = true;
  await advance(HOLD_MS - IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn finished"]);
});

test("awaited background work holds until its wake-up turn ends", async () => {
  const { world, gate } = setup();
  world.background = [{ label: "pnpm test" }];
  run(gate, world, alert("Turn finished"));
  await advance(3 * 60_000);
  assert.deepEqual(titles(world), []);
  // The work exits and wakes the session.
  world.background = [];
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), ["Turn finished"]);
});

test("at the cap, awaited background work alerts as still waiting", async () => {
  const { world, gate } = setup();
  world.background = [{ label: "pnpm test" }];
  run(gate, world, alert("Turn finished"));
  await advance(HOLD_MS - 1);
  assert.deepEqual(titles(world), []);
  await advance(1);
  assert.deepEqual(world.sent, [
    {
      title: "Waiting on background work",
      body: "Session — pnpm test",
      navigatePath: "/s/1",
    },
  ]);
  // When the work later wakes the session, its turn is a fresh result.
  world.background = [];
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), [
    "Waiting on background work",
    "Turn finished",
  ]);
});

test("a session someone is watching in a focused window drops its alert", async () => {
  const { world, gate } = setup();
  world.attended = true;
  run(gate, world, alert("Turn finished"));
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
  assert.equal(gate.holds("s1"), false);
});

test("a block alert, a Stop, or a deleted session clears the held alert", async () => {
  const { world, gate } = setup();
  run(gate, world, alert("Turn finished"));
  gate.blocked("s1");
  await advance(IDLE_ALERT_GRACE_MS);

  run(gate, world, alert("Turn finished"));
  gate.runStarted("s1");
  gate.runCompleted("s1", "aborted");
  await advance(IDLE_ALERT_GRACE_MS);

  run(gate, world, alert("Turn finished"));
  world.exists = false;
  await advance(IDLE_ALERT_GRACE_MS);
  assert.deepEqual(titles(world), []);
});

test("busy covers running, owed delivery, auto-approvals and awaited work", () => {
  const { world, gate } = setup();
  assert.equal(gate.busy("s1"), false);
  for (const key of [
    "running",
    "deliveryPending",
    "autoApprovalPending",
  ] as const) {
    world[key] = true;
    assert.equal(gate.busy("s1"), true, key);
    world[key] = false;
  }
  world.background = [{ label: "check watch" }];
  assert.equal(gate.busy("s1"), true);
});
