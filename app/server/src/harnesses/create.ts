/**
 * Creating a session on either engine (`docs/agent-harnesses.md` step 11): the
 * one place that knows each engine's creation sequence, so a caller names what
 * the session starts with and never repeats how. Callers keep what is theirs:
 * admission, the model selection and how a missing model is reported, and what
 * they do with the session once it exists. Preparation lives in the harness
 * ports for each creation flow.
 */
import { randomUUID } from "node:crypto";
import {
  isHarness,
  isSessionPeerTurnCap,
  modelKey,
  savedHarnessDriveRefusal,
  unavailableHarnessReason,
} from "@assistant/shared";
import type {
  AgentType,
  SavedHarness,
  SessionMode,
  ThinkingLevel,
} from "@assistant/shared";
import {
  freezeSessionAgent,
  type SessionAgent,
} from "../agents/sessionAgent.ts";
import { claudeSdkStore } from "../claudeSdk/claudeSdkStore.ts";
import {
  sessionStore,
  type ScheduledSessionClaim,
} from "../db/sessionStore.ts";
import { credentialProfileById } from "../credentialProfiles.ts";
import { linkSessionToWorktree } from "../db/worktreeStore.ts";
import { admitWorktreeHolder } from "../db/worktreeAdmission.ts";
import type { LiveSession } from "../harness.ts";
import { piStore } from "../piSdk/piStore.ts";
import {
  sessionPromptConditions,
  type SessionPromptEvidence,
} from "../promptConditions.ts";
import { sessionSkillPreset, sessionSkills } from "../sessionSkills.ts";
import { getSettings } from "../settings.ts";
import {
  checkWorktreeCheckout,
  checkoutCwd,
  withCheckedCheckout,
} from "../worktrees/sessionCwd.ts";
import { broadcastWorktreeEdgeChange } from "../worktrees/worktrees.ts";
import { harnessRegistry } from "./registry.ts";
import { assertSessionDrive } from "./sessionDrive.ts";

/** Why a session cannot run under an id another engine holds. */
export function sessionIdTakenMessage(
  id: string,
  holder: SavedHarness,
): string {
  return (
    savedHarnessDriveRefusal(holder) ??
    `Session ${id} belongs to the ${holder} harness.`
  );
}

/** Another engine already holds the id a Claude session was to run under. */
export class SessionIdTakenError extends Error {
  constructor(
    readonly sessionId: string,
    readonly holder: SavedHarness,
  ) {
    super(sessionIdTakenMessage(sessionId, holder));
    this.name = "SessionIdTakenError";
  }
}

/**
 * A Claude id that an agent creation may not use. `acquire` returns an
 * existing session as it is — its persona, model, effort and account, not the
 * ones this creation names — and the agent row is insert-only, written before
 * the session: either way a definition could end up describing a session that
 * runs something else, so the creation is refused instead.
 */
export class SessionAgentConflictError extends Error {
  constructor(
    readonly sessionId: string,
    /** The stored agent row, if any. */
    frozen: string | undefined,
    agentName: string | undefined,
    sessionExists: boolean,
  ) {
    const wanted =
      agentName === undefined
        ? "a plain session"
        : `the "${agentName}" agent as it is defined now`;
    super(
      agentName !== undefined && sessionExists
        ? `Session ${sessionId} already exists, and an agent only ever starts a new session; start a new session to run "${agentName}".`
        : `Session ${sessionId} is already bound to ${boundTo(frozen)}, not to ${wanted}; start a new session${agentName === undefined ? "" : " to run it"}.`,
    );
    this.name = "SessionAgentConflictError";
  }
}

/** What an id is bound to, in words: its stored agent row, or none. */
function boundTo(frozen: string | undefined): string {
  if (frozen === undefined) return "a plain session";
  try {
    const { name, blob } = JSON.parse(frozen) as {
      name?: unknown;
      blob?: unknown;
    };
    if (typeof name === "string" && typeof blob === "string")
      return `the "${name}" agent as it was defined then (AGENT.md ${blob.slice(0, 7)})`;
  } catch {
    // Unreadable: said as such below.
  }
  return "an agent definition that can no longer be read";
}

/** A pi model handle resolved on the session's account. */
export type PiModel = Parameters<typeof piStore.acquireNew>[1];

/**
 * Where a session runs: in a worktree, whose path is its cwd and whose edge is
 * linked at creation (the durable cwd every reopen follows), or in a bare
 * directory with no edge (a merge agent in the main checkout); the app CWD
 * when neither is given. One or the other, so the two cannot disagree. A
 * worktree given without its path runs where its edge resolves, as a reopen
 * would: in its checkout when that is live, else in the app CWD.
 */
type SessionPlace =
  | {
      worktree: { id: string; path?: string | undefined };
      cwd?: undefined;
    }
  | {
      worktree?: undefined;
      cwd?: string | undefined;
    };

/** What every new session starts with, whichever engine runs it. */
export type SessionStart = SessionPlace & {
  agentType: AgentType;
  /** Creation-only default; forks deliberately do not inherit this. */
  peerTurnCap?: number | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  mode?: SessionMode | undefined;
  credentialProfileId: string;
  /** Only enterprise accounts may run this session; omitted means unrestricted. */
  requiresEnterprise?: boolean | undefined;
  /** Session-start evidence its prompt conditions freeze (Task 287). */
  promptEvidence?: SessionPromptEvidence | undefined;
  /** The title it starts with; a titled session is never auto-named. */
  title?: string | undefined;
  /**
   * The agent definition it is spawned as (`docs/agent-definitions.md`),
   * frozen before its first query; its skills join the session's frozen ones.
   */
  agent?: SessionAgent | undefined;
  /**
   * A scheduled new session (`docs/schedules.md` "New sessions"): its
   * occurrence is admitted, then its complete row and `scheduled_by` link are
   * committed together, before it is registered live. Needs a title, a model
   * and an effort; a failed admission or write registers nothing.
   */
  scheduled?: Pick<ScheduledSessionClaim, "admit" | "link"> | undefined;
};

/** A session to create, with what only its engine takes. */
export type NewSession =
  | (SessionStart & {
      harness: "claude-sdk";
      /**
       * The id it runs under, when the caller names one: checked against
       * everything another engine holds, a transcript on disk included.
       * Absent, a fresh id is minted here and checked against memory and the
       * row only, since no transcript can hold it. An id Claude already holds
       * reopens that session rather than creating one: its stored settings
       * win, while the worktree link and title still apply (a retried first
       * send relies on this).
       */
      id?: string | undefined;
      modelId?: string | undefined;
      /** Instructions appended to its system prompt (the Personal Assistant). */
      additionalSystemPrompt?: string | undefined;
    })
  | (SessionStart & {
      harness: "pi";
      /** pi mints the id; the model is a handle on the session's account. */
      model?: PiModel;
      /** The row's purpose when it is not an ordinary chat (`draft`). */
      purpose?: string | undefined;
    });

/**
 * Create the session and bring it live. The engine's own order holds: Claude
 * takes its id, so its worktree edge and frozen prompt conditions are in place
 * before the store resolves them; pi mints its id and freezes its prompt
 * conditions inside creation, so its row and edge follow it. Either way its
 * current library skills, and the agent definition it is spawned as, are
 * frozen before its first query.
 */
export async function createSession(spec: NewSession): Promise<LiveSession> {
  const unavailable = unavailableHarnessReason(
    spec.harness,
    spec.harness === "pi" ? spec.model?.provider : undefined,
  );
  if (unavailable) throw new Error(unavailable);
  if (!isHarness(spec.harness)) throw new Error("Unknown session harness.");
  assertEnterpriseProfile(spec);
  if (spec.peerTurnCap !== undefined && !isSessionPeerTurnCap(spec.peerTurnCap))
    throw new Error("Peer turn cap must be an integer from 1 to 16.");
  if (spec.harness === "claude-sdk") {
    const id = spec.id ?? randomUUID();
    assertSessionDrive(id);
    // Resolved first: from the ownership check below to the session's
    // registration nothing yields, so no other engine can take the id in
    // between, and a refusal comes before anything is written for it.
    const skills = await sessionSkillPreset(
      id,
      spec.agentType,
      undefined,
      spec.agent?.skills,
    );
    // The worktree this creation links (or, for a reused id, its current
    // edge) is checked last; the ownership window runs in the continuation
    // that compared it, so the store reads exactly that check.
    const { session, skillsFrozen, created } = await withCheckedCheckout(
      id,
      spec.worktree?.id,
      (checkout) => {
        assertEnterpriseProfile(spec);
        const holder = harnessRegistry.otherHolder(id, "claude-sdk", {
          onDisk: spec.id !== undefined,
        });
        if (holder) throw new SessionIdTakenError(id, holder);
        // An agent only ever starts a NEW session: an existing one would keep
        // its own runtime and account whatever this creation names (a first
        // send is re-issued only while nothing was created). The one reuse is
        // finishing a creation that failed after writing its agent row — and
        // only with exactly that definition; a plain creation may not take
        // over such an id either.
        const frozen = sessionStore.getAgent(id);
        const wanted = spec.agent ? JSON.stringify(spec.agent) : undefined;
        const exists = spec.agent !== undefined && claudeSdkStore.exists(id);
        if (exists || (frozen !== undefined && frozen !== wanted))
          throw new SessionAgentConflictError(
            id,
            frozen,
            spec.agent?.name,
            exists,
          );
        linkWorktree(id, spec.worktree?.id);
        if (spec.agent) freezeSessionAgent(id, spec.agent);
        if (spec.promptEvidence)
          sessionPromptConditions(id, spec.agentType, spec.promptEvidence);
        // With the names resolved, the freeze lands right here, before the
        // session exists; an existing freeze or a non-coding persona awaits
        // nothing either.
        const skillsFrozen = sessionSkills(id, spec.agentType, skills);
        const alreadyExists = claudeSdkStore.exists(id);
        const cwd = spec.worktree
          ? (spec.worktree.path ?? checkoutCwd(checkout))
          : spec.cwd;
        const session = claudeSdkStore.acquire(
          id,
          {
            agentType: spec.agentType,
            credentialProfileId: spec.credentialProfileId,
            ...(spec.requiresEnterprise ? { requiresEnterprise: true } : {}),
            ...(spec.modelId !== undefined ? { modelId: spec.modelId } : {}),
            ...(spec.thinkingLevel !== undefined
              ? { thinkingLevel: spec.thinkingLevel }
              : {}),
            ...(cwd !== undefined ? { cwd } : {}),
            ...(spec.additionalSystemPrompt !== undefined
              ? { additionalSystemPrompt: spec.additionalSystemPrompt }
              : {}),
            ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
            ...(spec.scheduled
              ? {
                  scheduled: scheduledClaim(spec, "claude", spec.modelId),
                  ...(spec.title !== undefined ? { title: spec.title } : {}),
                }
              : {}),
          },
          checkout,
        );
        sessionStore.upsert({
          id,
          harness: "claude-sdk",
          ...(spec.peerTurnCap !== undefined && !alreadyExists
            ? { peerTurnCap: spec.peerTurnCap }
            : {}),
          agentType: spec.agentType,
          credentialProfileId: spec.credentialProfileId,
          ...(spec.requiresEnterprise ? { requiresEnterprise: true } : {}),
          ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
        });
        // Before the first prompt: `setTitle` also marks auto-naming done.
        if (spec.title !== undefined) session.setTitle(spec.title);
        return { session, skillsFrozen, created: !alreadyExists };
      },
    );
    await skillsFrozen;
    if (created) await applyModelDefaultWindow(session);
    return session;
  }

  // pi links only after it created the session, so a worktree being removed
  // or already removed refuses here first, before anything exists. The link
  // is the real gate (`admitWorktreeHolder`) and refuses again.
  if (spec.worktree) admitWorktreeHolder(spec.worktree.id, "execution");
  // pi's `acquireNew` never reads the edge, so a pathless worktree's cwd is
  // its own check, with nothing to compare.
  const cwd = spec.worktree
    ? (spec.worktree.path ??
      checkoutCwd(await checkWorktreeCheckout(spec.worktree.id)))
    : spec.cwd;
  const live = await piStore.acquireNew(
    spec.agentType,
    spec.model,
    spec.thinkingLevel,
    {
      ...(cwd !== undefined ? { cwd } : {}),
      credentialProfileId: spec.credentialProfileId,
      ...(spec.requiresEnterprise ? { requiresEnterprise: true } : {}),
      // pi builds the system prompt inside creation, so the session-start
      // evidence arrives with it.
      ...(spec.promptEvidence !== undefined
        ? { promptEvidence: spec.promptEvidence }
        : {}),
      // Like the evidence: pi mints the id inside creation, which freezes it.
      ...(spec.agent !== undefined ? { agent: spec.agent } : {}),
      ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
      ...(spec.scheduled
        ? {
            scheduled: scheduledClaim(
              spec,
              spec.model?.provider,
              spec.model?.id,
            ),
          }
        : {}),
    },
  );
  sessionStore.upsert({
    id: live.sessionId,
    harness: "pi",
    ...(spec.peerTurnCap !== undefined
      ? { peerTurnCap: spec.peerTurnCap }
      : {}),
    agentType: spec.agentType,
    credentialProfileId: spec.credentialProfileId,
    ...(spec.requiresEnterprise ? { requiresEnterprise: true } : {}),
    mode: live.sessionMode,
    ...(spec.purpose !== undefined ? { purpose: spec.purpose } : {}),
  });
  // pi freezes them inside creation already; this keeps the guarantee here.
  await sessionSkills(live.sessionId, spec.agentType);
  linkWorktree(live.sessionId, spec.worktree?.id);
  // A stored title keeps the first prompt from auto-naming it.
  if (spec.title !== undefined) await live.rename(spec.title);
  await applyModelDefaultWindow(live);
  return live;
}

/**
 * A new session starts with its model's compaction window from settings
 * (`docs/compaction-window.md` "Model defaults"), copied now so a later
 * settings change leaves it alone. A caller with its own value (a picked one,
 * an agent definition's, a spawn row's) sets it afterwards and so wins; a
 * fork never comes through here. Best-effort: a failure is logged and never
 * fails the creation.
 */
async function applyModelDefaultWindow(live: LiveSession): Promise<void> {
  const defaults = getSettings().models.compactionWindows;
  if (Object.keys(defaults).length === 0) return;
  const model = live.modelSelection().model;
  if (!model) return;
  const tokens = defaults[modelKey(model)];
  if (tokens === undefined) return;
  const { setSessionCompactionWindow } =
    await import("../sessionCompactionWindow.ts");
  let failure: string | undefined;
  try {
    const result = await setSessionCompactionWindow(live.sessionId, tokens, {
      spawn: "model",
    });
    if (!result.ok) failure = result.message;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure !== undefined)
    console.warn(
      `[compaction-window] ${live.sessionId}: its model default failed: ${failure}`,
    );
}

/** The claim a scheduled creation commits, with the row it already knows. */
function scheduledClaim(
  spec: NewSession,
  provider: string | undefined,
  model: string | undefined,
): ScheduledSessionClaim {
  const { scheduled, title, thinkingLevel } = spec;
  if (
    !scheduled ||
    title === undefined ||
    !provider ||
    !model ||
    !thinkingLevel
  )
    throw new Error(
      "A scheduled session needs its title, model and effort before it is created.",
    );
  return {
    ...scheduled,
    row: {
      title,
      provider,
      model,
      thinkingLevel,
      credentialProfileId: spec.credentialProfileId,
      ...(spec.requiresEnterprise ? { requiresEnterprise: true } : {}),
      ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
      ...(spec.peerTurnCap !== undefined
        ? { peerTurnCap: spec.peerTurnCap }
        : {}),
    },
  };
}

function assertEnterpriseProfile(spec: NewSession): void {
  if (
    spec.requiresEnterprise &&
    !credentialProfileById(spec.credentialProfileId)?.enterprise
  ) {
    throw new Error(
      "This session requires an enterprise account. Select an account marked as enterprise.",
    );
  }
}

function linkWorktree(sessionId: string, worktreeId: string | undefined): void {
  if (!worktreeId) return;
  linkSessionToWorktree(sessionId, worktreeId);
  broadcastWorktreeEdgeChange();
}
