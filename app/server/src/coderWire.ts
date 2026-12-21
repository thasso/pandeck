/** Coder client 1.22 contracts. No Coder credential, HTTP or tool dependencies. */
import type {
  CoderAddedParameter,
  CoderAnswer,
  CoderAnswers,
  CoderBuild,
  CoderChoices,
  CoderConfig,
  CoderEffects,
  CoderFailureCode,
  CoderForm,
  CoderParameter,
  CoderParameterChange,
  CoderParameterLabel,
  CoderPrepare,
  CoderPreset,
  CoderProposal,
  CoderTemplate,
  CoderVersion,
  CoderVersionRef,
  CoderWorkspace,
  GatewayUiCoderConnection,
} from "../../shared/gatewayUi.ts";

// Leave 1 KiB for worker framing inside the edge's 2 MiB message limit.
export const CODER_REQUEST_BYTES = (2 * 1024 - 1) * 1024;
export const CODER_ANSWER_BYTES = 4 * 1024 * 1024;
export const PARAMETER_LIMIT = 64;
export const VALUE_LIMIT = 4 * 1024;
const NAME_LIMIT = 128;

interface CoderClientAnswers extends CoderAnswers {
  status: { status: GatewayUiCoderConnection };
}
type Requests = {
  status: object;
  list: object;
  templates: object;
  get: { workspaceId: string };
  start: { workspaceId: string };
  extend: { workspaceId: string; hours: number };
  versions: { templateId: string };
  presets: { versionId: string };
  form: { versionId: string; presetId?: string; choices?: CoderChoices };
  config: { workspaceId: string; versionId?: string; changes?: CoderChoices };
  prepare: CoderPrepare;
  apply: { proposal: CoderProposal };
};
export type CoderOp = keyof CoderClientAnswers;
type Request = { [Op in CoderOp]: { op: Op } & Requests[Op] }[CoderOp];
export type CoderClientRequest<K extends CoderOp = CoderOp> = Request & {
  op: K;
};
type Success<K extends CoderOp> = {
  [Op in K]: { ok: true; op: Op } & CoderClientAnswers[Op];
}[K];
export type CoderClientAnswer<K extends CoderOp = CoderOp> =
  Success<K> | Extract<CoderAnswer, { ok: false }>;

export function coderOrigin(value: string): URL | undefined {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value && url.port !== "0"
    ? url
    : undefined;
}

export function isCoderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 36 &&
    value !== "00000000-0000-0000-0000-000000000000" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  );
}

export function isWorkspaceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,30}[a-zA-Z0-9])?(?![\s\S])/.test(value)
  );
}

export function isParameterName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && text(value);
}

export function displayableValue(value: string): boolean {
  return Buffer.byteLength(value) <= VALUE_LIMIT && !/\p{Cc}/u.test(value);
}

export const workspaceStatuses = [
  "pending",
  "starting",
  "running",
  "stopping",
  "stopped",
  "failed",
  "canceling",
  "canceled",
  "deleting",
  "deleted",
] as const;

export const coderParameterTypes = [
  "string",
  "number",
  "bool",
  "list(string)",
] as const;
export const coderFormTypes = [
  "",
  "radio",
  "slider",
  "input",
  "dropdown",
  "checkbox",
  "switch",
  "multi-select",
  "tag-select",
  "textarea",
] as const;

export function isCoderDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)(?![\s\S])/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  );
}

type Check<T> = (value: unknown) => value is T;
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** An exact shape. Optional fields still have to pass their checks when present. */
function shape<T>(
  fields: { [K in keyof T]-?: Check<T[K]> },
  optional: readonly (keyof T)[] = [],
): Check<T> {
  const checks = Object.entries<Check<unknown>>(fields);
  const opt = new Set<PropertyKey>(optional);
  return (value): value is T => {
    const row = record(value);
    return (
      !!row &&
      Object.keys(row).every((key) => Object.hasOwn(fields, key)) &&
      checks.every(([key, check]) =>
        Object.hasOwn(row, key) ? check(row[key]) : opt.has(key),
      )
    );
  };
}
function oneOf<const T extends string | number | boolean>(
  ...values: T[]
): Check<T> {
  return (value): value is T => values.includes(value as T);
}
function nullable<T>(check: Check<T>): Check<T | null> {
  return (value): value is T | null => value === null || check(value);
}
function array<T>(check: Check<T>, max?: number): Check<T[]> {
  return (value): value is T[] =>
    Array.isArray(value) &&
    (max === undefined || value.length <= max) &&
    value.every(check);
}
function byName<T extends { name: string }>(check: Check<T>): Check<T[]> {
  const rows = array(check, PARAMETER_LIMIT);
  return (value): value is T[] =>
    rows(value) && new Set(value.map(({ name }) => name)).size === value.length;
}
const textLimit =
  (limit: number): Check<string> =>
  (value): value is string =>
    typeof value === "string" &&
    value.length <= limit &&
    !/\p{Cc}/u.test(value);
const text = textLimit(NAME_LIMIT);
const description = textLimit(500);
const parameterValue: Check<string> = (value): value is string =>
  typeof value === "string" && displayableValue(value);
const username: Check<string> = (value): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(value);
const integer: Check<number> = (value): value is number =>
  Number.isSafeInteger(value);
const positive: Check<number> = (value): value is number =>
  integer(value) && value > 0;
const bool: Check<boolean> = (value): value is boolean =>
  typeof value === "boolean";
const label = { name: isParameterName, displayName: text };
const addedFields = { ...label, value: nullable(parameterValue), masked: bool };
const addedRow = shape<CoderAddedParameter>(addedFields);
const added: Check<CoderAddedParameter> = (
  value,
): value is CoderAddedParameter =>
  addedRow(value) && (!value.masked || value.value === null);
const versionRef = { id: isCoderId, name: text };
const status = oneOf(...workspaceStatuses);
const runningOrStopped = oneOf("running", "stopped");
const transition = oneOf("start", "stop", "delete");
const common = {
  v: oneOf(1),
  deploymentUrl: (value: unknown): value is string =>
    typeof value === "string" && !!coderOrigin(value),
  coderUserId: isCoderId,
  coderUsername: username,
};
const target = {
  workspaceId: isCoderId,
  workspaceName: isWorkspaceName,
  latestBuildId: isCoderId,
  status,
};
type Create = Extract<CoderProposal, { operation: "create" }>;
const effectiveRow = shape<Create["effective"][number]>({
  ...addedFields,
  source: oneOf("choice", "preset", "default"),
});
const create = shape<Create>({
  ...common,
  operation: oneOf("create"),
  impact: oneOf("create_start"),
  name: isWorkspaceName,
  templateId: isCoderId,
  templateName: text,
  versionId: isCoderId,
  versionName: text,
  presetId: nullable(isCoderId),
  presetName: nullable(text),
  choices: byName(shape({ name: isParameterName, value: parameterValue })),
  effective: byName(effectiveRow),
});
const configure = shape<Extract<CoderProposal, { operation: "configure" }>>({
  ...common,
  ...target,
  operation: oneOf("configure"),
  impact: oneOf("restart_active", "start_version"),
  templateId: isCoderId,
  status: runningOrStopped,
  fromVersion: shape<CoderVersionRef>(versionRef),
  toVersion: shape<CoderVersionRef>(versionRef),
  activeVersionId: isCoderId,
  changes: byName(
    shape<CoderParameterChange>({
      ...label,
      from: nullable(parameterValue),
      to: parameterValue,
    }),
  ),
  added: byName(addedRow),
  removed: byName(shape<CoderParameterLabel>(label)),
});
const stop = shape<Extract<CoderProposal, { operation: "stop" }>>({
  ...common,
  ...target,
  operation: oneOf("stop"),
  impact: oneOf("stop"),
});
const remove = shape<Extract<CoderProposal, { operation: "delete" }>>({
  ...common,
  ...target,
  operation: oneOf("delete"),
  impact: oneOf("delete"),
  templateName: text,
});

export function isCoderProposal(value: unknown): value is CoderProposal {
  return create(value) || configure(value) || stop(value) || remove(value);
}

const buildFields = { id: isCoderId, number: positive, status, transition };
const workspace = shape<CoderWorkspace>({
  id: isCoderId,
  name: isWorkspaceName,
  templateId: isCoderId,
  templateName: text,
  templateDisplayName: text,
  outdated: bool,
  dormant: bool,
  automaticUpdates: oneOf("always", "never"),
  requireActiveVersion: bool,
  latestBuild: shape<CoderWorkspace["latestBuild"]>(
    {
      ...buildFields,
      versionId: isCoderId,
      versionName: text,
      createdAt: isCoderDate,
      deadline: isCoderDate,
      maxDeadline: isCoderDate,
    },
    ["deadline", "maxDeadline"],
  ),
});
const template = shape<CoderTemplate>({
  id: isCoderId,
  name: text,
  displayName: text,
  description,
  activeVersionId: isCoderId,
  requireActiveVersion: bool,
  deprecated: bool,
});
const version = shape<CoderVersion>({
  ...versionRef,
  createdAt: isCoderDate,
  active: bool,
});
const presetValue = shape({ name: isParameterName, value: parameterValue });
const presetMasked = shape({ name: isParameterName, masked: oneOf(true) });
const presetChoice: Check<CoderPreset["values"][number]> = (
  value,
): value is CoderPreset["values"][number] =>
  presetValue(value) || presetMasked(value);
const preset = shape<CoderPreset>({
  id: isCoderId,
  name: text,
  description,
  default: bool,
  values: byName(presetChoice),
});
const option = shape({
  name: text,
  description: textLimit(200),
  value: parameterValue,
});
const parameterRow = shape<CoderParameter>(
  {
    ...label,
    description,
    type: oneOf(...coderParameterTypes),
    formType: oneOf(...coderFormTypes),
    mutable: bool,
    required: bool,
    ephemeral: bool,
    masked: bool,
    order: integer,
    options: array(option, 128),
    validation: shape<CoderParameter["validation"]>(
      {
        min: integer,
        max: integer,
        monotonic: oneOf("increasing", "decreasing"),
        regex: parameterValue,
      },
      ["min", "max", "monotonic", "regex"],
    ),
    value: parameterValue,
    default: parameterValue,
  },
  ["value", "default"],
);
const parameter: Check<CoderParameter> = (value): value is CoderParameter =>
  parameterRow(value) &&
  (!(value.masked || value.ephemeral) ||
    (value.masked &&
      value.value === undefined &&
      value.default === undefined &&
      value.options.length === 0 &&
      Object.keys(value.validation).length === 0));
const diagnostic = shape<CoderForm["diagnostics"][number]>(
  {
    severity: oneOf("warning", "error"),
    code: (value): value is string =>
      typeof value === "string" && /^[a-z0-9_.-]{1,64}(?![\s\S])/.test(value),
    parameter: isParameterName,
  },
  ["code", "parameter"],
);
const form = { parameters: byName(parameter), diagnostics: array(diagnostic) };
const problemCodes = [
  "coder_previous_invalid",
  "coder_form_error",
  "coder_immutable",
  "coder_monotonic",
  "coder_unsupported_parameter",
] as const;
const problem = shape<CoderConfig["problems"][number]>(
  { code: oneOf(...problemCodes), parameter: isParameterName },
  ["parameter"],
);
export const isCoderFailureCode = oneOf<CoderFailureCode>(
  ...problemCodes,
  "invalid_params",
  "coder_not_configured",
  "coder_not_connected",
  "coder_reconnect",
  "vault_locked",
  "vault_unavailable",
  "integration_rejected",
  "coder_forbidden",
  "coder_gone",
  "coder_conflict",
  "coder_refused",
  "coder_unavailable",
  "coder_unexpected",
  "coder_not_owner",
  "coder_busy",
  "coder_changed",
  "coder_name_taken",
  "coder_not_stopped",
  "coder_start_needs_stop",
  "coder_start_would_update",
  "coder_not_running",
  "coder_extend_limit",
  "coder_not_configurable",
  "coder_not_stoppable",
  "coder_not_deletable",
  "coder_stop_first",
  "coder_requires_active",
  "coder_no_change",
  "coder_form_error",
);
const failure = shape<{
  ok: false;
  code: CoderFailureCode;
  effects?: CoderEffects;
}>(
  {
    ok: oneOf(false),
    code: (value): value is CoderFailureCode =>
      value !== "coder_form_error" && isCoderFailureCode(value),
    effects: oneOf("none", "possible"),
  },
  ["effects"],
);
const formError = shape<{ ok: false; code: "coder_form_error" } & CoderForm>({
  ok: oneOf(false),
  code: oneOf("coder_form_error"),
  ...form,
});
const connectionStatus: Check<GatewayUiCoderConnection> = (
  value,
): value is GatewayUiCoderConnection =>
  shape({ configured: oneOf(false) })(value) ||
  shape({ configured: oneOf(true), problem: oneOf("reconnect") })(value) ||
  shape<{ configured: true; username: string; problem?: "rejected" }>(
    {
      configured: oneOf(true),
      username,
      problem: oneOf("rejected"),
    },
    ["problem"],
  )(value);
const shownProposal: Check<CoderProposal> = (value): value is CoderProposal =>
  isCoderProposal(value) &&
  (value.operation === "create"
    ? value.effective.every(({ masked, value }) => !masked || value === null)
    : value.operation !== "configure" ||
      value.added.every(({ masked, value }) => !masked || value === null));
const workspaceRef = { workspaceId: isCoderId, workspaceName: isWorkspaceName };
const queued = {
  ...workspaceRef,
  outcome: oneOf("queued"),
  build: shape<CoderBuild>(buildFields),
};
const success: { [K in CoderOp]: Check<Success<K>> } = {
  status: shape({
    ok: oneOf(true),
    op: oneOf("status"),
    status: connectionStatus,
  }),
  list: shape({
    ok: oneOf(true),
    op: oneOf("list"),
    workspaces: array(workspace, 100),
    truncated: bool,
  }),
  get: shape({ ok: oneOf(true), op: oneOf("get"), workspace }),
  templates: shape({
    ok: oneOf(true),
    op: oneOf("templates"),
    templates: array(template),
  }),
  versions: shape({
    ok: oneOf(true),
    op: oneOf("versions"),
    versions: array(version),
  }),
  presets: shape({
    ok: oneOf(true),
    op: oneOf("presets"),
    presets: array(preset, 100),
  }),
  form: shape({ ok: oneOf(true), op: oneOf("form"), ...form }),
  config: shape({
    ok: oneOf(true),
    op: oneOf("config"),
    ...form,
    status: runningOrStopped,
    fromVersion: shape<CoderVersionRef>(versionRef),
    toVersion: shape<CoderVersionRef>(versionRef),
    activeVersionId: isCoderId,
    problems: array(problem),
    added: byName(added),
    removed: byName(shape<CoderParameterLabel>(label)),
  }),
  prepare: shape({
    ok: oneOf(true),
    op: oneOf("prepare"),
    proposal: shownProposal,
  }),
  start: shape({ ok: oneOf(true), op: oneOf("start"), ...queued }),
  extend: shape({
    ok: oneOf(true),
    op: oneOf("extend"),
    ...workspaceRef,
    outcome: oneOf("extended"),
    deadline: isCoderDate,
  }),
  apply: shape({
    ok: oneOf(true),
    op: oneOf("apply"),
    ...queued,
    operation: oneOf("create", "configure", "stop", "delete"),
    impact: oneOf(
      "create_start",
      "restart_active",
      "start_version",
      "stop",
      "delete",
    ),
  }),
};

function matchesPrepare(input: CoderPrepare, proposal: CoderProposal): boolean {
  if (proposal.operation === "create" && input.operation === "create")
    return (
      proposal.name === input.name &&
      proposal.versionId === input.versionId &&
      proposal.presetId === (input.presetId ?? null) &&
      proposal.choices.length === Object.keys(input.choices).length &&
      proposal.choices.every(
        ({ name, value }) =>
          Object.hasOwn(input.choices, name) && input.choices[name] === value,
      )
    );
  if (
    proposal.operation === "create" ||
    input.operation === "create" ||
    proposal.operation !== input.operation ||
    proposal.workspaceId !== input.workspaceId
  )
    return false;
  return (
    proposal.operation !== "configure" ||
    (input.operation === "configure" &&
      (input.versionId === undefined ||
        proposal.toVersion.id === input.versionId) &&
      proposal.changes.every(
        ({ name, to }) =>
          Object.hasOwn(input.changes, name) && input.changes[name] === to,
      ))
  );
}

/** Reject a malformed or mismatched response as a whole; never return unexpected fields. */
export function coderAnswerMatches<K extends CoderOp>(
  request: CoderClientRequest<K>,
  value: unknown,
): value is CoderClientAnswer<K> {
  if (failure(value) || (request.op === "form" && formError(value)))
    return true;
  const answerCheck: Check<Success<CoderOp>> = success[request.op];
  return answerCheck(value) && matchesTarget(request, value);
}

function matchesTarget(request: Request, value: Success<CoderOp>): boolean {
  switch (value.op) {
    case "get":
      return request.op === "get" && value.workspace.id === request.workspaceId;
    case "config":
      return (
        request.op === "config" &&
        (request.versionId === undefined ||
          value.toVersion.id === request.versionId)
      );
    case "start":
      return (
        request.op === "start" &&
        value.workspaceId === request.workspaceId &&
        value.build.transition === "start"
      );
    case "extend":
      return (
        request.op === "extend" && value.workspaceId === request.workspaceId
      );
    case "prepare":
      return (
        request.op === "prepare" && matchesPrepare(request, value.proposal)
      );
    case "apply": {
      if (request.op !== "apply") return false;
      const { proposal } = request;
      const expected =
        proposal.impact === "delete"
          ? "delete"
          : proposal.impact === "stop" || proposal.impact === "restart_active"
            ? "stop"
            : "start";
      return (
        value.operation === proposal.operation &&
        value.impact === proposal.impact &&
        value.build.transition === expected &&
        (proposal.operation === "create"
          ? value.workspaceName === proposal.name
          : value.workspaceId === proposal.workspaceId &&
            value.workspaceName === proposal.workspaceName)
      );
    }
    default:
      return true;
  }
}
