import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ScheduleWakeStatus } from "@assistant/shared";
import { createPrivateJsonFile } from "../privateJsonFile.ts";

type Reason = Extract<ScheduleWakeStatus, { state: "unavailable" }>["reason"];
type ScheduledStart = { buildId: string; dueAtMs: number; attended: boolean };
type ConnectionPort = {
  set: (
    input: { dueAtMs: number | null; bootId: string },
    signal: AbortSignal,
  ) => {
    answer: Promise<
      | { status: ScheduleWakeStatus; scheduledStart?: ScheduledStart }
      | undefined
    >;
    retired: Promise<void>;
  };
  attended: (bootId: string, signal: AbortSignal) => Promise<boolean>;
  release: (
    input: { buildId: string; bootId: string },
    signal: AbortSignal,
  ) => Promise<boolean>;
};

// null is a connected edge older than 1.23. Only the current link calls disconnect.
export interface ScheduleWakeLink {
  connected(port: ConnectionPort | null): void;
  disconnected(revoked?: boolean): void;
}

export type ScheduleWakeSnapshot = {
  status: ScheduleWakeStatus | null;
  bootId: string;
  attendedThisBoot: boolean;
  connection?: { generation: number } & (
    | { scheduledStart?: undefined }
    | { scheduledStart: ScheduledStart; release: () => Promise<boolean> }
  );
};
type Connection = {
  port: ConnectionPort;
  lifetime: AbortController;
  generation: number;
  inFlight: boolean;
  sent?: Desired;
  attendanceSent: number;
  attending?: number;
  scheduledStart?: ScheduledStart;
};
type Desired = { dueAtMs: number | null };

function unavailable(reason: Reason): ScheduleWakeStatus {
  return { state: "unavailable", reason, remembered: false };
}

function readPending(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error("Invalid attendance bit");
  return value;
}

export function createScheduleWakePublisher(options: {
  enabled: boolean;
  clientMode: boolean;
  dataDir: string;
  store: {
    paused(): boolean;
    earliestDueAtMs(): number | undefined;
    onWrite(listener: () => void): () => void;
  };
  onSettingsChange: (listener: () => void) => () => void;
  publish: (snapshot: ScheduleWakeSnapshot) => void;
  log: (diagnostic: string) => void;
}) {
  if (!options.enabled) return undefined;
  const bootId = randomBytes(16).toString("hex");
  const file = options.clientMode
    ? createPrivateJsonFile(
        join(options.dataDir, "schedule-wake-attendance.json"),
        "Schedule wake attendance",
      )
    : undefined;
  let pending = false;
  try {
    pending = file?.read(readPending) ?? false;
  } catch {
    pending = true;
    options.log("scheduleWake: attendance_state_read");
  }
  // 0 means no veto. The first actual interaction can supersede an inherited
  // veto, so an earlier acknowledgement cannot clear the new pending bit.
  let veto = Number(pending);
  let interacted = false;
  let stopped = false;
  let started = false;
  let off: (() => void)[] = [];
  let generation = 0;
  let opened: Connection | undefined;
  let desired: Desired | undefined;
  let connectionReason: Reason = options.clientMode
    ? "gateway_unavailable"
    : "not_client_mode";
  let status: ScheduleWakeStatus | null = unavailable(connectionReason);

  function publish(): void {
    if (!started) return;
    const peer = opened;
    const start = peer?.scheduledStart;
    options.publish({
      status,
      bootId,
      attendedThisBoot: veto > 0,
      ...(peer && {
        connection: start
          ? {
              generation: peer.generation,
              scheduledStart: start,
              async release() {
                // The receipt can expire without the underlying link closing.
                if (
                  stopped ||
                  opened !== peer ||
                  peer.scheduledStart !== start ||
                  veto > 0 ||
                  start.attended
                )
                  return false;
                return peer.port.release(
                  { buildId: start.buildId, bootId },
                  peer.lifetime.signal,
                );
              },
            }
          : { generation: peer.generation },
      }),
    });
  }

  function writePending(value: boolean): void {
    try {
      file?.write(value);
      pending = value;
    } catch {
      options.log("scheduleWake: attendance_state_write");
    }
  }

  function sync(): void {
    const peer = opened;
    const next = desired;
    if (
      !peer ||
      !next ||
      !started ||
      stopped ||
      peer.inFlight ||
      peer.attending !== undefined ||
      peer.sent === next
    )
      return;
    peer.inFlight = true;
    peer.sent = next;
    void sendSet(peer, next);
  }

  async function sendSet(peer: Connection, next: Desired) {
    const call = peer.port.set(
      { dueAtMs: next.dueAtMs, bootId },
      peer.lifetime.signal,
    );
    const answer = await call.answer;
    if (!stopped && opened === peer && desired === next) {
      status = answer?.status ?? unavailable("gateway_unavailable");
      if (answer?.scheduledStart)
        peer.scheduledStart = { ...answer.scheduledStart };
      else delete peer.scheduledStart;
      publish();
    }
    // Timeout ends the local wait, not necessarily the wire request. Do not
    // send another set on this connection until the first request retires.
    await call.retired;
    peer.inFlight = false;
    if (opened === peer) sync();
  }

  function announceAttendance(peer: Connection): void {
    if (veto === peer.attendanceSent) return;
    const version = veto;
    peer.attendanceSent = version;
    peer.attending = version;
    void peer.port.attended(bootId, peer.lifetime.signal).then((ack) => {
      if (stopped || opened !== peer || peer.attending !== version) return;
      delete peer.attending;
      if (ack && pending) writePending(false);
      sync();
    });
  }

  function readDue(newConnection = false): void {
    if (!started || stopped || !options.clientMode) return;
    let next: number | null;
    try {
      next = options.store.paused()
        ? null
        : (options.store.earliestDueAtMs() ?? null);
      if (next !== null && !Number.isSafeInteger(next))
        throw new Error("Invalid Schedule instant");
    } catch {
      desired = undefined;
      if (opened) delete opened.scheduledStart;
      status = unavailable("local_state");
      publish();
      return;
    }
    if (desired?.dueAtMs !== next) {
      // Identity is the desired sequence. Even A → B → A invalidates A's
      // earlier answer; the edge has not confirmed the current publication.
      desired = { dueAtMs: next };
      if (opened) {
        delete opened.scheduledStart;
        status = null;
      } else status = unavailable(connectionReason);
      publish();
    } else if (newConnection) publish();
    sync();
  }

  function endPeer(): void {
    const peer = opened;
    opened = undefined;
    peer?.lifetime.abort();
  }

  const link: ScheduleWakeLink = {
    connected(port) {
      if (!options.clientMode || stopped) return;
      endPeer();
      connectionReason = port ? "gateway_unavailable" : "old_gateway";
      if (port) {
        opened = {
          port,
          generation: ++generation,
          lifetime: new AbortController(),
          inFlight: false,
          attendanceSent: 0,
        };
        announceAttendance(opened);
      }
      status = port ? null : unavailable(connectionReason);
      if (port && started) readDue(true);
      else publish();
    },
    disconnected(revoked) {
      if (!options.clientMode || stopped) return;
      endPeer();
      connectionReason = revoked ? "client_revoked" : "gateway_unavailable";
      status = unavailable(connectionReason);
      publish();
    },
  };

  return {
    link,
    noteDeliberateInteraction() {
      // Existing browser sockets remain open during drain. Keep the veto for
      // the next boot even though stop() has already retired the transport.
      if (!file || interacted) return;
      interacted = true;
      veto++;
      pending = true;
      writePending(true);
      publish();
      if (!stopped && opened) announceAttendance(opened);
    },
    start() {
      if (started || stopped) return;
      started = true;
      if (options.clientMode) {
        off = [
          options.store.onWrite(readDue),
          options.onSettingsChange(readDue),
        ];
        readDue();
      } else publish();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      endPeer();
      for (const unsubscribe of off) unsubscribe();
      off = [];
      status = null;
      publish();
    },
  };
}
