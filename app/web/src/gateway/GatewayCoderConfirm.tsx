import { useState } from "react";
import type {
  CoderAddedParameter,
  CoderProposal,
} from "@assistant/shared/gatewayUi";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import { Field, FieldLabel } from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";

const LABEL = {
  create: "Create workspace",
  configure: "Apply configuration",
  stop: "Stop workspace",
  delete: "Delete workspace",
};
const DISK_LOSS =
  "Deleting destroys this workspace and its disk. Files on it cannot be recovered.";

function impactText(proposal: CoderProposal) {
  switch (proposal.impact) {
    case "create_start":
      return "Creates the workspace and queues its first start at the selected version.";
    case "start_version":
      return "Starts the stopped workspace at the selected version with these changes.";
    case "restart_active":
      return "Stops the workspace and ends running work. If the stop succeeds, Coder starts it at the template's active version at that time. The version is not pinned. If the start fails, the workspace may stay stopped.";
    case "stop":
      return "Stops the workspace and ends running work. The disk is kept.";
    case "delete":
      return DISK_LOSS;
  }
}

function valueText(value: string) {
  return value === "" ? '"" (empty string)' : value;
}

function displayed(value: CoderAddedParameter) {
  return value.masked
    ? "Hidden"
    : value.value === null
      ? "No value shown"
      : valueText(value.value);
}

function facts(proposal: CoderProposal): [string, string][] {
  const common: [string, string][] = [
    ["Coder deployment", proposal.deploymentUrl],
    ["Coder account", `${proposal.coderUsername} (${proposal.coderUserId})`],
  ];
  if (proposal.operation === "create")
    return [
      ...common,
      ["Workspace", proposal.name],
      ["Template", `${proposal.templateName} (${proposal.templateId})`],
      ["Version", `${proposal.versionName} (${proposal.versionId})`],
      [
        "Preset",
        proposal.presetId === null
          ? "None"
          : `${proposal.presetName} (${proposal.presetId})`,
      ],
      ...proposal.choices.map(({ name, value }): [string, string] => [
        `Choice: ${name}`,
        valueText(value),
      ]),
      ...proposal.effective.map((parameter): [string, string] => [
        `${parameter.displayName || parameter.name} (${parameter.name}, ${parameter.source})`,
        displayed(parameter),
      ]),
    ];
  const target: [string, string][] = [
    ...common,
    ["Workspace", `${proposal.workspaceName} (${proposal.workspaceId})`],
    ["Current state", proposal.status],
    ["Latest build ID", proposal.latestBuildId],
  ];
  if (proposal.operation === "delete")
    return [...target, ["Template", proposal.templateName]];
  if (proposal.operation === "stop") return target;
  return [
    ...target,
    ["Template ID", proposal.templateId],
    [
      "Current version",
      `${proposal.fromVersion.name} (${proposal.fromVersion.id})`,
    ],
    [
      proposal.impact === "restart_active"
        ? "Active version now"
        : "Selected version",
      `${proposal.toVersion.name} (${proposal.toVersion.id})`,
    ],
    ...(proposal.activeVersionId === proposal.toVersion.id
      ? []
      : [["Active version ID", proposal.activeVersionId] as [string, string]]),
    ...proposal.changes.map(
      ({ name, displayName, from, to }): [string, string] => [
        `Change: ${displayName || name} (${name})`,
        `${from === null ? "No previous value" : JSON.stringify(from)} → ${JSON.stringify(to)}`,
      ],
    ),
    ...proposal.added.map((parameter): [string, string] => [
      `Added: ${parameter.displayName || parameter.name} (${parameter.name})`,
      displayed(parameter),
    ]),
    ...proposal.removed.map(({ name, displayName }): [string, string] => [
      `Removed: ${displayName || name} (${name})`,
      "No longer in the form",
    ]),
  ];
}

export function GatewayCoderConfirm({
  proposal,
  busy,
  onCancel,
  onApply,
}: {
  proposal: CoderProposal;
  busy: boolean;
  onCancel: () => void;
  onApply: (expectedName: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const deleting = proposal.operation === "delete";
  const name =
    proposal.operation === "create" ? proposal.name : proposal.workspaceName;
  const allowed = !deleting || typed === name;
  return (
    <ConfirmDialog
      title={`${LABEL[proposal.operation]}: ${name}`}
      body={impactText(proposal)}
      danger={deleting}
      busy={busy}
      confirmDisabled={!allowed}
      confirmLabel={LABEL[proposal.operation]}
      onCancel={onCancel}
      onConfirm={() => {
        if (allowed) onApply(typed);
      }}
    >
      <dl
        aria-label="Prepared Coder proposal"
        tabIndex={0}
        className="my-3 grid max-h-44 gap-2 overflow-y-auto rounded-md border border-border p-3 text-xs wrap-anywhere"
      >
        {facts(proposal).map(([label, value], index) => (
          <div key={`${index}:${label}`}>
            <dt className="font-medium">{label}</dt>
            <dd className="whitespace-pre-wrap text-muted-foreground">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {deleting ? (
        <Field>
          <FieldLabel htmlFor="coder-delete-name">
            Type {name} to confirm
          </FieldLabel>
          <Input
            id="coder-delete-name"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.currentTarget.value)}
          />
        </Field>
      ) : null}
    </ConfirmDialog>
  );
}
