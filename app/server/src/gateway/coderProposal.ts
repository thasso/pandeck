import { coderOrigin } from "./coderHttp.ts";
import {
  displayableValue,
  isParameterName,
  isWorkspaceName,
  PARAMETER_LIMIT,
  workspaceStatuses,
} from "./coderProjection.ts";
import { isCoderId } from "./coderToken.ts";

import type {
  CoderAddedParameter as AddedParameter,
  CoderChoice as Choice,
  CoderParameterChange as ParameterChange,
  CoderParameterLabel as ParameterLabel,
  CoderProposal,
  CoderVersionRef as VersionRef,
} from "../../../shared/gatewayUi.ts";

export type {
  AddedParameter,
  Choice,
  CoderProposal,
  ParameterChange,
  ParameterLabel,
};

type Create = Extract<CoderProposal, { operation: "create" }>;
type Configure = Extract<CoderProposal, { operation: "configure" }>;
type Stop = Extract<CoderProposal, { operation: "stop" }>;
type Delete = Extract<CoderProposal, { operation: "delete" }>;
type Binding = Pick<
  Create,
  "v" | "deploymentUrl" | "coderUserId" | "coderUsername"
>;
type Target = Pick<
  Stop,
  "workspaceId" | "workspaceName" | "latestBuildId" | "status"
>;
type EffectiveParameter = Create["effective"][number];

type Check<T> = (value: unknown) => value is T;
type Shape<T> = { [K in keyof T]: Check<T[K]> };
function shape<T>(fields: Shape<T>): Check<T> {
  return (value): value is T => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const row = value as Record<string, unknown>;
    const entries = Object.entries<Check<unknown>>(fields);
    return (
      Object.keys(row).length === entries.length &&
      entries.every(
        ([key, check]) => Object.hasOwn(row, key) && check(row[key]),
      )
    );
  };
}
function oneOf<const T extends string | number>(...values: T[]): Check<T> {
  return (value): value is T => values.includes(value as T);
}
function nullable<T>(check: Check<T>): Check<T | null> {
  return (value): value is T | null => value === null || check(value);
}
function byName<T extends { name: string }>(check: Check<T>): Check<T[]> {
  return (value): value is T[] => {
    if (!Array.isArray(value) || value.length > PARAMETER_LIMIT) return false;
    const names = new Set<string>();
    for (const row of value) {
      if (!check(row) || names.has(row.name)) return false;
      names.add(row.name);
    }
    return true;
  };
}
const text: Check<string> = (value): value is string =>
  typeof value === "string" && value.length <= 128 && !/\p{Cc}/u.test(value);
const parameterValue: Check<string> = (value): value is string =>
  typeof value === "string" && displayableValue(value);
const label = { name: isParameterName, displayName: text };
const added = {
  ...label,
  value: nullable(parameterValue),
  masked: (value: unknown): value is boolean => typeof value === "boolean",
};
const version = shape<VersionRef>({ id: isCoderId, name: text });
const common: Shape<Binding> = {
  v: oneOf(1),
  deploymentUrl: (value): value is string =>
    typeof value === "string" && !!coderOrigin(value),
  coderUserId: isCoderId,
  coderUsername: (value): value is string =>
    typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(value),
};
const target: Shape<Target> = {
  workspaceId: isCoderId,
  workspaceName: isWorkspaceName,
  latestBuildId: isCoderId,
  status: oneOf(...workspaceStatuses),
};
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
  choices: byName(
    shape<Choice>({ name: isParameterName, value: parameterValue }),
  ),
  effective: byName(
    shape<EffectiveParameter>({
      ...added,
      source: oneOf("choice", "preset", "default"),
    }),
  ),
});
const configure = shape<Configure>({
  ...common,
  ...target,
  operation: oneOf("configure"),
  impact: oneOf("restart_active", "start_version"),
  templateId: isCoderId,
  status: oneOf("running", "stopped"),
  fromVersion: version,
  toVersion: version,
  activeVersionId: isCoderId,
  changes: byName(
    shape<ParameterChange>({
      ...label,
      from: nullable(parameterValue),
      to: parameterValue,
    }),
  ),
  added: byName(shape<AddedParameter>(added)),
  removed: byName(shape<ParameterLabel>(label)),
});
const stop = shape<Stop>({
  ...common,
  ...target,
  operation: oneOf("stop"),
  impact: oneOf("stop"),
});
const remove = shape<Delete>({
  ...common,
  ...target,
  operation: oneOf("delete"),
  impact: oneOf("delete"),
  templateName: text,
});

export function isCoderProposal(value: unknown): value is CoderProposal {
  return create(value) || configure(value) || stop(value) || remove(value);
}
