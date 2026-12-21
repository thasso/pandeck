import {
  GATEWAY_UI_CSRF_HEADER,
  type CoderAnswer,
  type CoderAnswers,
  type CoderChoices,
  type CoderFailureCode,
  type CoderForm,
  type CoderPrepare,
  type CoderProposal,
} from "@assistant/shared/gatewayUi";
import { GatewayApiError } from "./gatewayApi.ts";

const CHECK_FIRST =
  "Coder may have accepted this. Check the workspace before trying again.";
const TEXT: Record<CoderFailureCode, string> = {
  invalid_params: "Check the workspace name, version and parameter values.",
  coder_not_configured:
    "This gateway no longer offers Coder workspaces. Reload the page.",
  coder_not_connected: "Connect your Coder account first.",
  coder_reconnect: "Reconnect your Coder account to continue.",
  vault_locked: "The gateway's vault is locked. Ask its operator to unlock it.",
  vault_unavailable: "The gateway's vault did not answer.",
  integration_rejected:
    "Coder did not accept the token. Check it or replace it.",
  coder_forbidden:
    "Coder denied the request. Check the token's permissions and the template's policy.",
  coder_gone:
    "This item no longer exists or is not available to your Coder account. Refresh the list.",
  coder_conflict:
    "The request conflicts with the current Coder state. Refresh before trying again.",
  coder_refused:
    "Coder refused the request. Check the workspace or template settings.",
  coder_unavailable: "Coder did not answer.",
  coder_unexpected: "Coder returned an answer the gateway could not use.",
  coder_not_owner: "This workspace is not available to your Coder account.",
  coder_busy:
    "Another Coder change is in progress. Check the workspace before trying again.",
  coder_changed:
    "Coder changed since you reviewed the proposal. Refresh and review a new proposal.",
  coder_name_taken: "You already have a workspace with that name.",
  coder_not_stopped:
    "Start is available only for stopped workspaces that are not dormant.",
  coder_start_needs_stop:
    "Stop the failed build before starting the workspace again.",
  coder_start_would_update:
    "Starting would change the version. Use Configure to review the update.",
  coder_not_running: "Only running workspaces can be extended.",
  coder_extend_limit:
    "The extension would exceed the allowed deadline, or the workspace has no extendable deadline.",
  coder_not_configurable:
    "This workspace cannot be configured in its current state.",
  coder_not_stoppable: "This workspace cannot be stopped in its current state.",
  coder_not_deletable:
    "Wait for the current build to settle before deleting the workspace.",
  coder_stop_first:
    "Stop the workspace before choosing a version other than the active version.",
  coder_requires_active:
    "Choose the active version. This workspace's policy requires it.",
  coder_no_change:
    "Choose another version or change a parameter before reviewing.",
  coder_previous_invalid:
    "Coder could not evaluate the previous configuration on this version. Choose another version or check the template in Coder.",
  coder_form_error:
    "Coder could not evaluate these parameter choices. Check the fields below.",
  coder_immutable: "This parameter cannot change on an existing workspace.",
  coder_monotonic:
    "This value cannot move in that direction from the current configuration.",
  coder_unsupported_parameter:
    "One of these choices is no longer available or cannot be set here.",
};

export function coderMessage(
  code: string | undefined,
  fallback = "The gateway could not load Coder.",
): string {
  if (code && Object.hasOwn(TEXT, code)) return TEXT[code as CoderFailureCode];
  switch (code) {
    case "signed_out":
      return "Your gateway session ended. Reload the page and sign in again.";
    case "coder_name_mismatch":
      return "The typed name did not exactly match the workspace name.";
    case "bad_request":
    case "integration_invalid":
      return "Paste the access token Coder showed when you created it.";
    case "integration_unreachable":
      return TEXT.coder_unavailable;
    case "integration_busy":
      return "Another change to your Coder connection is still in progress.";
    case "vault_unsealed":
      return "This gateway does not seal credentials, so it cannot store a Coder token. Ask its operator.";
    default:
      return fallback;
  }
}

export function coderError(error: unknown, fallback?: string) {
  return coderMessage(
    error instanceof GatewayApiError ? error.code : undefined,
    fallback,
  );
}

// Only a definite apply refusal with no session or account problem can leave
// the current editor open. Listener failures and unknown outcomes never qualify.
export class RecoverableCoderApplyRefusal extends Error {}

function canKeepDraft(code: string | undefined) {
  return (
    code !== undefined &&
    Object.hasOwn(TEXT, code) &&
    code !== "coder_not_configured" &&
    code !== "coder_not_connected" &&
    code !== "coder_reconnect" &&
    code !== "integration_rejected" &&
    code !== "coder_not_owner"
  );
}

type Ok<Op extends keyof CoderAnswers> = Extract<CoderAnswer<Op>, { ok: true }>;

// This is an edge projection, not Coder's response. Transport loss, unusable
// JSON or an unexpected receipt after a write cannot establish effects:none.
async function request<Op extends keyof CoderAnswers>(
  op: Op,
  path: string,
  options: { body?: object; signal?: AbortSignal } = {},
): Promise<Ok<Op> | ({ ok: false; op: "form" } & CoderForm)> {
  const writing = op === "start" || op === "extend" || op === "apply";
  let response: Response;
  let answer: unknown;
  try {
    response = await fetch(`/api/coder/${path}`, {
      credentials: "same-origin",
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.body === undefined
        ? {}
        : {
            method: "POST",
            headers: {
              [GATEWAY_UI_CSRF_HEADER]: "1",
              "content-type": "application/json",
            },
            body: JSON.stringify(options.body),
          }),
    });
    answer = await response.json();
  } catch {
    throw new Error(
      writing ? CHECK_FIRST : "The gateway could not load Coder.",
    );
  }
  if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    const row = answer as Record<string, unknown>;
    if (
      response.ok &&
      row.ok === true &&
      row.op === op &&
      (!writing || usableReceipt(op, row))
    )
      return answer as Ok<Op>;
    if (
      op === "form" &&
      row.ok === false &&
      row.code === "coder_form_error" &&
      Array.isArray(row.parameters) &&
      Array.isArray(row.diagnostics)
    )
      return {
        ok: false,
        op: "form",
        parameters: row.parameters,
        diagnostics: row.diagnostics,
      };
    const code =
      typeof row.code === "string"
        ? row.code
        : typeof row.error === "string"
          ? row.error
          : undefined;
    const reason = coderMessage(code);
    if (!writing) throw new Error(reason);
    if (row.ok === false && row.effects === "none") {
      const message = `Nothing was changed in Coder. ${reason}`;
      if (op === "apply" && canKeepDraft(code))
        throw new RecoverableCoderApplyRefusal(message);
      throw new Error(message);
    }
    // These are listener failures, before an edge operation is invoked.
    if (response.status === 401 && row.error === "signed_out")
      throw new Error(`Nothing was changed in Coder. ${reason}`);
    if (response.status === 403 && row.error === "forbidden")
      throw new Error(
        "Nothing was changed in Coder. Reload the page before trying again.",
      );
  }
  throw new Error(
    writing ? CHECK_FIRST : "The gateway returned an answer it could not use.",
  );
}

function usableReceipt(op: keyof CoderAnswers, row: Record<string, unknown>) {
  if (
    typeof row.workspaceId !== "string" ||
    typeof row.workspaceName !== "string"
  )
    return false;
  if (op === "extend")
    return (
      row.outcome === "extended" &&
      typeof row.deadline === "string" &&
      Number.isFinite(Date.parse(row.deadline))
    );
  if (row.outcome !== "queued" || !row.build || typeof row.build !== "object")
    return false;
  const { id, number, status, transition } = row.build as Record<
    string,
    unknown
  >;
  return (
    typeof id === "string" &&
    typeof status === "string" &&
    (transition === "start" ||
      transition === "stop" ||
      transition === "delete") &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
  );
}

async function call<Op extends Exclude<keyof CoderAnswers, "form">>(
  op: Op,
  path: string,
  options?: { body?: object; signal?: AbortSignal },
): Promise<Ok<Op>> {
  const answer = await request(op, path, options);
  if (!answer.ok)
    throw new Error("The gateway returned an answer it could not use.");
  return answer;
}

function matchesTarget(proposal: CoderProposal, input: CoderPrepare) {
  if (proposal?.v !== 1 || proposal.operation !== input.operation) return false;
  if (input.operation === "create")
    return (
      proposal.operation === "create" &&
      proposal.name === input.name &&
      proposal.versionId === input.versionId &&
      proposal.presetId === (input.presetId ?? null)
    );
  if (
    proposal.operation === "create" ||
    proposal.workspaceId !== input.workspaceId
  )
    return false;
  return (
    input.operation !== "configure" ||
    input.versionId === undefined ||
    (proposal.operation === "configure" &&
      proposal.toVersion?.id === input.versionId)
  );
}

const workspace = (id: string) => `workspaces/${encodeURIComponent(id)}`;
const version = (id: string) => `versions/${encodeURIComponent(id)}`;

export const coderApi = {
  list: (signal: AbortSignal) => call("list", "workspaces", { signal }),
  get: (id: string, signal: AbortSignal) =>
    call("get", workspace(id), { signal }),
  templates: (signal: AbortSignal) =>
    call("templates", "templates", { signal }),
  versions: (id: string, signal: AbortSignal) =>
    call("versions", `templates/${encodeURIComponent(id)}/versions`, {
      signal,
    }),
  presets: (id: string, signal: AbortSignal) =>
    call("presets", `${version(id)}/presets`, { signal }),
  form: (
    id: string,
    body: { presetId?: string; choices: CoderChoices },
    signal: AbortSignal,
  ) => request("form", `${version(id)}/form`, { body, signal }),
  config: (
    id: string,
    body: { versionId: string; changes: CoderChoices },
    signal: AbortSignal,
  ) => call("config", `${workspace(id)}/config`, { body, signal }),
  prepare: async (body: CoderPrepare) => {
    const { proposal } = await call("prepare", "prepare", { body });
    if (!matchesTarget(proposal, body))
      throw new Error(
        "Coder did not return a proposal for this target. Review the change again.",
      );
    return proposal;
  },
  apply: async (proposal: CoderProposal, expectedName: string) => {
    const answer = await call("apply", "apply", {
      body:
        proposal.operation === "delete"
          ? { proposal, expectedName }
          : { proposal },
    });
    const transition =
      proposal.impact === "delete"
        ? "delete"
        : proposal.impact === "stop" || proposal.impact === "restart_active"
          ? "stop"
          : "start";
    if (
      answer.operation !== proposal.operation ||
      answer.impact !== proposal.impact ||
      answer.build.transition !== transition ||
      (proposal.operation === "create"
        ? answer.workspaceName !== proposal.name
        : answer.workspaceId !== proposal.workspaceId)
    )
      throw new Error(CHECK_FIRST);
    return answer;
  },
  start: async (id: string) => {
    const answer = await call("start", `${workspace(id)}/start`, { body: {} });
    if (answer.workspaceId !== id || answer.build.transition !== "start")
      throw new Error(CHECK_FIRST);
    return answer;
  },
  extend: async (id: string, hours: number) => {
    const answer = await call("extend", `${workspace(id)}/extend`, {
      body: { hours },
    });
    if (answer.workspaceId !== id) throw new Error(CHECK_FIRST);
    return answer;
  },
};
