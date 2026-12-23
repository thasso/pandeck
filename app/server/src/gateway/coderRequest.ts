import type {
  CoderConfig,
  CoderFailureCode,
} from "../../../shared/gatewayUi.ts";
import {
  coderObject,
  isParameterName,
  isWorkspaceName,
  PARAMETER_LIMIT,
  VALUE_LIMIT,
} from "./coderProjection.ts";
import { isCoderProposal, type CoderProposal } from "./coderProposal.ts";
import { isCoderId } from "./coderToken.ts";

export type ConfigInput = {
  workspaceId: string;
  versionId?: string;
  changes: ReadonlyMap<string, string>;
};
type CreateInput = {
  name: string;
  versionId: string;
  presetId?: string;
  choices: ReadonlyMap<string, string>;
};
export type PrepareInput =
  | ({ operation: "create" } & CreateInput)
  | ({ operation: "configure" } & ConfigInput)
  | { operation: "stop" | "delete"; workspaceId: string };

export type CoderRequest =
  | { op: "status" | "list" | "templates" }
  | { op: "get" | "start"; workspaceId: string }
  | { op: "extend"; workspaceId: string; hours: number }
  | { op: "versions"; templateId: string }
  | { op: "presets"; versionId: string }
  | {
      op: "form";
      versionId: string;
      presetId?: string;
      choices: ReadonlyMap<string, string>;
    }
  | ({ op: "config" } & ConfigInput)
  | ({ op: "prepare" } & PrepareInput)
  | { op: "apply"; proposal: CoderProposal };

export type ConfigProblemCode = CoderConfig["problems"][number]["code"];
export type CoderFailure = CoderFailureCode;

export class CoderRefusal extends Error {
  constructor(
    readonly code: CoderFailure,
    readonly effects: "none" | "possible" = "none",
  ) {
    super(code);
  }
}

export function refuse(code: CoderFailure): never {
  throw new CoderRefusal(code);
}

export function statusCode(status: number): CoderFailure {
  switch (status) {
    case 401:
      return "integration_rejected";
    case 403:
      return "coder_forbidden";
    case 404:
    case 410:
      return "coder_gone";
    case 409:
      return "coder_conflict";
    default:
      if (status >= 400 && status < 500) return "coder_refused";
      if (status >= 500) return "coder_unavailable";
      return "coder_unexpected";
  }
}

function only(fields: Record<string, unknown>, ...keys: string[]): void {
  if (Object.keys(fields).some((key) => !keys.includes(key)))
    refuse("invalid_params");
}

function uuid(value: unknown): string {
  if (!isCoderId(value)) refuse("invalid_params");
  return value;
}

function optionalId<K extends string>(
  name: K,
  value: unknown,
): Partial<Record<K, string>> {
  return value === undefined
    ? {}
    : ({ [name]: uuid(value) } as Record<K, string>);
}

function valueMap(value: unknown): Map<string, string> {
  if (value === undefined) return new Map();
  const row = coderObject(value);
  const prototype: unknown = Object.getPrototypeOf(row);
  if (prototype !== Object.prototype && prototype !== null)
    refuse("invalid_params");
  const entries = Object.entries(row);
  if (entries.length > PARAMETER_LIMIT) refuse("invalid_params");
  const values = new Map<string, string>();
  for (const [name, value] of entries) {
    if (
      !isParameterName(name) ||
      typeof value !== "string" ||
      Buffer.byteLength(value) > VALUE_LIMIT
    )
      refuse("invalid_params");
    values.set(name, value);
  }
  return values;
}

function configInput(fields: Record<string, unknown>): ConfigInput {
  only(fields, "workspaceId", "versionId", "changes");
  return {
    workspaceId: uuid(fields.workspaceId),
    ...optionalId("versionId", fields.versionId),
    changes: valueMap(fields.changes),
  };
}

function decodePrepare({
  operation,
  ...fields
}: Record<string, unknown>): PrepareInput {
  switch (operation) {
    case "create": {
      only(fields, "name", "versionId", "presetId", "choices");
      if (!isWorkspaceName(fields.name)) refuse("invalid_params");
      return {
        operation,
        name: fields.name,
        versionId: uuid(fields.versionId),
        ...optionalId("presetId", fields.presetId),
        choices: valueMap(fields.choices),
      };
    }
    case "configure":
      return { operation, ...configInput(fields) };
    case "stop":
    case "delete":
      only(fields, "workspaceId");
      return { operation, workspaceId: uuid(fields.workspaceId) };
    default:
      refuse("invalid_params");
  }
}

export function decodeCoderRequest(value: unknown): CoderRequest {
  const { op, ...fields } = coderObject(value);
  switch (op) {
    case "status":
    case "list":
    case "templates":
      only(fields);
      return { op };
    case "start":
    case "get":
      only(fields, "workspaceId");
      return { op, workspaceId: uuid(fields.workspaceId) };
    case "extend": {
      only(fields, "workspaceId", "hours");
      const { hours } = fields;
      if (
        typeof hours !== "number" ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > 24
      )
        refuse("invalid_params");
      return { op, workspaceId: uuid(fields.workspaceId), hours };
    }
    case "versions":
      only(fields, "templateId");
      return { op, templateId: uuid(fields.templateId) };
    case "presets":
      only(fields, "versionId");
      return { op, versionId: uuid(fields.versionId) };
    case "form":
      only(fields, "versionId", "presetId", "choices");
      return {
        op,
        versionId: uuid(fields.versionId),
        ...optionalId("presetId", fields.presetId),
        choices: valueMap(fields.choices),
      };
    case "config":
      return { op, ...configInput(fields) };
    case "prepare":
      return { op, ...decodePrepare(fields) };
    case "apply":
      only(fields, "proposal");
      if (!isCoderProposal(fields.proposal)) refuse("invalid_params");
      return { op, proposal: fields.proposal };
    default:
      refuse("invalid_params");
  }
}
