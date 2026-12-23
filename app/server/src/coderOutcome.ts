import type { CoderFailureCode } from "@assistant/shared/gatewayUi";
import type { RemoteCoderApproval } from "./remoteCoder.ts";

type LocalCode = Extract<
  Awaited<ReturnType<RemoteCoderApproval["apply"]>>,
  { outcome: "notSent" }
>["code"];

export const CODER_UNCERTAIN =
  "Coder may have accepted this. Check the workspace before asking again.";

export const coderReason: Readonly<
  Record<CoderFailureCode | LocalCode, string>
> = {
  gateway_unavailable:
    "This Pandeck server is not connected to a client gateway",
  coder_outdated:
    "The connected gateway does not support Coder tools. Ask its operator to update it",
  coder_not_configured:
    "The gateway has not configured Coder workspaces. Ask its operator to configure them",
  coder_not_connected: "Connect your Coder account on the gateway's Coder card",
  coder_reconnect: "Reconnect your Coder account on the gateway's Coder card",
  integration_rejected:
    "Coder rejected the token. Check it or replace it on the gateway's Coder card",
  vault_locked: "The gateway vault is locked. Ask its operator to unlock it",
  vault_unavailable: "The gateway vault did not answer",
  cancelled: "The request was cancelled before it was sent",
  request_too_large: "The Coder request is too large",
  invalid_params: "Check the workspace, version and parameter inputs",
  coder_forbidden:
    "Coder denied the request. Check the token's permissions and template policy",
  coder_gone:
    "This item no longer exists or is not available to your Coder account",
  coder_conflict:
    "The request conflicts with current Coder state. Refresh before deciding what to do",
  coder_refused:
    "Coder refused the request. Check the workspace or template settings",
  coder_unavailable: "Coder did not answer",
  coder_unexpected: "Coder returned an answer the gateway could not use",
  coder_not_owner: "This workspace is not available to your Coder account",
  coder_busy: "Another Coder request is in progress",
  coder_changed: "Coder changed since the proposal was prepared",
  coder_name_taken: "You already have a workspace with that name",
  coder_not_stopped: "Start requires a stopped workspace that is not dormant",
  coder_start_needs_stop:
    "Stop the failed build before starting the workspace again",
  coder_start_would_update:
    "Starting would change the version. Use coder_workspace_manage to propose a configuration change",
  coder_not_running: "Only running workspaces can be extended",
  coder_extend_limit:
    "The extension would exceed the allowed deadline, or the workspace has no extendable deadline",
  coder_not_configurable:
    "This workspace cannot be configured in its current state",
  coder_not_stoppable: "This workspace cannot be stopped in its current state",
  coder_not_deletable:
    "Wait for the current build to settle before deleting the workspace",
  coder_stop_first:
    "Stop the workspace before choosing a version other than the active version",
  coder_requires_active:
    "Select the active version ID. This workspace's policy requires it",
  coder_no_change:
    "Choose another version or change a parameter before proposing",
  coder_previous_invalid:
    "Coder could not evaluate the previous configuration on this version",
  coder_form_error: "Coder could not evaluate these parameter choices",
  coder_immutable: "This parameter cannot change on an existing workspace",
  coder_monotonic:
    "This value cannot move in that direction from the current configuration",
  coder_unsupported_parameter:
    "One of these choices is unavailable or cannot be set here",
};

export function nothingChanged(code: CoderFailureCode | LocalCode): string {
  return `Nothing was changed in Coder: ${coderReason[code]}.`;
}
