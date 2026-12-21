import { isDeepStrictEqual } from "node:util";
import {
  deriveConfig,
  parameterOrder,
  renderedFields,
  resolvedValue,
} from "./coderConfig.ts";
import {
  coderObject,
  isWorkspaceName,
  PARAMETER_LIMIT,
  projectBuildResult,
  projectForm,
} from "./coderProjection.ts";
import type { Choice, CoderProposal } from "./coderProposal.ts";
import type { CoderReads, Workspace } from "./coderReads.ts";
import {
  CoderRefusal,
  type CoderFailure,
  type PrepareInput,
  refuse,
} from "./coderRequest.ts";
import { isCoderId } from "./coderToken.ts";

type BuildResult = ReturnType<typeof projectBuildResult>;
type Transition = BuildResult["transition"];
type BuildBody =
  | {
      transition: "start";
      template_version_id: string;
      rich_parameter_values?: Choice[];
    }
  | {
      transition: "stop";
      on_success?: { transition: "start"; rich_parameter_values: Choice[] };
    }
  | { transition: "delete" };
type Outcome = {
  outcome: "queued";
  workspaceId: string;
  workspaceName: string;
  build: BuildResult;
};
type Write = (
  method: "POST" | "PUT",
  path: string,
  body: object,
) => Promise<unknown>;

function startBody(versionId: string, values?: Choice[]) {
  return {
    transition: "start" as const,
    template_version_id: versionId,
    ...(values === undefined ? {} : { rich_parameter_values: values }),
  };
}

async function build(
  write: Write,
  workspaceId: string,
  ownerId: string,
  body: BuildBody,
): Promise<BuildResult> {
  const reply = await write(
    "POST",
    `/api/v2/workspaces/${workspaceId}/builds`,
    body,
  );
  return projectQueued(reply, workspaceId, ownerId, body.transition);
}

function projectQueued(
  reply: unknown,
  workspaceId: string,
  ownerId: string,
  transition: Transition,
): BuildResult {
  try {
    const result = projectBuildResult(reply, workspaceId, ownerId);
    if (result.transition !== transition) refuse("coder_unexpected");
    return result;
  } catch {
    throw new CoderRefusal("coder_unexpected", "possible");
  }
}

function startRefusal(workspace: Workspace): CoderFailure | undefined {
  const latest = workspace.latestBuild;
  if (
    (latest.status === "failed" || latest.status === "canceled") &&
    latest.transition === "start"
  )
    return "coder_start_needs_stop";
  if (latest.status !== "stopped" || workspace.dormant)
    return "coder_not_stopped";
  if (
    workspace.outdated &&
    (workspace.automaticUpdates === "always" || workspace.requireActiveVersion)
  )
    return "coder_start_would_update";
  return undefined;
}

export async function startWorkspace(
  reads: CoderReads,
  write: Write,
  ownerId: string,
  workspaceId: string,
): Promise<Outcome> {
  const workspace = await reads.workspace(workspaceId);
  const code = startRefusal(workspace);
  if (code) refuse(code);
  return {
    outcome: "queued",
    workspaceId,
    workspaceName: workspace.name,
    build: await build(
      write,
      workspaceId,
      ownerId,
      startBody(workspace.latestBuild.versionId),
    ),
  };
}

export async function wakeStart(
  reads: CoderReads,
  write: Write,
  ownerId: string,
  workspaceId: string,
  probe: () => Promise<boolean>,
  beforeWrite: (
    probeAnswered: boolean,
  ) => "cancelled" | "client_online" | undefined,
) {
  const workspace = await reads.workspace(workspaceId);
  const latest = workspace.latestBuild;
  const workspaceStatus = workspace.dormant
    ? ("dormant" as const)
    : latest.status;
  if (
    latest.transition === "start" &&
    ["pending", "starting", "running"].includes(latest.status)
  )
    return { kind: "running" as const, workspaceStatus };
  const code = startRefusal(workspace);
  if (code)
    return {
      kind: "failed" as const,
      code,
      effects: "none" as const,
      workspaceStatus,
    };

  const online = await probe();
  // No await or queue between the final check and the synchronous POST dispatch.
  const blocked = beforeWrite(online);
  if (blocked === "cancelled") return { kind: "cancelled" as const };
  if (blocked === "client_online")
    return {
      kind: "failed" as const,
      code: "client_online" as const,
      effects: "none" as const,
      workspaceStatus,
    };
  const queued = await build(
    write,
    workspaceId,
    ownerId,
    startBody(latest.versionId),
  );
  if (queued.id === latest.id)
    throw new CoderRefusal("coder_unexpected", "possible");
  return { kind: "queued" as const, buildId: queued.id };
}

export async function scheduledStop(
  reads: CoderReads,
  write: Write,
  ownerId: string,
  workspaceId: string,
  buildId: string,
  beforeWrite: () => "attended" | "replaced" | undefined,
) {
  const { latestBuild } = await reads.workspace(workspaceId);
  if (latestBuild.id !== buildId) return { refused: "replaced" as const };
  if (latestBuild.transition !== "start" || latestBuild.status !== "running")
    return { refused: "not_running" as const };
  // Attendance can arrive while the fresh Coder read is in flight.
  const refused = beforeWrite();
  if (refused) return { refused };
  const queued = await build(write, workspaceId, ownerId, {
    transition: "stop",
  });
  if (queued.id === buildId)
    throw new CoderRefusal("coder_unexpected", "possible");
  return { stoppedBuildId: queued.id };
}

export async function extendWorkspace(
  reads: CoderReads,
  write: Write,
  workspaceId: string,
  hours: number,
) {
  const workspace = await reads.workspace(workspaceId);
  const latest = workspace.latestBuild;
  if (latest.status !== "running" || latest.transition !== "start")
    refuse("coder_not_running");
  if (latest.deadline === undefined) refuse("coder_extend_limit");
  const previous = Date.parse(latest.deadline);
  const next = Math.max(previous, Date.now()) + hours * 3_600_000;
  if (
    next <= previous ||
    (latest.maxDeadline !== undefined && next > Date.parse(latest.maxDeadline))
  )
    refuse("coder_extend_limit");
  const deadline = new Date(next).toISOString();
  // RFC 3339 (Go time.Time) has four-digit years.
  if (deadline.length !== 24) refuse("coder_extend_limit");
  await write("PUT", `/api/v2/workspaces/${workspaceId}/extend`, { deadline });
  return {
    outcome: "extended" as const,
    workspaceId,
    workspaceName: workspace.name,
    deadline,
  };
}

function requestInputs(proposal: CoderProposal): PrepareInput {
  switch (proposal.operation) {
    case "create":
      return {
        operation: "create",
        name: proposal.name,
        versionId: proposal.versionId,
        ...(proposal.presetId === null ? {} : { presetId: proposal.presetId }),
        choices: new Map(
          proposal.choices.map(({ name, value }) => [name, value]),
        ),
      };
    case "configure":
      return {
        operation: "configure",
        workspaceId: proposal.workspaceId,
        versionId: proposal.toVersion.id,
        changes: new Map(proposal.changes.map(({ name, to }) => [name, to])),
      };
    case "stop":
    case "delete":
      return {
        operation: proposal.operation,
        workspaceId: proposal.workspaceId,
      };
  }
}

/** A proposal has both request inputs and derived facts. Replay checks the latter, not the human click. */
export function coderActions(options: {
  reads: CoderReads;
  write: Write;
  deploymentUrl: string;
  ownerId: string;
  username: string;
  currentUsername: () => Promise<string>;
  checked: <T>(answer: T) => T;
}) {
  const { reads, write, ownerId, checked } = options;
  const binding = {
    v: 1 as const,
    deploymentUrl: options.deploymentUrl,
    coderUserId: ownerId,
    coderUsername: options.username,
  };

  function fenceTarget(
    workspace: Workspace,
    approved: Exclude<CoderProposal, { operation: "create" }>,
  ) {
    if (
      workspace.name !== approved.workspaceName ||
      workspace.latestBuild.id !== approved.latestBuildId ||
      workspace.latestBuild.status !== approved.status
    )
      refuse("coder_changed");
  }

  async function prepare(
    input: PrepareInput,
    approved?: CoderProposal,
  ): Promise<CoderProposal> {
    if (input.operation === "create") {
      const coderUsername = await options.currentUsername();
      await reads.requireUnusedName(input.name);
      const template = await reads.template(
        await reads.versionTemplate(input.versionId),
      );
      const version = (await reads.versions(template)).find(
        (v) => v.id === input.versionId,
      );
      if (!version) refuse("coder_gone");
      if (template.deprecated) refuse("coder_refused");
      if (template.requireActiveVersion && !version.active)
        refuse("coder_requires_active");
      const preset =
        input.presetId === undefined
          ? undefined
          : (await reads.presets(version.id)).find(
              (p) => p.id === input.presetId,
            );
      if (input.presetId !== undefined && !preset) refuse("coder_gone");
      const inputs = new Map(input.choices);
      for (const [name, value] of preset?.values ?? []) {
        if (inputs.has(name)) refuse("coder_unsupported_parameter");
        inputs.set(name, value);
      }
      if (inputs.size > PARAMETER_LIMIT) refuse("coder_unsupported_parameter");
      // Match the form/preset reads: a preset may affect the styling of any control.
      const baseline = preset?.values.size
        ? new Set(
            projectForm(await reads.evaluate(version.id, new Map()))
              .parameters.filter((p) => !p.masked)
              .map((p) => p.name),
          )
        : undefined;
      const raw = await reads.evaluate(version.id, inputs);
      const form = projectForm(
        raw,
        (name) => baseline !== undefined && !baseline.has(name),
      );
      const parameters = [...form.parameters].sort(parameterOrder);
      const editable = new Set(
        parameters.filter((p) => !p.masked).map((p) => p.name),
      );
      if ([...input.choices.keys()].some((name) => !editable.has(name)))
        refuse("coder_unsupported_parameter");
      if (form.topLevelError) refuse("coder_form_error");
      if (
        preset &&
        [...preset.values.keys()].some(
          (name) => !parameters.some((p) => p.name === name),
        )
      )
        refuse("coder_unsupported_parameter");
      const fields = renderedFields(raw);
      for (const p of parameters) {
        if (
          p.required &&
          p.masked &&
          resolvedValue(fields.get(p.name)?.value) === undefined
        )
          refuse("coder_unsupported_parameter");
      }
      if (form.invalid) refuse("coder_form_error");
      const choices: Choice[] = [];
      const effective = parameters.map((p) => {
        const field = fields.get(p.name);
        if (!field) refuse("coder_unexpected");
        const selected = input.choices.get(p.name);
        if (p.required && resolvedValue(field.value) === undefined)
          refuse("coder_form_error");
        if (selected !== undefined) {
          if (p.value !== selected) refuse("coder_form_error");
          choices.push({ name: p.name, value: selected });
        }
        return {
          name: p.name,
          displayName: p.displayName,
          value: p.value ?? null,
          masked: p.masked,
          source:
            selected !== undefined
              ? ("choice" as const)
              : preset?.values.has(p.name)
                ? ("preset" as const)
                : ("default" as const),
        };
      });
      return {
        ...binding,
        coderUsername,
        operation: "create",
        impact: "create_start",
        name: input.name,
        templateId: template.id,
        templateName: template.name,
        versionId: version.id,
        versionName: version.name,
        presetId: preset?.id ?? null,
        presetName: preset?.name ?? null,
        choices,
        effective,
      };
    }

    const workspace = await reads.workspace(input.workspaceId);
    if (approved && approved.operation !== "create")
      fenceTarget(workspace, approved);
    const target = {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      latestBuildId: workspace.latestBuild.id,
      status: workspace.latestBuild.status,
    };
    switch (input.operation) {
      case "configure": {
        const config = await deriveConfig(
          reads,
          workspace,
          input,
          "submit",
          approved?.operation === "configure"
            ? approved.activeVersionId
            : undefined,
        );
        if (config.problems[0]) refuse(config.problems[0].code);
        if (
          config.changes.length === 0 &&
          config.fromVersion.id === config.toVersion.id
        )
          refuse("coder_no_change");
        return {
          ...binding,
          ...target,
          operation: "configure",
          templateId: workspace.templateId,
          status: config.status,
          impact:
            config.status === "running" ? "restart_active" : "start_version",
          fromVersion: config.fromVersion,
          toVersion: config.toVersion,
          activeVersionId: config.activeVersionId,
          changes: config.changes,
          added: config.added,
          removed: config.removed,
        };
      }
      case "stop":
        if (
          target.status !== "running" &&
          !(
            (target.status === "failed" || target.status === "canceled") &&
            workspace.latestBuild.transition === "start"
          )
        )
          refuse("coder_not_stoppable");
        return { ...binding, ...target, operation: "stop", impact: "stop" };
      case "delete":
        if (target.status === "deleted") refuse("coder_gone");
        if (
          target.status === "pending" ||
          target.status === "starting" ||
          target.status === "stopping" ||
          target.status === "canceling" ||
          target.status === "deleting"
        )
          refuse("coder_not_deletable");
        return {
          ...binding,
          ...target,
          templateName: workspace.templateName,
          operation: "delete",
          impact: "delete",
        };
    }
  }

  async function apply(approved: CoderProposal): Promise<Outcome> {
    if (
      approved.deploymentUrl !== binding.deploymentUrl ||
      approved.coderUserId !== binding.coderUserId
    )
      refuse("coder_reconnect");
    const fresh = checked(await prepare(requestInputs(approved), approved));
    if (!isDeepStrictEqual(fresh, approved)) refuse("coder_changed");
    if (fresh.operation === "create") {
      const reply = await write("POST", "/api/v2/users/me/workspaces", {
        name: fresh.name,
        template_version_id: fresh.versionId,
        ...(fresh.presetId === null
          ? {}
          : { template_version_preset_id: fresh.presetId }),
        rich_parameter_values: fresh.choices,
      });
      try {
        const row = coderObject(reply);
        if (
          !isCoderId(row.id) ||
          !isWorkspaceName(row.name) ||
          row.name !== fresh.name ||
          row.owner_id !== ownerId ||
          row.template_id !== fresh.templateId
        )
          refuse("coder_unexpected");
        return {
          outcome: "queued",
          workspaceId: row.id,
          workspaceName: row.name,
          build: projectQueued(row.latest_build, row.id, ownerId, "start"),
        };
      } catch {
        throw new CoderRefusal("coder_unexpected", "possible");
      }
    }
    let body: BuildBody;
    switch (fresh.operation) {
      case "configure": {
        const values = fresh.changes.map(({ name, to }) => ({
          name,
          value: to,
        }));
        body =
          fresh.status === "stopped"
            ? startBody(fresh.toVersion.id, values)
            : ({
                transition: "stop",
                on_success: {
                  transition: "start",
                  rich_parameter_values: values,
                },
              } as const);
        break;
      }
      case "stop":
        body = { transition: "stop" };
        break;
      case "delete":
        body = { transition: "delete" };
        break;
    }
    return {
      outcome: "queued",
      workspaceId: fresh.workspaceId,
      workspaceName: fresh.workspaceName,
      build: await build(write, fresh.workspaceId, ownerId, body),
    };
  }

  return { prepare, apply };
}
