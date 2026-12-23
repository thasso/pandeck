import type { ScheduleWakeStatus } from "@assistant/shared";

type Unavailable = Extract<ScheduleWakeStatus, { state: "unavailable" }>;
type LastWake = NonNullable<ScheduleWakeStatus["lastWake"]>;

const unavailableCopy: Record<Unavailable["reason"], string> = {
  not_client_mode: "This workspace isn't connected to a client gateway.",
  old_gateway: "The gateway needs an update to wake this workspace.",
  gateway_unavailable: "The gateway didn't confirm the wake setting.",
  client_revoked: "Enroll this workspace with the gateway again.",
  local_state: "Pandeck couldn't read the next Schedule time.",
  not_configured: "The gateway hasn't configured Coder.",
  not_connected: "Connect your Coder account on the gateway.",
  reconnect: "Reconnect your Coder account on the gateway.",
  vault_unavailable: "The gateway can't access the Coder connection right now.",
  not_bound: "The gateway couldn't match this client to a Coder workspace.",
  conflict: "Another client is still linked to this workspace.",
  rebind_needed:
    "The workspace link is no longer valid. Revoke this client on the gateway and enroll it again.",
  state_write: "The gateway couldn't save the wake setting.",
};

const wakeFailures: Partial<Record<NonNullable<LastWake["code"]>, string>> = {
  client_online:
    "Pandeck was online while Coder reported the workspace stopped.",
  state_write: "The gateway couldn't save the wake attempt.",
  coder_busy: "Another Coder operation was in progress.",
  coder_start_needs_stop:
    "Stop the workspace in Coder before it can start again.",
  coder_start_would_update:
    "Coder requires an update before the workspace can start.",
  coder_not_configured: unavailableCopy.not_configured,
  coder_not_connected: unavailableCopy.not_connected,
  coder_reconnect: unavailableCopy.reconnect,
  integration_rejected: unavailableCopy.reconnect,
  vault_locked: unavailableCopy.vault_unavailable,
  vault_unavailable: unavailableCopy.vault_unavailable,
  coder_unavailable: "Coder didn't return a usable response.",
  coder_forbidden: "Coder denied access to the workspace.",
  coder_refused: "Coder refused to start the workspace.",
};

function lastWakeCopy(last: LastWake): string {
  if (last.outcome === "uncertain")
    return "The gateway couldn't confirm whether the last wake started the workspace.";
  if (last.outcome === "missing")
    return "The gateway couldn't find the workspace for the last wake.";
  const detail =
    (last.code && wakeFailures[last.code]) ??
    (last.workspaceStatus ? `The workspace was ${last.workspaceStatus}.` : "");
  return detail ? `The last wake failed. ${detail}` : "The last wake failed.";
}

export function scheduleWakeCopy(
  status: ScheduleWakeStatus | null | undefined,
): string | undefined {
  if (!status) return undefined;
  const last = status.lastWake ? lastWakeCopy(status.lastWake) : undefined;
  if (status.state === "available") return last;
  const remembered = status.remembered
    ? "The gateway saved the current wake setting."
    : status.reason === "gateway_unavailable"
      ? ""
      : "The current wake setting isn't confirmed.";
  return [
    "Schedule wake unavailable.",
    unavailableCopy[status.reason],
    remembered,
    last,
  ]
    .filter(Boolean)
    .join(" ");
}
