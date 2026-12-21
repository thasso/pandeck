import type { CoderChoices } from "@assistant/shared/gatewayUi";
import {
  PARAMETER_LIMIT,
  VALUE_LIMIT,
  isCoderId,
  isParameterName,
  isWorkspaceName,
  type CoderClientRequest,
  type CoderOp,
} from "../../coderWire.ts";
import {
  CODER_UNCERTAIN,
  coderReason,
  nothingChanged,
} from "../../coderOutcome.ts";
import { installedGatewayLink } from "../../gatewayLink.ts";
import {
  defineAgentTool,
  jsonResult,
  type ToolCallContext,
} from "../../mcp/tool.ts";
import {
  approvalCardReference,
  createApproval,
} from "../../pendingApprovals.ts";

type Args = Record<string, unknown>;
type RequestOp = Exclude<CoderOp, "apply">;

function invalid(): never {
  throw new Error(
    "Invalid Coder tool inputs. Check the operation and its parameters.",
  );
}

function fields(args: Args, ...allowed: string[]): void {
  if (Object.keys(args).some((key) => !allowed.includes(key))) invalid();
}

function id(value: unknown): string {
  return isCoderId(value) ? value : invalid();
}

function optionalId<K extends string>(
  args: Args,
  key: K,
): Partial<Record<K, string>> {
  const value = args[key];
  return value === undefined ? {} : ({ [key]: id(value) } as Record<K, string>);
}

function choices(value: unknown): CoderChoices {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const entries = Object.entries(value as Args);
  if (entries.length > PARAMETER_LIMIT) invalid();
  return Object.fromEntries(
    entries.map(([name, choice]) => {
      if (!isParameterName(name)) invalid();
      const encoded =
        typeof choice === "string"
          ? choice
          : Array.isArray(choice) &&
              Array.from(choice).every(
                (item: unknown) => typeof item === "string",
              )
            ? JSON.stringify(choice)
            : invalid();
      if (Buffer.byteLength(encoded) > VALUE_LIMIT) invalid();
      return [name, encoded];
    }),
  );
}

function optionalChoices<K extends "changes" | "choices">(
  args: Args,
  key: K,
): Partial<Record<K, CoderChoices>> {
  const value = args[key];
  return value === undefined
    ? {}
    : ({ [key]: choices(value) } as Record<K, CoderChoices>);
}

async function call<K extends RequestOp>(
  request: CoderClientRequest<K>,
  ctx: ToolCallContext,
) {
  const writes = request.op === "start" || request.op === "extend";
  const notSent = (code: "cancelled" | "gateway_unavailable") =>
    new Error(writes ? nothingChanged(code) : `${coderReason[code]}.`);
  if (ctx.signal?.aborted) throw notSent("cancelled");
  const port = installedGatewayLink()?.coder;
  if (!port) throw notSent("gateway_unavailable");
  const result = await port.call(request, ctx.signal).catch(() => {
    throw new Error(
      writes
        ? CODER_UNCERTAIN
        : "The Coder request did not return a usable answer.",
    );
  });
  if (result.outcome === "notSent")
    throw new Error(
      writes ? nothingChanged(result.code) : `${coderReason[result.code]}.`,
    );
  if (result.outcome !== "answer") {
    if (writes) throw new Error(CODER_UNCERTAIN);
    throw new Error(
      result.outcome === "cancelled"
        ? "The Coder request was cancelled."
        : "The Coder request did not return a usable answer.",
    );
  }
  const answer = result.answer;
  if (answer.ok) return answer;
  if (writes)
    throw new Error(
      "effects" in answer && answer.effects === "none"
        ? nothingChanged(answer.code)
        : CODER_UNCERTAIN,
    );
  const reason = `${coderReason[answer.code]}.`;
  // M4 already checked these projected controls, including masks, and the
  // diagnostic allowlist. Throw so both harnesses mark the call as failed.
  if ("parameters" in answer)
    throw new Error(
      `${reason}\n${JSON.stringify({ parameters: answer.parameters, diagnostics: answer.diagnostics })}`,
    );
  throw new Error(reason);
}

function workspaceRead(
  args: Args,
): CoderClientRequest<"list" | "get" | "config"> {
  const { op } = args;
  switch (op) {
    case "list":
      fields(args, "op");
      return { op };
    case "get":
      fields(args, "op", "workspaceId");
      return { op, workspaceId: id(args.workspaceId) };
    case "config":
      fields(args, "op", "workspaceId", "versionId", "changes");
      return {
        op,
        workspaceId: id(args.workspaceId),
        ...optionalId(args, "versionId"),
        ...optionalChoices(args, "changes"),
      };
    default:
      return invalid();
  }
}

function templateRead(
  args: Args,
): CoderClientRequest<"templates" | "versions" | "presets" | "form"> {
  const { op } = args;
  switch (op) {
    case "templates":
      fields(args, "op");
      return { op };
    case "versions":
      fields(args, "op", "templateId");
      return { op, templateId: id(args.templateId) };
    case "presets":
      fields(args, "op", "versionId");
      return { op, versionId: id(args.versionId) };
    case "form":
      fields(args, "op", "versionId", "presetId", "choices");
      return {
        op,
        versionId: id(args.versionId),
        ...optionalId(args, "presetId"),
        ...optionalChoices(args, "choices"),
      };
    default:
      return invalid();
  }
}

function prepare(args: Args): CoderClientRequest<"prepare"> {
  const { operation } = args;
  switch (operation) {
    case "create":
      fields(args, "operation", "name", "versionId", "presetId", "choices");
      if (!isWorkspaceName(args.name)) invalid();
      return {
        op: "prepare",
        operation,
        name: args.name,
        versionId: id(args.versionId),
        ...optionalId(args, "presetId"),
        choices: choices(args.choices),
      };
    case "configure":
      fields(args, "operation", "workspaceId", "versionId", "changes");
      return {
        op: "prepare",
        operation,
        workspaceId: id(args.workspaceId),
        versionId: id(args.versionId),
        changes: choices(args.changes),
      };
    case "stop":
    case "delete":
      fields(args, "operation", "workspaceId");
      return { op: "prepare", operation, workspaceId: id(args.workspaceId) };
    default:
      return invalid();
  }
}

const workspaceId = {
  type: "string",
  description: "One owned workspace's UUID from list or get.",
};
const versionId = {
  type: "string",
  description: "Template version UUID, not its name.",
};
const presetId = {
  type: "string",
  description: "Optional creation preset UUID.",
};
const valueMap = {
  type: "object",
  maxProperties: PARAMETER_LIMIT,
  additionalProperties: {
    anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
  },
  description:
    "Explicit editable parameter values by exact name. Use strings, or string arrays for multi-select. Omit masked and ephemeral parameters.",
};

export const coderTools = [
  defineAgentTool({
    name: "coder_workspaces_read",
    label: "Read Coder workspaces",
    description:
      "List owned Coder workspaces, inspect one by UUID, or read its current evaluated configuration. Use config before proposing changes, and re-evaluate with the selected version ID and explicit edits. Check problems and diagnostics before proposing.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["op"],
      properties: {
        op: {
          type: "string",
          enum: ["list", "get", "config"],
          description:
            "get and config need workspaceId. Only config takes versionId or changes.",
        },
        workspaceId,
        versionId,
        changes: valueMap,
      },
    },
    async execute(args, ctx) {
      return jsonResult(await call(workspaceRead(args), ctx));
    },
  }),
  defineAgentTool({
    name: "coder_templates_read",
    label: "Read Coder templates",
    description:
      "Find Coder templates, their versions and presets, or evaluate a version's form for the connected owner. Use form to check creation choices. Presets apply only at creation.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["op"],
      properties: {
        op: {
          type: "string",
          enum: ["templates", "versions", "presets", "form"],
          description:
            "versions needs templateId; presets and form need versionId. Only form takes presetId or choices.",
        },
        templateId: {
          type: "string",
          description: "Template UUID from templates.",
        },
        versionId,
        presetId,
        choices: valueMap,
      },
    },
    async execute(args, ctx) {
      return jsonResult(await call(templateRead(args), ctx));
    },
  }),
  defineAgentTool({
    name: "coder_workspace_start",
    label: "Start a Coder workspace",
    description:
      "Queue a start for one stopped, non-dormant Coder workspace at its current version. Does not change configuration or need approval. Queued does not mean running.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: { workspaceId },
    },
    async execute(args, ctx) {
      fields(args, "workspaceId");
      const answer = await call(
        { op: "start", workspaceId: id(args.workspaceId) },
        ctx,
      );
      return jsonResult({
        ...answer,
        summary: `Start queued for ${answer.workspaceName} (build #${answer.build.number}). Check that it is running.`,
      });
    },
  }),
  defineAgentTool({
    name: "coder_workspace_extend",
    label: "Extend a Coder workspace deadline",
    description:
      "Move one running Coder workspace's deadline later, within its maximum deadline. Does not need approval. Returns the actual new deadline.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "hours"],
      properties: {
        workspaceId,
        hours: { type: "integer", minimum: 1, maximum: 24 },
      },
    },
    async execute(args, ctx) {
      fields(args, "workspaceId", "hours");
      const { hours } = args;
      if (
        typeof hours !== "number" ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > 24
      )
        invalid();
      const answer = await call(
        { op: "extend", workspaceId: id(args.workspaceId), hours },
        ctx,
      );
      return jsonResult({
        ...answer,
        summary: `Deadline for ${answer.workspaceName} moved to ${answer.deadline}.`,
      });
    },
  }),
  defineAgentTool({
    name: "coder_workspace_manage",
    label: "Propose a Coder workspace change",
    description:
      "Propose one create, configure, stop or delete for fresh approval. Does not write. Use the evaluated form for create and current config for configure. Select an explicit version ID; use the active ID when required. Configure on a running workspace stops work and restarts at the active version when the start runs, not a pinned version. Deletion destroys the workspace and its disk.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["operation"],
      properties: {
        operation: {
          type: "string",
          enum: ["create", "configure", "stop", "delete"],
          description:
            "create needs name and versionId (optional presetId and choices); configure needs workspaceId and versionId (optional changes); stop and delete need only workspaceId.",
        },
        name: { type: "string", description: "Name for the new workspace." },
        workspaceId,
        versionId,
        presetId,
        choices: valueMap,
        changes: valueMap,
      },
    },
    async execute(args, ctx) {
      const { proposal } = await call(prepare(args), ctx);
      if (ctx.signal?.aborted)
        throw new Error("The Coder proposal was cancelled.");
      const target =
        proposal.operation === "create"
          ? proposal.name
          : proposal.workspaceName;
      const title = {
        create: "Create and start",
        configure: "Configure",
        stop: "Stop",
        delete: "Delete",
      }[proposal.operation];
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        sourceToolCallId: ctx.toolCallId,
        kind: "coderWorkspace",
        title: `${title} Coder workspace ${target}`,
        body: { ...proposal, kind: "coderWorkspace" },
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared one Coder workspace change for approval. Nothing has been changed in Coder. ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  }),
];
