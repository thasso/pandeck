/**
 * The new-session draft record: what the first send will create, staged on
 * the client until then. Pure, so the rules that decide what a restage keeps
 * are tested here rather than inside `App`.
 *
 * The agent definition a draft starts as (`docs/agent-definitions.md` "UI")
 * is ON the record. Every restage builds a new record, and only a caller that
 * keeps the role passes it on: a model, effort, account or Build/Plan pick
 * keeps it, since what runs a role is the user's choice, while a persona pick
 * and every fresh start drop it without each caller having to remember.
 */
import {
  accountServesModel,
  agentRuntimeOf,
  executableHarnessForModelProvider,
  type AgentType,
  type CredentialProfileProvider,
  type EntryLibraryList,
  type Harness,
  type SessionMode,
  type ThinkingLevel,
} from "@assistant/shared";
import type { HarnessSendInput } from "../hooks/useAssistant.ts";
import { hasModeAxis } from "./sessionCapabilities.ts";

export interface StagedSessionRecord {
  id: string;
  harness: Harness;
  agentType: AgentType;
  provider?: string;
  modelId?: string;
  thinkingLevel: ThinkingLevel;
  /** Build/Plan staged for the first send (absent = Build). */
  mode?: SessionMode;
  /** The agent definition this session starts as. */
  agent?: string;
}

export interface StagedSessionInput {
  id: string;
  harness: Harness;
  agentType: AgentType;
  provider?: string | undefined;
  modelId?: string | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  mode: SessionMode | undefined;
  /** Only a restage that keeps the role passes it on. */
  agent?: string | undefined;
}

/** The record a (re)stage writes. */
export function stagedSessionRecord(
  input: StagedSessionInput,
): StagedSessionRecord {
  return {
    id: input.id,
    harness: input.harness,
    agentType: input.agentType,
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    thinkingLevel: input.thinkingLevel ?? "off",
    // Only the personas WITH the mode axis can carry Plan, so a switch to an
    // assistant persona drops it rather than hiding it.
    ...(hasModeAxis({ agentType: input.agentType }) && input.mode !== undefined
      ? { mode: input.mode }
      : {}),
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
  };
}

/**
 * The agent a persona switch keeps: staging context (a worktree) restages the
 * same persona and keeps it; another persona is not the agent's any more.
 */
export function agentAcrossPersonaSwitch(
  current:
    { agentType: AgentType; agent?: string | undefined } | null | undefined,
  agentType: AgentType,
): string | undefined {
  return current?.agentType === agentType ? current.agent : undefined;
}

/**
 * The draft once the user has left the new-session page: Plan and a picked
 * agent belong to the draft they left, not to whatever the page stages next.
 */
export function leftNewSessionPage(
  record: StagedSessionRecord | null,
): StagedSessionRecord | null {
  if (!record || (record.mode === undefined && record.agent === undefined))
    return record;
  const { mode: _spent, agent: _left, ...rest } = record;
  return rest;
}

/** What the pickers show for the draft right now. */
export interface DraftRuntime {
  /** The staged session's id, when the draft has one of its own. */
  id?: string | undefined;
  harness: Harness;
  agentType: AgentType;
  /** The account picked for it. */
  credentialProfileId?: string | undefined;
  /** Whether only enterprise accounts may run it, as the switch shows now. */
  requiresEnterprise?: boolean | undefined;
  provider?: string | undefined;
  modelId?: string | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  mode?: SessionMode | undefined;
  agent?: string | undefined;
  /** The compaction window picked for it (`null`: provider default); none when unpicked. */
  compactionWindow?: number | null | undefined;
}

/**
 * A failed first send re-issued, from the composer or a Retry button. Its
 * consumed context (the Task, the worktree, the project to provision in) and
 * request identity are the held send's; what RUNS it is what the pickers show
 * now — engine, persona, account and its enterprise requirement, model, effort,
 * agent and compaction window — so a pick made after the failure is the one sent, and a dropped
 * agent stays dropped. A pick
 * that restaged the draft gave it a new id, which the send takes too, so it
 * lands on the session the page shows.
 */
export function reissuedFirstSend(
  held: HarnessSendInput,
  draft: DraftRuntime,
  content: Pick<HarnessSendInput, "text" | "attachments">,
): HarnessSendInput {
  const {
    agentType: _persona,
    credentialProfileId: _account,
    requiresEnterprise: _enterprise,
    modelProvider: _provider,
    modelId: _model,
    thinkingLevel: _thinking,
    mode: _mode,
    agent: _agent,
    compactionWindow: _window,
    ...context
  } = held;
  return {
    ...context,
    // The window the inspector shows now: a pick edited since the failure,
    // or none when the model changed and its default applies.
    ...(draft.compactionWindow !== undefined
      ? { compactionWindow: draft.compactionWindow }
      : {}),
    id: draft.id ?? held.id,
    harness: draft.harness,
    agentType: draft.agentType,
    ...(draft.credentialProfileId !== undefined
      ? { credentialProfileId: draft.credentialProfileId }
      : {}),
    ...(draft.requiresEnterprise ? { requiresEnterprise: true } : {}),
    ...(draft.provider !== undefined ? { modelProvider: draft.provider } : {}),
    ...(draft.modelId !== undefined ? { modelId: draft.modelId } : {}),
    ...(draft.thinkingLevel !== undefined
      ? { thinkingLevel: draft.thinkingLevel }
      : {}),
    ...(draft.mode !== undefined ? { mode: draft.mode } : {}),
    ...(draft.agent !== undefined ? { agent: draft.agent } : {}),
    text: content.text,
    ...(content.attachments !== undefined
      ? { attachments: content.attachments }
      : {}),
  };
}

/**
 * Whether the new-session page offers a compaction-window pick: only for a
 * draft that has not started and whose first send can carry one. A
 * worktree-comment review creates its session through a handoff that takes no
 * window, both while staged and while a sent one is held for retry (a held
 * send without `input` is such a handoff).
 */
export function offersNewSessionWindow(draft: {
  started: boolean;
  staged: boolean;
  reviewStaged: boolean;
  held: { input: unknown } | null;
}): boolean {
  if (draft.started || !draft.staged || draft.reviewStaged) return false;
  return !(draft.held && draft.held.input === null);
}

/** The compaction window the definition `name` starts its sessions with. */
export function agentWindowDefault(
  list: EntryLibraryList | undefined,
  name: string,
): number | undefined {
  const runtime = agentRuntimeOf(list, name);
  return runtime && runtime.problem === undefined
    ? runtime.compactionWindow
    : undefined;
}

/** A draft without its agent definition: the same runtime, a plain session. */
export function withoutAgent(record: StagedSessionRecord): StagedSessionRecord {
  if (record.agent === undefined) return record;
  const { agent: _dropped, ...plain } = record;
  return plain;
}

/** One runtime a definition can be staged on, as its row in the list says. */
interface AgentPrefill {
  persona: "developer" | "assistant";
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

/** An account as staging reads it: which models it serves. */
type StagingAccount = { id: string; provider: CredentialProfileProvider };

/**
 * The runtime picking the definition `name` pre-fills: its first listed model
 * that resolves and that an enabled account can run, at its effort. The user
 * may pick any other afterwards. Undefined when none can, or the definition
 * itself is unknown or broken.
 */
export function agentPrefill(
  list: EntryLibraryList | undefined,
  name: string,
  accounts: ReadonlyArray<StagingAccount>,
): AgentPrefill | undefined {
  const runtime = agentRuntimeOf(list, name);
  if (!runtime?.persona) return undefined;
  const runnable = (provider: string) =>
    accounts.some((account) => accountServesModel(account, provider));
  const listed =
    runtime.problem === undefined
      ? [runtime, ...runtime.models.slice(1)]
      : (runtime.models ?? []);
  for (const model of listed)
    if (model.provider !== undefined && runnable(model.provider))
      return {
        persona: runtime.persona,
        provider: model.provider,
        modelId: model.modelId,
        thinkingLevel: model.thinkingLevel,
      };
  return undefined;
}

/**
 * What staging the definition `name` sets: its persona, and the runtime it
 * pre-fills (`agentPrefill`) with the account to run it on — the picked one
 * when it is of the model's provider, else the first of that provider.
 * Undefined when the definition cannot be staged, so a pick is never staged
 * on another provider's account.
 */
export function agentDraft(
  list: EntryLibraryList | undefined,
  name: string,
  accounts: ReadonlyArray<StagingAccount>,
  pickedAccountId: string | null | undefined,
):
  | (Omit<StagedSessionInput, "id" | "mode"> & {
      agent: string;
      accountId: string;
    })
  | undefined {
  const prefill = agentPrefill(list, name, accounts);
  if (!prefill) return undefined;
  const harness = executableHarnessForModelProvider(prefill.provider);
  if (!harness) return undefined;
  const serves = (candidate: StagingAccount) =>
    accountServesModel(candidate, prefill.provider);
  const account =
    accounts.find(
      (candidate) => candidate.id === pickedAccountId && serves(candidate),
    ) ?? accounts.find(serves);
  if (!account) return undefined;
  return {
    harness,
    agentType: prefill.persona,
    provider: prefill.provider,
    modelId: prefill.modelId,
    thinkingLevel: prefill.thinkingLevel,
    agent: name,
    accountId: account.id,
  };
}

/**
 * Whether a draft's role survives a new agents list: dropped when the
 * definition is gone, broken beyond its models, or runs as another persona
 * now; else kept. Its runtime is never restaged: what the pickers show is the
 * user's choice, and the first send runs it. An unread list says nothing, so
 * it keeps.
 *
 * A persona is not restaged under the user: it decides which worktree the
 * draft needs, and a draft whose first send is held for retry offers no
 * persona or worktree picker any more. Restaging it would leave a Developer
 * draft without a worktree that no control can give it.
 */
export function reconcileStagedAgent(
  record: StagedSessionRecord | null,
  list: EntryLibraryList | undefined,
): "keep" | "drop" {
  if (!record?.agent || !list) return "keep";
  const runtime = agentRuntimeOf(list, record.agent);
  if (!runtime?.persona) return "drop";
  return runtime.persona === record.agentType ? "keep" : "drop";
}
