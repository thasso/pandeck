import { useMemo, type ReactNode } from "react";
import {
  agentRuntimeOf,
  type AccountModelOption,
  type EntryLibraryList,
  type ScheduleChangeApprovalBody as ScheduleChangeBody,
  type ScheduleChangeApprovalItem,
  type ScheduleChangeField,
  type ScheduleChangeResolutionEdits,
  type ScheduleRuntimePreview,
} from "@assistant/shared";
import {
  formatScheduleInstant,
  nextOccurrencesAfter,
  scheduleTimingError,
  scheduleTimingFutureError,
  type ScheduleNewSessionTarget,
  type ScheduleRuntimeOverrides,
  type ScheduleTarget,
  type ScheduleTiming,
  type ScheduleTimingInput,
} from "@assistant/shared/schedules";
import { Label } from "./ui/label.tsx";
import { Textarea } from "./ui/textarea.tsx";
import { ErrorNote } from "./common/load.tsx";
import {
  definitionRuntimeDefaults,
  RuntimeEditor,
  type RuntimeDefinitionDefaults,
} from "./common/RuntimeEditor.tsx";
import { runtimeLabel } from "./common/runtimeLabel.ts";
import { Markdown } from "./Markdown.tsx";
import { ScheduleTimingFields } from "./schedules/ScheduleTimingFields.tsx";
import { newSessionTargetLine } from "./schedules/scheduleTargetLine.ts";
import { openInApp } from "./schedules/scheduleLinks.ts";
import { useScheduleSessionTitles } from "./schedules/useScheduleSessionTitles.ts";
import { schedulePath } from "../hooks/useSessionRouting.ts";
import { useNow } from "../hooks/useNow.ts";
import { describeScheduleTiming } from "../lib/schedules.ts";
import { dataOf, type LoadState } from "../lib/loadState.ts";
import { wireValueEqual } from "../lib/wireValueEqual.ts";

/** One row's adjustments; a group is present only once the user set it. */
export interface ScheduleRowEdit {
  prompt?: string;
  timing?: ScheduleTimingInput;
  /** The whole runtime, replacing the row's: an absent field is the default. */
  runtime?: ScheduleRuntimeOverrides;
}

export type ScheduleEditsByRow = Readonly<Record<string, ScheduleRowEdit>>;

type Operation = ScheduleChangeApprovalItem["operation"];

/** The user-approved per-row operation labels (R1). */
const OPERATION_LABEL: Record<Operation, string> = {
  create: "Create",
  update: "Change",
  enable: "Switch on",
  disable: "Switch off",
  delete: "Delete",
};

const FIELD_ORDER: readonly ScheduleChangeField[] = [
  "name",
  "prompt",
  "timing",
  "target",
];

const FIELD_LABEL: Record<ScheduleChangeField, string> = {
  name: "Name",
  prompt: "Prompt",
  timing: "Timing",
  target: "Target",
};

const RUNTIME_KEYS = [
  "provider",
  "modelId",
  "thinkingLevel",
  "credentialProfileId",
] as const;

const editsRow = (operation: Operation) =>
  operation === "create" || operation === "update";

function zoneless(timing: ScheduleTiming | ScheduleTimingInput) {
  const { timeZone: _zone, ...input } = timing as ScheduleTiming;
  return input as ScheduleTimingInput;
}

function inZone(input: ScheduleTimingInput, zone: string): ScheduleTiming {
  return { ...input, timeZone: zone } as ScheduleTiming;
}

/**
 * What Approve carries: per row, exactly the groups the user set
 * (`rowId|prompt|timing|runtime`, the server's strict edit keys). A timing
 * carries no zone — the Schedule's own is kept — and a runtime is the whole
 * replacement. A card nobody touched sends nothing, the same as approving
 * the proposal unedited.
 */
export function scheduleChangeResolutionEdits(
  body: ScheduleChangeBody,
  edits: ScheduleEditsByRow,
): ScheduleChangeResolutionEdits | undefined {
  const items: ScheduleChangeResolutionEdits["items"] = [];
  for (const { rowId } of body.items) {
    const edit = edits[rowId];
    if (!edit) continue;
    const item: ScheduleChangeResolutionEdits["items"][number] = { rowId };
    if (edit.prompt !== undefined) item.prompt = edit.prompt;
    if (edit.timing !== undefined) item.timing = zoneless(edit.timing);
    if (edit.runtime !== undefined) {
      const runtime: ScheduleRuntimeOverrides = {};
      for (const key of RUNTIME_KEYS)
        if (edit.runtime[key] !== undefined)
          Object.assign(runtime, { [key]: edit.runtime[key] });
      item.runtime = runtime;
    }
    if (Object.keys(item).length > 1) items.push(item);
  }
  return items.length > 0 ? { kind: "scheduleChange", items } : undefined;
}

const sameModel = (
  a: { provider: string; modelId: string },
  b: { provider: string; modelId: string },
) => a.provider === b.provider && a.modelId === b.modelId;

/**
 * The runtime a row proposes, as overrides: the target's own, with the
 * preview's explicit fields (the server's reading of the same Schedule).
 */
function proposedRuntime(
  target: ScheduleNewSessionTarget,
  preview: ScheduleRuntimePreview | undefined,
): ScheduleRuntimeOverrides {
  const runtime: ScheduleRuntimeOverrides = { ...target.runtime };
  if (preview?.model.source === "explicit") {
    runtime.provider = preview.model.value.provider;
    runtime.modelId = preview.model.value.modelId;
  }
  if (preview?.thinkingLevel.source === "explicit")
    runtime.thinkingLevel = preview.thinkingLevel.value;
  return runtime;
}

/**
 * A definition target's defaults. The agent library is the authority: it
 * names the default an override falls back to and the models the definition
 * lists, so a newly picked model is judged correctly. Until the library holds
 * the definition, the row's preview stands in, which knows only the fields it
 * did not override and whether the proposed model is outside.
 */
function definitionOf(
  target: ScheduleNewSessionTarget,
  preview: ScheduleRuntimePreview | undefined,
  library: EntryLibraryList | undefined,
): RuntimeDefinitionDefaults | undefined {
  if (target.agent === undefined) return undefined;
  const previewDefault =
    preview?.model.source === "definition" ? preview.model.value : undefined;
  if (agentRuntimeOf(library, target.agent) !== undefined) {
    const defaults = definitionRuntimeDefaults(library, target.agent);
    const name =
      defaults.model &&
      previewDefault &&
      sameModel(defaults.model, previewDefault)
        ? previewDefault.modelName
        : undefined;
    return name !== undefined && defaults.model
      ? { ...defaults, model: { ...defaults.model, name } }
      : defaults;
  }
  const proposed = preview?.model;
  return {
    agent: target.agent,
    model: previewDefault
      ? {
          provider: previewDefault.provider,
          modelId: previewDefault.modelId,
          ...(previewDefault.modelName !== undefined
            ? { name: previewDefault.modelName }
            : {}),
        }
      : undefined,
    thinkingLevel:
      preview?.thinkingLevel.source === "definition"
        ? preview.thinkingLevel.value
        : undefined,
    isOutside: (model) =>
      proposed?.outsideDefinition === true && sameModel(model, proposed.value),
  };
}

interface BodyProps {
  approvalId: string;
  body: ScheduleChangeBody;
  /** The card awaits the user: create/update rows offer their editors. */
  editable: boolean;
  /** A decision is in flight: the editors stay shown but take no edit. */
  locked: boolean;
  edits: ScheduleEditsByRow;
  onEdit: (rowId: string, patch: ScheduleRowEdit) => void;
  /** Every account's models, as the list read stands. */
  modelsState: LoadState<readonly AccountModelOption[]>;
  onRetryModels?: (() => void) | undefined;
  /** The agent definitions' runtimes; absent until the chat host holds them. */
  agentLibrary?: LoadState<EntryLibraryList> | undefined;
  projectNames?: Readonly<Record<string, string>> | undefined;
  onOpenSchedule?: ((id: string) => void) | undefined;
}

/**
 * @component ScheduleChangeApprovalBody
 * @purpose The body of a Schedule change card (`docs/schedules.md`, "Who may
 *   change what"): each queued row read, and adjusted before Approve.
 * @useWhen `ApprovalCard` shows a `scheduleChange` body.
 * @intent One region per row, named by the Schedule: its operation, target
 *   line, an update's wordless before/after, and its next occurrences.
 *   Create/update rows of a pending card edit prompt, timing and (for a new
 *   session) runtime; nothing edits kind, Agent, Project or Task, and no row
 *   is skipped. Edits stay in the card until Approve carries them; while a
 *   decision is in flight the editors are locked. A resolved card is
 *   read-only and shows the server's values: each written Schedule links to
 *   its page and a row's own failure shows verbatim beside it.
 */
export function ScheduleChangeApprovalBody({
  approvalId,
  body,
  editable,
  locked,
  edits,
  onEdit,
  modelsState,
  onRetryModels,
  agentLibrary,
  projectNames,
  onOpenSchedule,
}: BodyProps) {
  const nowMs = useNow(60_000);
  const sessionIds = useMemo(
    () =>
      body.items.flatMap((item) =>
        [item.before?.target, item.after.target].flatMap((target) =>
          target?.kind === "session" ? [target.sessionId] : [],
        ),
      ),
    [body.items],
  );
  const titleOf = useScheduleSessionTitles(sessionIds);
  const targetLine = (target: ScheduleTarget): string => {
    if (target.kind === "newSession")
      return newSessionTargetLine(target, projectNames?.[target.projectId]);
    const title = titleOf(target.sessionId);
    if (title?.existence === "missing") return "Deleted session";
    return title?.title ?? target.sessionId;
  };
  const library = agentLibrary ? dataOf(agentLibrary) : undefined;
  return (
    <div className="flex flex-col gap-3">
      {body.requiresEnterprise ? (
        <p className="text-muted-foreground">Requires enterprise</p>
      ) : null}
      {body.items.map((item) => (
        <ScheduleChangeRow
          key={item.rowId}
          ns={`${approvalId}-${item.rowId}`}
          item={item}
          editable={editable && editsRow(item.operation)}
          locked={locked}
          edit={edits[item.rowId]}
          onEdit={onEdit}
          nowMs={nowMs}
          targetLine={targetLine}
          modelsState={modelsState}
          onRetryModels={onRetryModels}
          library={library}
          onOpenSchedule={onOpenSchedule}
        />
      ))}
    </div>
  );
}

function ScheduleChangeRow({
  ns,
  item,
  editable,
  locked,
  edit,
  onEdit,
  nowMs,
  targetLine,
  modelsState,
  onRetryModels,
  library,
  onOpenSchedule,
}: {
  ns: string;
  item: ScheduleChangeApprovalItem;
  editable: boolean;
  locked: boolean;
  edit: ScheduleRowEdit | undefined;
  onEdit: (rowId: string, patch: ScheduleRowEdit) => void;
  nowMs: number;
  targetLine: (target: ScheduleTarget) => string;
  modelsState: LoadState<readonly AccountModelOption[]>;
  onRetryModels: (() => void) | undefined;
  library: EntryLibraryList | undefined;
  onOpenSchedule: ((id: string) => void) | undefined;
}) {
  const { after, before, rowId } = item;
  const zone = after.timing.timeZone;
  const prompt = edit?.prompt ?? after.prompt;
  const timingInput = edit?.timing ?? zoneless(after.timing);
  const editedTiming = edit?.timing ? inZone(edit.timing, zone) : undefined;
  const timingInvalid =
    editedTiming !== undefined && scheduleTimingError(editedTiming) !== null;
  const timingNote = editedTiming
    ? (scheduleTimingError(editedTiming) ??
      scheduleTimingFutureError(editedTiming, nowMs))
    : null;
  const occurrences = editedTiming
    ? timingInvalid
      ? []
      : nextOccurrencesAfter(editedTiming, nowMs, 3)
    : item.nextOccurrences.slice(0, 3);

  // An update's before/after: the fields it sets, plus the ones edited here.
  const changed = new Set<ScheduleChangeField>(
    item.operation === "update" ? (item.changes ?? []) : [],
  );
  if (item.operation === "update") {
    if (edit?.prompt !== undefined) changed.add("prompt");
    if (edit?.timing !== undefined) changed.add("timing");
  }
  const diffValue = (field: ScheduleChangeField, side: "before" | "after") => {
    const snapshot = side === "before" ? before : after;
    if (!snapshot) return undefined;
    if (field === "name") return snapshot.name;
    if (field === "prompt") return side === "after" ? prompt : snapshot.prompt;
    if (field === "timing")
      return describeScheduleTiming(
        side === "after" ? timingInput : snapshot.timing,
      );
    return targetLine(snapshot.target);
  };
  const diff = before
    ? FIELD_ORDER.filter((field) => changed.has(field))
        .map((field) => ({
          field,
          from: diffValue(field, "before") ?? "",
          to: diffValue(field, "after") ?? "",
        }))
        // A runtime-only target change reads in the Runtime section.
        .filter(({ field, from, to }) => field !== "target" || from !== to)
    : [];
  const inDiff = new Set(diff.map(({ field }) => field));

  const name = item.result ? (
    <a
      href={schedulePath(item.result.scheduleId)}
      className="hover:underline"
      onClick={(event) => {
        const id = item.result!.scheduleId;
        if (onOpenSchedule)
          openInApp(event, schedulePath(id), () => onOpenSchedule(id));
      }}
    >
      {after.name}
    </a>
  ) : (
    after.name
  );

  const label = "text-xs text-muted-foreground";
  const heading = "text-xs font-medium text-foreground";
  return (
    <section
      role="region"
      aria-labelledby={`${ns}-name`}
      className="flex flex-col gap-2 border-t pt-3 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <span className={label}>{OPERATION_LABEL[item.operation]}</span>
        <span id={`${ns}-name`} className="font-medium text-foreground">
          {name}
        </span>
      </div>
      <dl className="flex flex-col gap-1">
        {inDiff.has("target") ? null : (
          <Field field="target">{targetLine(after.target)}</Field>
        )}
        {diff.map(({ field, from, to }) => (
          <Field key={field} field={field}>
            <del className="text-muted-foreground">
              {field === "prompt" ? <Markdown text={from} inline /> : from}
            </del>
            <ins className="text-foreground no-underline">
              {field === "prompt" ? <Markdown text={to} inline /> : to}
            </ins>
          </Field>
        ))}
        {!editable && !inDiff.has("prompt") ? (
          <Field field="prompt">
            <Markdown text={after.prompt} inline />
          </Field>
        ) : null}
        {!editable && !inDiff.has("timing") ? (
          <Field field="timing">{describeScheduleTiming(after.timing)}</Field>
        ) : null}
      </dl>
      {editable ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${ns}-prompt`}>Prompt</Label>
          <Textarea
            id={`${ns}-prompt`}
            rows={3}
            disabled={locked}
            aria-invalid={!prompt.trim() || undefined}
            value={prompt}
            onChange={(event) => onEdit(rowId, { prompt: event.target.value })}
          />
        </div>
      ) : null}
      {editable ? (
        <div className="flex flex-col gap-1.5">
          <h4 id={`${ns}-timing`} className={heading}>
            Timing
          </h4>
          <ScheduleTimingFields
            idPrefix={`${ns}-timing`}
            value={timingInput}
            invalid={timingNote !== null}
            describedBy={timingNote ? `${ns}-timing-error` : undefined}
            disabled={locked}
            onChange={(timing) => onEdit(rowId, { timing })}
          />
          {timingNote ? (
            <p id={`${ns}-timing-error`} className="text-sm text-destructive">
              {timingNote}
            </p>
          ) : null}
        </div>
      ) : null}
      {occurrences.length > 0 ? (
        <div className="flex flex-col gap-1">
          <h4 className={heading}>Next occurrences</h4>
          <ul className="flex flex-col gap-0.5 text-foreground">
            {occurrences.map((at) => (
              <li key={at}>{formatScheduleInstant(at, zone)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {after.target.kind === "newSession" && item.operation !== "delete" ? (
        <RowRuntime
          target={after.target}
          before={
            item.operation === "update" && before?.target.kind === "newSession"
              ? before.target
              : undefined
          }
          preview={item.runtimePreview}
          editable={editable}
          locked={locked}
          edited={edit?.runtime}
          onChange={(runtime) => onEdit(rowId, { runtime })}
          modelsState={modelsState}
          onRetryModels={onRetryModels}
          library={library}
        />
      ) : null}
      {item.error ? <ErrorNote message={item.error} /> : null}
    </section>
  );
}

/** One labelled value; an update's before and after stack in it. */
function Field({
  field,
  children,
}: {
  field: ScheduleChangeField;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{FIELD_LABEL[field]}</dt>
      <dd className="flex min-w-0 flex-col gap-0.5 text-foreground">
        {children}
      </dd>
    </div>
  );
}

/**
 * A new-session row's runtime: the shared editor while the row is editable,
 * and always one summary line (model · effort · account, Automatic when no
 * account is pinned). An untouched row reads the server's preview. An update
 * of a new-session Schedule whose runtime differs from the stored one (the
 * agent's change or the user's edit) strikes the stored line above the new.
 */
function RowRuntime({
  target,
  before,
  preview,
  editable,
  locked,
  edited,
  onChange,
  modelsState,
  onRetryModels,
  library,
}: {
  target: ScheduleNewSessionTarget;
  /** The stored new-session target an update replaces; absent otherwise. */
  before: ScheduleNewSessionTarget | undefined;
  preview: ScheduleRuntimePreview | undefined;
  editable: boolean;
  locked: boolean;
  edited: ScheduleRuntimeOverrides | undefined;
  onChange: (runtime: ScheduleRuntimeOverrides) => void;
  modelsState: LoadState<readonly AccountModelOption[]>;
  onRetryModels: (() => void) | undefined;
  library: EntryLibraryList | undefined;
}) {
  const definition = definitionOf(target, preview, library);
  const value = edited ?? proposedRuntime(target, preview);
  const models = dataOf(modelsState);
  const previewModel = preview?.model.value;
  const explicitOf = (runtime: ScheduleRuntimeOverrides) =>
    runtime.provider !== undefined && runtime.modelId !== undefined
      ? { provider: runtime.provider, modelId: runtime.modelId }
      : undefined;
  const previewNameOf = (model: { provider: string; modelId: string }) =>
    previewModel && sameModel(model, previewModel)
      ? previewModel.modelName
      : undefined;
  const explicit = explicitOf(value);
  const modelName = explicit ? previewNameOf(explicit) : undefined;
  const optionName = (model: { provider: string; modelId: string }) =>
    models?.find(
      (option) =>
        option.provider === model.provider && option.id === model.modelId,
    )?.name;
  /** A runtime's line from its own fields and its definition's defaults. */
  const summaryOf = (
    runtime: ScheduleRuntimeOverrides,
    defaults: RuntimeDefinitionDefaults | undefined,
  ) => {
    const model = explicitOf(runtime);
    return runtimeLabel({
      model: model
        ? (optionName(model) ?? previewNameOf(model) ?? model.modelId)
        : defaults?.model
          ? (defaults.model.name ??
            optionName(defaults.model) ??
            defaults.model.modelId)
          : undefined,
      thinkingLevel: runtime.thinkingLevel ?? defaults?.thinkingLevel,
      account:
        runtime.credentialProfileId !== undefined
          ? (models?.find(
              (option) =>
                option.credentialProfileId === runtime.credentialProfileId,
            )?.accountName ??
            (runtime.credentialProfileId === target.runtime.credentialProfileId
              ? preview?.accountName
              : undefined) ??
            runtime.credentialProfileId)
          : "Automatic",
    });
  };
  const summary =
    edited === undefined && preview
      ? runtimeLabel({
          model: preview.model.value.modelName ?? preview.model.value.modelId,
          thinkingLevel: preview.thinkingLevel.value,
          account: preview.accountName ?? "Automatic",
        })
      : summaryOf(value, definition);
  // The stored runtime, read with its own definition (the row's preview
  // stands in for the same agent's defaults until the library holds them).
  const beforeSummary =
    before && !wireValueEqual(before.runtime, value)
      ? summaryOf(
          before.runtime,
          definitionOf(
            before,
            before.agent === target.agent ? preview : undefined,
            library,
          ),
        )
      : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-xs font-medium text-foreground">Runtime</h4>
      {editable ? (
        <RuntimeEditor
          mode="schedule"
          modelsState={modelsState}
          onRetryModels={onRetryModels}
          value={value}
          definition={definition}
          modelName={modelName}
          onChange={onChange}
          disabled={locked}
        />
      ) : null}
      {beforeSummary !== undefined && beforeSummary !== summary ? (
        <p className="flex flex-col gap-0.5">
          <del className="text-muted-foreground">{beforeSummary}</del>
          <ins className="text-foreground no-underline">{summary}</ins>
        </p>
      ) : (
        <p className="text-foreground">{summary}</p>
      )}
    </div>
  );
}
