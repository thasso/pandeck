import { useMemo } from "react";
import {
  agentRuntimeOf,
  type AccountModelOption,
  type EntryLibraryList,
  type ModelOption,
  type ThinkingLevel,
} from "@assistant/shared";
import type { ScheduleRuntimeOverrides } from "@assistant/shared/schedules";
import { Button } from "../ui/button.tsx";
import { ErrorNote, Spinner } from "./load.tsx";
import {
  ModelSelect,
  THINKING_LABELS,
  ThinkingSelect,
} from "./ModelThinkingSelect.tsx";
import {
  isAutomaticModelOption,
  slotModelOptions,
  type SlotModelOption,
} from "../../lib/credentialProfiles.ts";
import { dataOf, errorOf, type LoadState } from "../../lib/loadState.ts";

const NOT_LOADED_TITLE = "Thinking needs the model list, which is not loaded";
const NO_MODELS: readonly AccountModelOption[] = [];

/**
 * The agent definition a new-session runtime falls back to: its default model
 * and effort, and the models it lists. Absent for a persona target, whose
 * runtime is always complete.
 */
export interface RuntimeDefinitionDefaults {
  agent: string;
  /** Unknown until the definition's runtime is read. */
  model?: { provider: string; modelId: string; name?: string } | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  /** Whether an explicit model is one the definition does not list. */
  isOutside: (model: { provider: string; modelId: string }) => boolean;
}

/**
 * A definition's defaults and listed models as the agent library holds them
 * (`agentRuntimes`). Until its runtime is read the default is unknown and no
 * model counts as outside it; a runtime with a problem has no default.
 */
export function definitionRuntimeDefaults(
  library: EntryLibraryList | undefined,
  agent: string,
): RuntimeDefinitionDefaults {
  const summary = agentRuntimeOf(library, agent);
  const usable = summary && summary.problem === undefined ? summary : undefined;
  const listed = summary?.models ?? [];
  return {
    agent,
    model: usable
      ? { provider: usable.provider, modelId: usable.modelId }
      : undefined,
    thinkingLevel: usable?.thinkingLevel,
    isOutside: (model) =>
      summary !== undefined &&
      !listed.some(
        (item) =>
          item.provider === model.provider && item.modelId === model.modelId,
      ),
  };
}

type SpawnProps = {
  mode: "spawn";
  models: AccountModelOption[];
  /** The selected option, or the row's resolved runtime when none matches. */
  value: { provider: string; id: string; credentialProfileId?: string };
  placeholder: string;
  onModel: (model: AccountModelOption) => void;
  /** The model whose thinking ladder applies; absent locks the effort. */
  ladderModel: ModelOption | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  onThinking: (level: ThinkingLevel) => void;
};

type ScheduleProps = {
  mode: "schedule";
  /**
   * Every enabled and disabled account's models, as the list read stands. An
   * unanswered read (idle or loading) is never drawn as an empty list.
   */
  modelsState: LoadState<readonly AccountModelOption[]>;
  /** Read the list again after it failed. */
  onRetryModels?: (() => void) | undefined;
  value: ScheduleRuntimeOverrides;
  /** A definition target's defaults; absent for a persona target. */
  definition?: RuntimeDefinitionDefaults | undefined;
  /** The selected model's display name when no option names it. */
  modelName?: string | undefined;
  onChange: (next: ScheduleRuntimeOverrides) => void;
  /** Shown but not changeable, and no change is reported (a decision in flight). */
  disabled?: boolean | undefined;
};

/**
 * @component RuntimeEditor
 * @purpose The model and effort controls a runtime choice is made with: a
 *   sessionSpawn row's, and a new-session Schedule's (`docs/schedules.md`).
 * @useWhen A card row or detail page edits what a session will run on.
 * @intent `spawn` keeps the spawn row's controls exactly. `schedule` offers
 *   Automatic first, then each account's models (`slotModelOptions`): an
 *   Automatic pick drops a pin, an account's model pins it. For a definition
 *   target an unset field is the definition's default, marked "from {agent}";
 *   a set one is marked "set here", "not in {agent}'s models" when outside it,
 *   and "Use agent default" clears it. A selected model no account offers
 *   stays shown by its stored name, never offered as a choice. A list still
 *   loading never reads as empty. A Schedule's effort reads exactly as stored,
 *   even when the list cannot confirm it; the server judges support.
 */
export function RuntimeEditor(props: SpawnProps | ScheduleProps) {
  if (props.mode === "schedule") return <ScheduleRuntime {...props} />;
  const { models, value, placeholder, onModel, ladderModel } = props;
  return (
    <>
      <ModelSelect
        models={models}
        value={value}
        onChange={onModel}
        placeholder={placeholder}
      />
      {/* With no matched model there is no ladder to offer, and an open
          picker would show only `off` — one click silently downgrading the
          row. Locked says "not yet" instead of offering a wrong answer. */}
      <ThinkingSelect
        model={ladderModel}
        value={props.thinkingLevel}
        onChange={props.onThinking}
        locked={!ladderModel}
        {...(ladderModel ? {} : { title: NOT_LOADED_TITLE })}
      />
    </>
  );
}

function withoutModel(
  value: ScheduleRuntimeOverrides,
): ScheduleRuntimeOverrides {
  const {
    provider: _provider,
    modelId: _model,
    credentialProfileId: _account,
    ...rest
  } = value;
  return rest;
}

function ScheduleRuntime({
  modelsState,
  onRetryModels,
  value,
  definition,
  modelName,
  onChange: report,
  disabled = false,
}: ScheduleProps) {
  const onChange = (next: ScheduleRuntimeOverrides) => {
    if (!disabled) report(next);
  };
  const models = dataOf(modelsState) ?? NO_MODELS;
  const options = useMemo(() => slotModelOptions([...models]), [models]);
  const explicit =
    value.provider !== undefined && value.modelId !== undefined
      ? { provider: value.provider, modelId: value.modelId }
      : undefined;
  const effective = explicit ?? definition?.model;
  const nameOf = (model: { provider: string; modelId: string }) =>
    options.find(
      (option) =>
        option.provider === model.provider && option.id === model.modelId,
    )?.name;
  // The ladder of the model that would run: the pinned account's offer, else
  // the Automatic one, which offers every level some account accepts.
  const ladder: SlotModelOption | undefined = effective
    ? (options.find(
        (option) =>
          option.provider === effective.provider &&
          option.id === effective.modelId &&
          (value.credentialProfileId !== undefined && explicit
            ? !isAutomaticModelOption(option) &&
              option.credentialProfileId === value.credentialProfileId
            : isAutomaticModelOption(option)),
      ) ??
      options.find(
        (option) =>
          option.provider === effective.provider &&
          option.id === effective.modelId,
      ))
    : undefined;
  const loading =
    modelsState.status === "loading" || modelsState.status === "idle";
  const error = errorOf(modelsState);
  const mark = (set: boolean, outside = false) =>
    definition ? (
      <span className="text-xs text-muted-foreground">
        {set ? "set here" : `from ${definition.agent}`}
        {set && outside ? ` · not in ${definition.agent}'s models` : ""}
      </span>
    ) : null;
  const defaultButton = (clear: () => void) =>
    definition ? (
      <Button variant="ghost" size="xs" disabled={disabled} onClick={clear}>
        Use agent default
      </Button>
    ) : null;
  const defaultModelName = definition?.model
    ? (definition.model.name ??
      nameOf(definition.model) ??
      definition.model.modelId)
    : undefined;
  return (
    <div className="flex flex-col gap-2">
      <div
        role="group"
        aria-label="Model"
        className="flex flex-wrap items-center gap-1.5"
      >
        <ModelSelect
          models={options}
          value={
            explicit
              ? {
                  provider: explicit.provider,
                  id: explicit.modelId,
                  ...(value.credentialProfileId !== undefined
                    ? { credentialProfileId: value.credentialProfileId }
                    : { automatic: true as const }),
                }
              : undefined
          }
          placeholder={
            explicit
              ? (nameOf(explicit) ?? modelName ?? explicit.modelId)
              : defaultModelName !== undefined
                ? `Agent default (${defaultModelName})`
                : undefined
          }
          disabled={disabled}
          emptyLabel={
            loading ? (
              <span role="status" className="inline-flex items-center gap-2">
                <Spinner size="sm" />
                Loading credential profiles and models
              </span>
            ) : undefined
          }
          onChange={(option) =>
            onChange({
              ...withoutModel(value),
              provider: option.provider,
              modelId: option.id,
              ...(isAutomaticModelOption(option)
                ? {}
                : { credentialProfileId: option.credentialProfileId }),
            })
          }
        />
        {mark(
          explicit !== undefined,
          explicit && definition?.isOutside(explicit),
        )}
        {explicit ? defaultButton(() => onChange(withoutModel(value))) : null}
      </div>
      <div
        role="group"
        aria-label="Thinking level"
        className="flex flex-wrap items-center gap-1.5"
      >
        <ThinkingSelect
          model={ladder}
          value={value.thinkingLevel}
          onChange={(thinkingLevel) => onChange({ ...value, thinkingLevel })}
          locked={!ladder}
          exact
          disabled={disabled}
          {...(ladder ? {} : { title: NOT_LOADED_TITLE })}
          {...(value.thinkingLevel === undefined &&
          definition?.thinkingLevel !== undefined
            ? {
                placeholder: `Agent default (${THINKING_LABELS[definition.thinkingLevel]})`,
              }
            : {})}
        />
        {mark(value.thinkingLevel !== undefined)}
        {value.thinkingLevel !== undefined
          ? defaultButton(() => {
              const { thinkingLevel: _level, ...rest } = value;
              onChange(rest);
            })
          : null}
      </div>
      {error !== undefined ? (
        <ErrorNote
          message={`Credential profiles are unavailable: ${error}`}
          onRetry={onRetryModels}
        />
      ) : null}
    </div>
  );
}
