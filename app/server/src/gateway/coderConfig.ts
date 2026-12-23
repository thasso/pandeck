import {
  coderObject,
  coderRows,
  displayableValue,
  PARAMETER_LIMIT,
  projectForm,
} from "./coderProjection.ts";
import type {
  AddedParameter,
  ParameterChange,
  ParameterLabel,
} from "./coderProposal.ts";
import type { CoderReads, Workspace } from "./coderReads.ts";
import {
  type ConfigInput,
  type ConfigProblemCode,
  refuse,
} from "./coderRequest.ts";

type Parameter = ReturnType<typeof projectForm>["parameters"][number];
type Problem = { parameter?: string; code: ConfigProblemCode };

export function parameterOrder(
  a: { order: number; name: string },
  b: { order: number; name: string },
): number {
  return (
    a.order - b.order || (a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
  );
}

/** Edge-only raw values, for checks that still apply to withheld fields. */
export function renderedFields(
  value: unknown,
): Map<unknown, Record<string, unknown>> {
  return new Map(
    coderRows(coderObject(value).parameters).map((value) => {
      const row = coderObject(value);
      return [row.name, row];
    }),
  );
}

export function resolvedValue(value: unknown): string | undefined {
  const row = coderObject(value);
  if (typeof row.valid !== "boolean" || typeof row.value !== "string")
    refuse("coder_unexpected");
  return row.valid ? row.value : undefined;
}

function numberValue(value: string): number | undefined {
  // Number() alone accepts whitespace, empty strings and hexadecimal integers.
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![\s\S])/.test(value))
    return;
  const next = Number(value);
  return Number.isFinite(next) ? next : undefined;
}

function monotonicProblem(
  field: Record<string, unknown>,
  previous: string,
  value: string,
): ConfigProblemCode | undefined {
  for (const raw of coderRows(field.validations)) {
    const { validation_monotonic: direction } = coderObject(raw);
    if (direction !== "increasing" && direction !== "decreasing") continue;
    const before = numberValue(previous);
    const after = numberValue(value);
    if (before === undefined || after === undefined)
      return "coder_unsupported_parameter";
    if (direction === "increasing" ? after < before : after > before)
      return "coder_monotonic";
  }
  return undefined;
}

/** Replay Coder's ResolveParameters without writing. Only the safe projection leaves this module. */
export async function deriveConfig(
  reads: CoderReads,
  workspace: Workspace,
  input: ConfigInput,
  intent: "preview" | "submit",
  approvedActiveVersionId?: string,
) {
  const latest = workspace.latestBuild;
  const { status } = latest;
  if (workspace.dormant || (status !== "running" && status !== "stopped"))
    refuse("coder_not_configurable");
  const template = await reads.template(workspace.templateId);
  const { activeVersionId } = template;
  if (
    approvedActiveVersionId !== undefined &&
    approvedActiveVersionId !== activeVersionId
  )
    refuse("coder_changed");
  const sourceId = latest.versionId;
  const targetId =
    input.versionId ?? (status === "running" ? activeVersionId : sourceId);
  if (status === "running" && targetId !== activeVersionId)
    refuse("coder_stop_first");
  if (
    targetId !== activeVersionId &&
    (template.requireActiveVersion ||
      workspace.requireActiveVersion ||
      workspace.automaticUpdates === "always")
  )
    refuse("coder_requires_active");
  const version = (await reads.versions(template)).find(
    (v) => v.id === targetId,
  );
  if (!version) refuse("coder_gone");

  const previous = await reads.buildParameters(workspace);
  const a = projectForm(await reads.evaluate(targetId, previous));
  if (a.topLevelError && intent === "submit") refuse("coder_previous_invalid");
  const source =
    targetId === sourceId
      ? a
      : projectForm(await reads.evaluate(sourceId, previous));
  const byName = (parameters: Parameter[]) =>
    new Map(parameters.map((field) => [field.name, field]));
  const fieldsA = byName(a.parameters);
  const fieldsSource = byName(source.parameters);
  const inputs = new Map(previous);
  for (const field of a.parameters)
    if (field.ephemeral) inputs.delete(field.name);
  for (const [name, value] of input.changes) inputs.set(name, value);
  if (inputs.size > PARAMETER_LIMIT) refuse("coder_unsupported_parameter");
  const rawB = await reads.evaluate(targetId, inputs);

  // Only a new name can be absent, and only from a successfully rendered form.
  // A dropped error control is present but has no usable projected definition.
  function priorAllows(
    form: typeof a,
    fields: Map<string, Parameter>,
    name: string,
  ) {
    return (
      !form.topLevelError &&
      (form.seenNames.has(name)
        ? fields.get(name)?.masked === false
        : !previous.has(name))
    );
  }
  const b = projectForm(
    rawB,
    (name) =>
      !priorAllows(a, fieldsA, name) ||
      (source !== a && !priorAllows(source, fieldsSource, name)),
  );
  const fieldsB = byName(b.parameters);
  const rawFields = b.topLevelError
    ? new Map<unknown, Record<string, unknown>>()
    : renderedFields(rawB);
  const problems: Problem[] = [];
  if (a.topLevelError) problems.push({ code: "coder_previous_invalid" });
  for (const [name, value] of input.changes) {
    const old = previous.get(name);
    if (
      // The projection already folds in classification from all required renders.
      fieldsB.get(name)?.masked !== false ||
      !displayableValue(value) ||
      (old !== undefined && !displayableValue(old))
    ) {
      refuse("coder_unsupported_parameter");
    }
  }
  if (b.invalid) problems.push({ code: "coder_form_error" });

  const added: AddedParameter[] = [];
  const changes: ParameterChange[] = [];
  for (const field of [...b.parameters].sort(parameterOrder)) {
    const { name, displayName, masked } = field;
    const old = previous.get(name);
    const requested = input.changes.get(name);
    const raw = rawFields.get(name);
    if (!raw) refuse("coder_unexpected");
    const value = resolvedValue(raw.value);
    if (field.required && value === undefined && !b.invalid)
      problems.push({ parameter: name, code: "coder_form_error" });
    if (old === undefined)
      added.push({ name, displayName, masked, value: field.default ?? null });
    else if (!b.invalid) {
      if (!field.mutable && value !== old)
        problems.push({ parameter: name, code: "coder_immutable" });
      if (value !== undefined) {
        const code = monotonicProblem(raw, old, value);
        if (code) problems.push({ parameter: name, code });
      }
    }
    if (
      requested === undefined ||
      requested === old ||
      masked ||
      problems.some((p) => p.parameter === name)
    )
      continue;
    if (field.value !== requested)
      problems.push({ parameter: name, code: "coder_form_error" });
    else changes.push({ name, displayName, from: old ?? null, to: requested });
  }
  const removed: ParameterLabel[] = (
    b.topLevelError ? [] : [...previous.keys()]
  )
    .filter((name) => !rawFields.has(name))
    .map((name) => ({
      name,
      displayName: fieldsSource.get(name)?.displayName ?? name,
      order: fieldsSource.get(name)?.order ?? Infinity,
    }))
    .sort(parameterOrder)
    .map(({ name, displayName }) => ({ name, displayName }));

  return {
    status,
    fromVersion: { id: sourceId, name: latest.versionName },
    toVersion: { id: version.id, name: version.name },
    activeVersionId,
    parameters: b.parameters,
    diagnostics: b.diagnostics,
    problems,
    added,
    removed,
    changes,
  };
}
