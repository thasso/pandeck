import type { ScheduleWakeStatus, ServerMessage } from "@assistant/shared";

let announced: ScheduleWakeStatus | null = null;
let broadcast: ((message: ServerMessage) => void) | undefined;

export function setScheduleWakeBroadcaster(
  send: (message: ServerMessage) => void,
): void {
  broadcast = send;
}

export function publishScheduleWakeStatus(
  status: ScheduleWakeStatus | null,
): void {
  // The publisher also reports connection/attendance edges. Only changed
  // display state belongs on the browser wire.
  if (JSON.stringify(announced) === JSON.stringify(status)) return;
  announced = status;
  broadcast?.({ type: "scheduleWake", status });
}

export function sendScheduleWakeTo(connection: {
  send: (message: ServerMessage) => void;
}): void {
  if (announced) connection.send({ type: "scheduleWake", status: announced });
}
