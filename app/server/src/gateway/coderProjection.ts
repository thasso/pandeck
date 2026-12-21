/** Allowlisted projections of Coder v2.37.15 JSON. Never spread an upstream object into an answer. */
import type { CoderParameter } from "../../../shared/gatewayUi.ts";
import { isCoderId } from "./coderToken.ts";

export const PARAMETER_LIMIT = 64;
export const VALUE_LIMIT = 4 * 1024;
const NAME_LIMIT = 128;
const PRESET_LIMIT = 100;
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
const parameterTypes = ["string", "number", "bool", "list(string)"] as const;
const formTypes = [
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

export function coderObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  throw new Error("coder_unexpected");
}

/** A Go slice can be null; an absent or differently typed field is not a slice. */
export function coderRows(value: unknown): unknown[] {
  if (value === null) return [];
  if (Array.isArray(value)) return value;
  throw new Error("coder_unexpected");
}

function id(value: unknown): string {
  if (isCoderId(value)) return value;
  throw new Error("coder_unexpected");
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string") throw new Error("coder_unexpected");
  return value.replace(/\p{Cc}/gu, "").slice(0, limit);
}

function bool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  throw new Error("coder_unexpected");
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value === "string" && allowed.includes(value as T))
    return value as T;
  throw new Error("coder_unexpected");
}

export function coderInt(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new Error("coder_unexpected");
}

function date(value: unknown): string {
  if (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)(?![\s\S])/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  )
    return value;
  throw new Error("coder_unexpected");
}

function optionalDate(value: unknown): string | undefined {
  // Coder's Build deadlines are Go time.Time values, not nullable pointers.
  return value == null || value === "0001-01-01T00:00:00Z"
    ? undefined
    : date(value);
}

export function isWorkspaceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,30}[a-zA-Z0-9])?(?![\s\S])/.test(value)
  );
}

export function projectBuildResult(
  value: unknown,
  workspaceId: string,
  ownerId: unknown,
) {
  const build = coderObject(value);
  if (
    build.workspace_id !== workspaceId ||
    build.workspace_owner_id !== ownerId
  )
    throw new Error("coder_unexpected");
  const number = coderInt(build.build_number);
  if (number < 1) throw new Error("coder_unexpected");
  return {
    id: id(build.id),
    number,
    status: oneOf(build.status, workspaceStatuses),
    transition: oneOf(build.transition, ["start", "stop", "delete"] as const),
  };
}

export function projectWorkspace(row: Record<string, unknown>) {
  const workspaceId = id(row.id);
  const build = coderObject(row.latest_build);
  const buildResult = projectBuildResult(build, workspaceId, row.owner_id);
  const deadline = optionalDate(build.deadline);
  const maxDeadline = optionalDate(build.max_deadline);
  const dormantAt = row.dormant_at === null ? null : date(row.dormant_at);
  if (!isWorkspaceName(row.name)) throw new Error("coder_unexpected");
  return {
    id: workspaceId,
    name: row.name,
    templateId: id(row.template_id),
    templateName: text(row.template_name, NAME_LIMIT),
    templateDisplayName: text(row.template_display_name, NAME_LIMIT),
    outdated: bool(row.outdated),
    dormant: dormantAt !== null,
    automaticUpdates: oneOf(row.automatic_updates, [
      "always",
      "never",
    ] as const),
    requireActiveVersion: bool(row.template_require_active_version),
    latestBuild: {
      ...buildResult,
      versionId: id(build.template_version_id),
      versionName: text(build.template_version_name, NAME_LIMIT),
      ...(deadline === undefined ? {} : { deadline }),
      ...(maxDeadline === undefined ? {} : { maxDeadline }),
      createdAt: date(build.created_at),
    },
  };
}

export function projectTemplate(value: unknown) {
  const row = coderObject(value);
  return {
    id: id(row.id),
    name: text(row.name, NAME_LIMIT),
    displayName: text(row.display_name, NAME_LIMIT),
    description: text(row.description, 500),
    activeVersionId: id(row.active_version_id),
    requireActiveVersion: bool(row.require_active_version),
    deprecated: bool(row.deprecated),
  };
}

export function projectVersions(
  value: unknown,
  template: ReturnType<typeof projectTemplate>,
) {
  return coderRows(value).flatMap((value) => {
    const row = coderObject(value);
    if (bool(row.archived)) return [];
    if (row.template_id !== template.id) throw new Error("coder_unexpected");
    const versionId = id(row.id);
    return [
      {
        id: versionId,
        name: text(row.name, NAME_LIMIT),
        createdAt: date(row.created_at),
        active: versionId === template.activeVersionId,
      },
    ];
  });
}

export function isParameterName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= NAME_LIMIT &&
    !/\p{Cc}/u.test(value)
  );
}

function parameterName(value: unknown): string {
  if (isParameterName(value)) return value;
  throw new Error("coder_unexpected");
}

/** Edge only. Preset values are raw until projection after evaluation. */
export function readPresets(value: unknown) {
  const rows = coderRows(value);
  if (rows.length > PRESET_LIMIT) throw new Error("coder_unexpected");
  const ids = new Set<string>();
  return rows.map((value) => {
    const row = coderObject(value);
    const presetId = id(row.ID);
    if (ids.has(presetId)) throw new Error("coder_unexpected");
    ids.add(presetId);
    const parameters = coderRows(row.Parameters);
    if (parameters.length > PARAMETER_LIMIT)
      throw new Error("coder_unexpected");
    const values = new Map<string, string>();
    for (const parameter of parameters) {
      const { Name, Value } = coderObject(parameter);
      const name = parameterName(Name);
      if (
        typeof Value !== "string" ||
        Buffer.byteLength(Value) > VALUE_LIMIT ||
        values.has(name)
      )
        throw new Error("coder_unexpected");
      values.set(name, Value);
    }
    return {
      id: presetId,
      name: text(row.Name, NAME_LIMIT),
      description: text(row.Description, 500),
      default: bool(row.Default),
      values,
    };
  });
}

function nullableValue(value: unknown): string | undefined {
  const field = coderObject(value);
  if (typeof field.valid !== "boolean" || typeof field.value !== "string")
    throw new Error("coder_unexpected");
  return field.valid && displayableValue(field.value) ? field.value : undefined;
}

export function displayableValue(value: string): boolean {
  return Buffer.byteLength(value) <= VALUE_LIMIT && !/\p{Cc}/u.test(value);
}

type Diagnostic = {
  severity: "warning" | "error";
  code?: string;
  parameter?: string;
};

function diagnostics(value: unknown, parameter?: string): Diagnostic[] {
  const rows = coderRows(value);
  if (rows.length > 128) throw new Error("coder_unexpected");
  return rows.map((value) => {
    const row = coderObject(value);
    const severity = oneOf(row.severity, ["warning", "error"] as const);
    const extra = row.extra;
    const code = extra == null ? undefined : coderObject(extra).code;
    return {
      severity,
      ...(typeof code === "string" && /^[a-z0-9_.-]{1,64}(?![\s\S])/.test(code)
        ? { code }
        : {}),
      ...(parameter === undefined ? {} : { parameter }),
    };
  });
}

function validation(value: unknown): CoderParameter["validation"] {
  // The SDK's single-validation projection also uses its first validation.
  const first = coderRows(value)[0];
  if (first === undefined) return {};
  const row = coderObject(first);
  const {
    validation_min,
    validation_max,
    validation_monotonic,
    validation_regex,
  } = row;
  return {
    ...(validation_min == null ? {} : { min: coderInt(validation_min) }),
    ...(validation_max == null ? {} : { max: coderInt(validation_max) }),
    ...(validation_monotonic === "increasing" ||
    validation_monotonic === "decreasing"
      ? { monotonic: validation_monotonic }
      : {}),
    ...(typeof validation_regex === "string" &&
    displayableValue(validation_regex)
      ? { regex: validation_regex }
      : {}),
  };
}

function formOptions(value: unknown) {
  return coderRows(value)
    .slice(0, 128)
    .flatMap((value) => {
      const row = coderObject(value);
      const option = nullableValue(row.value);
      if (option === undefined) return [];
      return [
        {
          name: text(row.name, NAME_LIMIT),
          description: text(row.description, 200),
          value: option,
        },
      ];
    });
}

/** A valid definition requires the styling object; v2.37.15 omits an unset mask_input inside it. */
function unmaskedStyling(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const styling = value as Record<string, unknown>;
  return !Object.hasOwn(styling, "mask_input") || styling.mask_input === false;
}

export function projectForm(
  value: unknown,
  withhold: (name: string) => boolean = () => false,
) {
  const form = coderObject(value);
  if (form.id !== 0) throw new Error("coder_unexpected");
  const top = diagnostics(form.diagnostics);
  if (top.some(({ severity }) => severity === "error"))
    return {
      parameters: [],
      seenNames: new Set<string>(),
      diagnostics: top,
      topLevelError: true,
      invalid: true,
    };
  const rows = coderRows(form.parameters);
  if (rows.length > PARAMETER_LIMIT) throw new Error("coder_unexpected");
  const allDiagnostics = [...top];
  const names = new Set<string>();
  const parameters = rows.flatMap((value) => {
    const row = coderObject(value);
    const name = parameterName(row.name);
    if (names.has(name)) throw new Error("coder_unexpected");
    names.add(name);
    const perParameter = diagnostics(row.diagnostics, name);
    const invalidValue = perParameter.some(
      ({ severity }) => severity === "error",
    );
    allDiagnostics.push(...perParameter);
    // Coder explicitly marks a failed definition as an error control. It is
    // not editable, even if some of its other fields happen to look usable.
    if (row.form_type === "error") {
      if (!invalidValue)
        allDiagnostics.push({ severity: "error", parameter: name });
      return [];
    }
    const type = oneOf(row.type, parameterTypes);
    const formType = oneOf(row.form_type, formTypes);
    const ephemeral = bool(row.ephemeral);
    const masked = !unmaskedStyling(row.styling) || ephemeral || withhold(name);
    // A rendered control can be usable even though its value fails validation
    // (for example a required dropdown with no initial value). Keep its choice
    // metadata but never echo the diagnosed value or its default.
    const current =
      masked || invalidValue ? undefined : nullableValue(row.value);
    const defaultValue =
      masked || invalidValue ? undefined : nullableValue(row.default_value);
    return [
      {
        name,
        displayName: text(row.display_name, NAME_LIMIT),
        description: text(row.description, 500),
        type,
        formType,
        mutable: bool(row.mutable),
        required: bool(row.required),
        ephemeral,
        masked,
        order: coderInt(row.order),
        options: masked ? [] : formOptions(row.options),
        validation: masked ? {} : validation(row.validations),
        ...(current === undefined ? {} : { value: current }),
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
      },
    ];
  });
  return {
    parameters,
    // Edge-only: a dropped error control is still present in the render.
    seenNames: names,
    diagnostics: allDiagnostics,
    topLevelError: false,
    invalid: allDiagnostics.some(({ severity }) => severity === "error"),
  };
}
