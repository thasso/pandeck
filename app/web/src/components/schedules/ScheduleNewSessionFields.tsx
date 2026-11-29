import { useId } from "react";
import {
  agentRuntimeOf,
  type AccountModelOption,
  type AgentType,
  type EntryLibraryList,
  type ProjectSummary,
  type TaskSummary,
} from "@assistant/shared";
import type {
  ScheduleNewSessionPersona,
  ScheduleNewSessionTarget,
  ScheduleRuntimeOverrides,
  ScheduleUserPatch,
} from "@assistant/shared/schedules";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select.tsx";
import { ErrorNote, PaneLoading } from "../common/load.tsx";
import {
  definitionRuntimeDefaults,
  RuntimeEditor,
} from "../common/RuntimeEditor.tsx";
import { AGENT_TYPE_DISPLAY } from "../agentTypeDisplay.ts";
import { dataOf, errorOf, type LoadState } from "../../lib/loadState.ts";
import {
  newSessionScope,
  scheduleRetargetRuntime,
  type NewSessionScope,
} from "../../lib/schedules.ts";

const NO_TASK = "none";

/**
 * What a new-session draft shows (D11): its agent, Project and Task, the
 * runtime its target change alone leaves (`runtimeBase`, what the server
 * derives when the save carries no runtime), and the runtime shown, which is
 * the user's own runtime edit when there is one. Definition → persona takes
 * its base from `retarget`, the server's own derivation; until that read is
 * ready the base is unknown and the save waits (`retargetPending`).
 */
export function newSessionDraftView(
  stored: ScheduleNewSessionTarget,
  draft: ScheduleUserPatch,
  retarget: LoadState<ScheduleRuntimeOverrides>,
): {
  scope: NewSessionScope;
  runtimeBase: ScheduleRuntimeOverrides | undefined;
  runtime: ScheduleRuntimeOverrides;
  /** A persona runtime needs model and effort; the server refuses less. */
  incomplete: boolean;
  /** Definition → persona with no runtime edit, before its read is ready. */
  retargetPending: boolean;
  retargetError: string | undefined;
} {
  const scope = newSessionScope(draft.newSessionTarget ?? stored);
  const runtimeBase = scheduleRetargetRuntime(stored, scope, dataOf(retarget));
  const runtime = draft.runtime ?? runtimeBase ?? {};
  const needsRead = retargetReadNeeded(stored, draft);
  return {
    scope,
    runtimeBase,
    runtime,
    incomplete:
      scope.agent === undefined &&
      (runtime.provider === undefined ||
        runtime.modelId === undefined ||
        runtime.thinkingLevel === undefined),
    retargetPending: needsRead && retarget.status !== "ready",
    retargetError: needsRead ? errorOf(retarget) : undefined,
  };
}

/**
 * Whether the draft's runtime comes from the retarget-runtime read: a stored
 * definition target drafted to a persona, with no runtime of the user's own.
 */
export function retargetReadNeeded(
  stored: ScheduleNewSessionTarget,
  draft: ScheduleUserPatch,
): boolean {
  return (
    stored.agent !== undefined &&
    draft.newSessionTarget !== undefined &&
    draft.newSessionTarget.agent === undefined &&
    draft.runtime === undefined
  );
}

/** A draft after the user picked another target scope (D11). */
export function draftWithScope(
  stored: ScheduleNewSessionTarget,
  draft: ScheduleUserPatch,
  scope: NewSessionScope,
): ScheduleUserPatch {
  const before = draft.newSessionTarget ?? stored;
  const next: ScheduleUserPatch = { ...draft, newSessionTarget: scope };
  // A persona ↔ definition switch replaces the runtime the user edited: the
  // shown runtime is then the switch's own (D11).
  if ((before.agent === undefined) !== (scope.agent === undefined))
    delete next.runtime;
  return next;
}

const taskLabel = (id: string, title: string | undefined) =>
  title !== undefined ? `Task-${id}: ${title}` : `Task-${id}`;

interface Props {
  scope: NewSessionScope;
  runtime: ScheduleRuntimeOverrides;
  /**
   * The retarget-runtime read behind `runtime`, when the runtime comes from
   * it: `blank` while it has no answer to show, and its failure with Retry.
   */
  retarget?:
    | { blank: boolean; error: string | undefined; onRetry: () => void }
    | undefined;
  onScope: (scope: NewSessionScope) => void;
  onRuntime: (runtime: ScheduleRuntimeOverrides) => void;
  /** The personas this server offers (`availableAgents`). */
  agentTypes: readonly AgentType[];
  agentLibrary: LoadState<EntryLibraryList>;
  /** Ordered for picking (`orderProjectsByActivity`). */
  projects: readonly ProjectSummary[];
  tasks: readonly TaskSummary[];
  /** Every account's models, as the list read stands. */
  accountModelsState: LoadState<readonly AccountModelOption[]>;
  onRetryAccountModels?: (() => void) | undefined;
}

/**
 * @component ScheduleNewSessionFields
 * @purpose A new-session Schedule's Target and Runtime sections on its detail
 *   page (`docs/schedules.md`, Web).
 * @useWhen The detail page shows a new-session Schedule.
 * @intent No kind switch. Agent offers the personas minus developer, then the
 *   non-developer definitions; Project is required; Task offers No Task, the
 *   Project's open Tasks and the current Task in whatever state. A current
 *   value no list holds stays shown and selected.
 */
export function ScheduleNewSessionFields({
  scope,
  runtime,
  retarget,
  onScope,
  onRuntime,
  agentTypes,
  agentLibrary,
  projects,
  tasks,
  accountModelsState,
  onRetryAccountModels,
}: Props) {
  const ids = useId();
  const library = dataOf(agentLibrary);
  const libraryError = errorOf(agentLibrary);
  const personas: ScheduleNewSessionPersona[] = agentTypes.filter(
    (type): type is ScheduleNewSessionPersona => type !== "developer",
  );
  if (scope.agent === undefined && !personas.includes(scope.agentType))
    personas.push(scope.agentType);
  const definitions = (library?.entries ?? [])
    .map((entry) => entry.name)
    .filter((name) => {
      const persona = agentRuntimeOf(library, name)?.persona;
      return persona !== undefined && persona !== "developer";
    });
  if (scope.agent !== undefined && !definitions.includes(scope.agent))
    definitions.push(scope.agent);
  const agentValue =
    scope.agent !== undefined
      ? `agent:${scope.agent}`
      : `persona:${scope.agentType}`;

  const projectOptions = projects.filter(
    (project) =>
      project.status !== "archived" || project.id === scope.projectId,
  );
  const currentProject = projects.find(
    (project) => project.id === scope.projectId,
  );

  const taskOptions = tasks.filter(
    (task) =>
      task.projectId === scope.projectId &&
      task.status !== "done" &&
      task.archivedAt === undefined &&
      task.id !== scope.taskId,
  );
  const currentTask =
    scope.taskId !== undefined
      ? tasks.find((task) => task.id === scope.taskId)
      : undefined;

  const definition =
    scope.agent !== undefined
      ? definitionRuntimeDefaults(library, scope.agent)
      : undefined;

  const section = "flex flex-col gap-2";
  const heading = "text-sm font-medium";
  const field = "flex flex-col gap-1";
  return (
    <>
      <section className={section} aria-labelledby={`${ids}-target`}>
        <h2 id={`${ids}-target`} className={heading}>
          Target
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className={field}>
            <span className="text-xs text-muted-foreground">Agent</span>
            <Select
              value={agentValue}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                const [kind, name] = [
                  value.slice(0, value.indexOf(":")),
                  value.slice(value.indexOf(":") + 1),
                ];
                if (kind === "agent") {
                  const persona = agentRuntimeOf(library, name)?.persona;
                  onScope({
                    ...scope,
                    agentType: persona === "assistant" ? persona : "assistant",
                    agent: name,
                  });
                } else {
                  const { agent: _agent, ...rest } = scope;
                  onScope({
                    ...rest,
                    agentType: name as ScheduleNewSessionPersona,
                  });
                }
              }}
            >
              <SelectTrigger size="sm" aria-label="Agent">
                <SelectValue>
                  {scope.agent ?? AGENT_TYPE_DISPLAY[scope.agentType].label}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {personas.map((type) => (
                  <SelectItem key={type} value={`persona:${type}`}>
                    {AGENT_TYPE_DISPLAY[type].label}
                  </SelectItem>
                ))}
                {definitions.map((name) => (
                  <SelectItem key={name} value={`agent:${name}`}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className={field}>
            <span className="text-xs text-muted-foreground">Project</span>
            <Select
              value={scope.projectId}
              onValueChange={(value) => {
                if (typeof value !== "string" || value === scope.projectId)
                  return;
                // A Task belongs to its Project.
                const { taskId: _task, ...rest } = scope;
                onScope({ ...rest, projectId: value });
              }}
            >
              <SelectTrigger size="sm" aria-label="Project">
                <SelectValue>
                  {currentProject?.name ?? scope.projectId}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {projectOptions.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.name}
                  </SelectItem>
                ))}
                {currentProject ? null : (
                  <SelectItem value={scope.projectId}>
                    {scope.projectId}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>
          <div className={field}>
            <span className="text-xs text-muted-foreground">Task</span>
            <Select
              value={scope.taskId ?? NO_TASK}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                const { taskId: _task, ...rest } = scope;
                onScope(value === NO_TASK ? rest : { ...rest, taskId: value });
              }}
            >
              <SelectTrigger size="sm" aria-label="Task">
                <SelectValue>
                  {scope.taskId !== undefined
                    ? taskLabel(scope.taskId, currentTask?.title)
                    : "No Task"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_TASK}>No Task</SelectItem>
                {taskOptions.map((task) => (
                  <SelectItem key={task.id} value={task.id}>
                    {taskLabel(task.id, task.title)}
                  </SelectItem>
                ))}
                {scope.taskId !== undefined ? (
                  <SelectItem value={scope.taskId}>
                    {taskLabel(scope.taskId, currentTask?.title)}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
        </div>
        {libraryError ? <ErrorNote message={libraryError} /> : null}
      </section>
      <section className={section} aria-labelledby={`${ids}-runtime`}>
        <h2 id={`${ids}-runtime`} className={heading}>
          Runtime
        </h2>
        {retarget?.error !== undefined ? (
          <ErrorNote message={retarget.error} onRetry={retarget.onRetry} />
        ) : null}
        {retarget?.blank === true ? (
          retarget.error === undefined ? (
            <PaneLoading />
          ) : null
        ) : (
          <RuntimeEditor
            mode="schedule"
            modelsState={accountModelsState}
            onRetryModels={onRetryAccountModels}
            value={runtime}
            definition={definition}
            onChange={onRuntime}
          />
        )}
      </section>
    </>
  );
}
