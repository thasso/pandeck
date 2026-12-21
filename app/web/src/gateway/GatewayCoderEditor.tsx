import { useEffect, useState } from "react";
import type {
  CoderChoices,
  CoderConfig,
  CoderForm,
  CoderPrepare,
  CoderPreset,
  CoderWorkspace,
} from "@assistant/shared/gatewayUi";
import {
  EmptyBox,
  ErrorNote,
  PaneLoading,
} from "../components/common/load.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "../components/ui/native-select.tsx";
import { useFetchState } from "../hooks/useFetchState.ts";
import { dataOf } from "../lib/loadState.ts";
import { coderApi, coderMessage } from "./coderGatewayApi.ts";
import { CoderField } from "./GatewayCoderFields.tsx";

interface EditorProps {
  workspace?: CoderWorkspace | undefined;
  busy: boolean;
  onReview: (input: CoderPrepare) => void;
}

export function GatewayCoderEditor({ workspace, busy, onReview }: EditorProps) {
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState("");
  const templates = useFetchState(workspace ? null : "templates", (_, signal) =>
    coderApi.templates(signal),
  );
  const available =
    dataOf(templates.state)?.templates.filter(
      (template) => !template.deprecated,
    ) ?? [];
  const template = available.find(({ id }) => id === templateId);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        Masked and temporary parameters cannot be set here. Presets are only
        available when creating a workspace.
      </p>
      {!workspace ? (
        <>
          <Field>
            <FieldLabel htmlFor="coder-workspace-name">
              Workspace name
            </FieldLabel>
            <Input
              id="coder-workspace-name"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              maxLength={32}
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            <FieldDescription>
              Use 1 to 32 letters, digits or hyphens. Start and end with a
              letter or digit.
            </FieldDescription>
          </Field>
          {templates.state.status === "error" ? (
            <ErrorNote
              message={templates.state.error}
              onRetry={templates.reload}
            />
          ) : null}
          {templates.state.status === "loading" ? (
            <PaneLoading label="Loading templates…" />
          ) : null}
          {templates.state.status === "ready" && !available.length ? (
            <EmptyBox>
              No templates are available for creating a workspace.
            </EmptyBox>
          ) : null}
          {available.length ? (
            <Field>
              <FieldLabel htmlFor="coder-template">Template</FieldLabel>
              <NativeSelect
                id="coder-template"
                className="w-full"
                value={templateId}
                disabled={busy}
                onChange={(event) => setTemplateId(event.currentTarget.value)}
              >
                <NativeSelectOption value="" disabled>
                  Choose a template
                </NativeSelectOption>
                {available.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.displayName || item.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {template?.description ? (
                <FieldDescription className="wrap-anywhere">
                  {template.description}
                </FieldDescription>
              ) : null}
            </Field>
          ) : null}
        </>
      ) : null}
      {workspace || template ? (
        <VersionPicker
          key={workspace?.id ?? template?.id}
          templateId={workspace?.templateId ?? templateId}
          requireActive={template?.requireActiveVersion ?? false}
          workspace={workspace}
          name={name}
          busy={busy}
          onReview={onReview}
        />
      ) : null}
    </div>
  );
}

function VersionPicker({
  templateId,
  requireActive,
  workspace,
  name,
  busy,
  onReview,
}: EditorProps & { templateId: string; requireActive: boolean; name: string }) {
  const [selection, setSelection] = useState("");
  const versions = useFetchState(templateId, coderApi.versions);
  const activeOnly =
    requireActive ||
    workspace?.latestBuild.status === "running" ||
    workspace?.requireActiveVersion ||
    workspace?.automaticUpdates === "always";
  const available = (
    versions.state.status === "ready" ? versions.state.data.versions : []
  ).filter((item) => !activeOnly || item.active);
  const selected =
    available.find(({ id }) => id === selection) ??
    available.find(({ id }) => id === workspace?.latestBuild.versionId) ??
    available.find(({ active }) => active) ??
    available[0];
  return (
    <>
      {versions.state.status === "error" ? (
        <ErrorNote message={versions.state.error} onRetry={versions.reload} />
      ) : null}
      {versions.state.status === "loading" ||
      versions.state.status === "refreshing" ? (
        <PaneLoading label="Loading versions…" />
      ) : null}
      {versions.state.status === "ready" && !selected ? (
        <EmptyBox>No eligible versions are available.</EmptyBox>
      ) : null}
      {selected ? (
        <>
          <Field>
            <FieldLabel htmlFor="coder-version">Version</FieldLabel>
            <NativeSelect
              id="coder-version"
              className="w-full"
              value={selected.id}
              disabled={busy}
              onChange={(event) => setSelection(event.currentTarget.value)}
            >
              {available.map(({ id, name, active }) => (
                <NativeSelectOption key={id} value={id}>
                  {name}
                  {active ? " (active)" : ""}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {workspace?.latestBuild.status === "running" ? (
              <FieldDescription>
                Running workspaces restart on the active version. Stop first to
                select a different eligible version.
              </FieldDescription>
            ) : activeOnly ? (
              <FieldDescription>
                Coder policy requires using the active version.
              </FieldDescription>
            ) : null}
          </Field>
          <PresetPicker
            key={selected.id}
            versionId={selected.id}
            workspace={workspace}
            busy={busy}
            name={name}
            onReview={onReview}
          />
        </>
      ) : null}
    </>
  );
}

function PresetPicker({
  versionId,
  workspace,
  busy,
  name,
  onReview,
}: EditorProps & { versionId: string; name: string }) {
  const [presetId, setPresetId] = useState("");
  const presets = useFetchState(workspace ? null : versionId, coderApi.presets);
  const options =
    presets.state.status === "ready" ? presets.state.data.presets : [];
  const preset = options.find((item) => item.id === presetId);
  return (
    <>
      {presets.state.status === "error" ? (
        <ErrorNote message={presets.state.error} onRetry={presets.reload} />
      ) : null}
      {presets.state.status === "loading" ||
      presets.state.status === "refreshing" ? (
        <PaneLoading label="Loading presets…" />
      ) : null}
      {options.length ? (
        <Field>
          <FieldLabel htmlFor="coder-preset">Preset</FieldLabel>
          <NativeSelect
            id="coder-preset"
            className="w-full"
            value={presetId}
            disabled={busy}
            onChange={(event) => setPresetId(event.currentTarget.value)}
          >
            <NativeSelectOption value="">No preset</NativeSelectOption>
            {options.map((item) => (
              <NativeSelectOption key={item.id} value={item.id}>
                {item.name}
                {item.default ? " (default preset)" : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {preset?.description ? (
            <FieldDescription className="wrap-anywhere">
              {preset.description}
            </FieldDescription>
          ) : null}
        </Field>
      ) : null}
      {workspace || presets.state.status === "ready" ? (
        <Parameters
          key={preset?.id ?? "none"}
          versionId={versionId}
          preset={preset}
          workspace={workspace}
          busy={busy}
          name={name}
          onReview={onReview}
        />
      ) : null}
    </>
  );
}

type Edits = Record<string, { label: string; value: string }>;

type Preview = {
  form: CoderForm;
  config?: CoderConfig;
  edits: Edits;
  invalid: boolean;
};

// Keep invalid drafts local. List controls already encode their lines as JSON.
const hasControlCharacter = (value: string) => /\p{Cc}/u.test(value);
const choicesOf = (edits: Edits): CoderChoices =>
  Object.fromEntries(
    Object.entries(edits).map(([field, { value }]) => [field, value]),
  );

function Parameters({
  versionId,
  preset,
  workspace,
  busy,
  name,
  onReview,
}: EditorProps & {
  versionId: string;
  preset: CoderPreset | undefined;
  name: string;
}) {
  const [edits, setEdits] = useState<Edits>({});
  const [preview, setPreview] = useState<Preview>();
  const [failure, setFailure] = useState<{
    edits: Edits;
    message: string;
  }>();
  const workspaceId = workspace?.id;
  const presetId = preset?.id;
  const editRows = Object.entries(edits);
  const hasInvalidEdits = editRows.some(([, { value }]) =>
    hasControlCharacter(value),
  );
  useEffect(() => {
    if (hasInvalidEdits) return;
    const choices = choicesOf(edits);
    const controller = new AbortController();
    const { signal } = controller;
    async function evaluate() {
      try {
        if (workspaceId) {
          const config = await coderApi.config(
            workspaceId,
            { versionId, changes: choices },
            signal,
          );
          if (signal.aborted) return;
          setPreview({
            form: config,
            config,
            invalid: config.problems.length > 0,
            edits,
          });
        } else {
          const form = await coderApi.form(
            versionId,
            { ...(presetId ? { presetId } : {}), choices },
            signal,
          );
          if (signal.aborted) return;
          setPreview({ form, invalid: !form.ok, edits });
        }
        setFailure(undefined);
      } catch (error) {
        if (!signal.aborted)
          setFailure({
            edits,
            message:
              error instanceof Error
                ? error.message
                : "Could not evaluate these parameters.",
          });
      }
    }
    // Leave the controls mounted during evaluation so keyboard focus doesn't
    // jump. Only the answer for the exact current edit set can enable Review.
    const timer = setTimeout(
      () => {
        void evaluate();
      },
      Object.keys(choices).length ? 220 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workspaceId, versionId, presetId, edits, hasInvalidEdits]);

  const error = failure?.edits === edits ? failure.message : null;
  const fresh = preview?.edits === edits && !failure ? preview : undefined;
  // A refusal gives us no usable form. Do not bring back old values while
  // the user removes edits and waits for Coder to return a fresh form.
  const display = failure ? undefined : preview;
  const removeEdit = (field: string) =>
    setEdits((prior) =>
      Object.fromEntries(
        Object.entries(prior).filter(([key]) => key !== field),
      ),
    );
  const canReview =
    !busy &&
    !hasInvalidEdits &&
    fresh &&
    !fresh.invalid &&
    !fresh.form.diagnostics.some(({ severity }) => severity === "error") &&
    (workspace || /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,30}[a-zA-Z0-9])?$/.test(name));
  const review = () => {
    if (!canReview) return;
    const choices = choicesOf(edits);
    onReview(
      workspace
        ? {
            operation: "configure",
            workspaceId: workspace.id,
            versionId,
            changes: choices,
          }
        : {
            operation: "create",
            name,
            versionId,
            ...(presetId ? { presetId } : {}),
            choices,
          },
    );
  };
  const parameterLabel = (name: string | undefined) =>
    name === undefined
      ? undefined
      : display?.form.parameters.find((parameter) => parameter.name === name)
          ?.displayName || name;
  return (
    <div className="flex min-w-0 flex-col gap-4 border-t border-border pt-4">
      {error ? <ErrorNote message={error} /> : null}
      {failure && editRows.length ? (
        <div className="flex min-w-0 flex-col items-start gap-2">
          <p className="text-sm text-muted-foreground">
            Remove an edit to keep the other changes and check again.
          </p>
          {editRows.map(([field, { label }]) => (
            <Button
              key={field}
              type="button"
              size="sm"
              variant="outline"
              className="h-auto min-h-8 max-w-full whitespace-normal text-left wrap-anywhere"
              disabled={busy}
              onClick={() => removeEdit(field)}
            >
              Remove edit for {label}
            </Button>
          ))}
        </div>
      ) : null}
      {error && preview && preview.edits !== edits ? (
        <Button
          type="button"
          className="self-start"
          variant="outline"
          disabled={busy}
          onClick={() => setEdits({ ...preview.edits })}
        >
          Undo the last edits
        </Button>
      ) : null}
      {!fresh && !error && !hasInvalidEdits ? (
        <p role="status" className="text-sm text-muted-foreground">
          Evaluating parameters…
        </p>
      ) : null}
      {fresh?.form.diagnostics.map(({ severity, parameter }, index) => {
        const label = parameterLabel(parameter);
        const text =
          severity === "error"
            ? label
              ? `Coder could not evaluate ${label}.`
              : "Coder could not evaluate the parameter form."
            : label
              ? `Coder reported a warning for ${label}.`
              : "Coder reported a warning for this form.";
        return severity === "error" ? (
          <ErrorNote key={index} message={text} />
        ) : (
          <p
            key={index}
            className="text-sm text-muted-foreground wrap-anywhere"
          >
            {text}
          </p>
        );
      })}
      {fresh?.config?.problems.map(({ code, parameter }, index) => (
        <ErrorNote
          key={index}
          message={`${parameter ? `${parameterLabel(parameter)}: ` : ""}${coderMessage(code)}`}
        />
      ))}
      {fresh?.config &&
      (fresh.config.added.length > 0 || fresh.config.removed.length > 0) ? (
        <div className="grid gap-1 text-sm text-muted-foreground wrap-anywhere">
          {fresh.config.added.length ? (
            <p>
              New parameters:{" "}
              {fresh.config.added
                .map((item) => item.displayName || item.name)
                .join(", ")}
              .
            </p>
          ) : null}
          {fresh.config.removed.length ? (
            <p>
              Removed parameters:{" "}
              {fresh.config.removed
                .map((item) => item.displayName || item.name)
                .join(", ")}
              .
            </p>
          ) : null}
        </div>
      ) : null}
      {fresh && !fresh.form.parameters.length && !fresh.invalid ? (
        <EmptyBox>No parameters on this version.</EmptyBox>
      ) : null}
      {display?.form.parameters.map((parameter) => {
        const { name: field } = parameter;
        const editableNew = display.config?.added.some(
          (item) => item.name === field,
        );
        const presetValue = preset?.values.find((item) => item.name === field);
        const locked = presetValue
          ? "preset"
          : workspace && !parameter.mutable && !editableNew
            ? "immutable"
            : undefined;
        const edit = Object.hasOwn(edits, field) ? edits[field] : undefined;
        return (
          <CoderField
            key={field}
            parameter={parameter}
            disabled={busy}
            locked={locked}
            value={edit?.value ?? parameter.value}
            edited={edit !== undefined}
            invalid={edit !== undefined && hasControlCharacter(edit.value)}
            onEdit={(value) =>
              setEdits((prior) => ({
                ...prior,
                [field]: { label: parameter.displayName || field, value },
              }))
            }
            onReset={() => removeEdit(field)}
          />
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!canReview} onClick={review}>
          Review {workspace ? "configuration" : "creation"}
        </Button>
        {editRows.length || error ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => setEdits({})}
          >
            {editRows.length ? "Reset choices" : "Recheck parameters"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
