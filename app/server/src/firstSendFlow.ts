/**
 * A session's first send as ONE flow (`docs/agent-harnesses.md` step 10): it
 * admits the send, resolves the worktree, creates the session, applies its
 * staged context and prompts it. `Connection.handleFirstSend` runs it for a
 * browser's send; the one-click review job (`pullRequestReviewJobRunner.ts`)
 * runs it for a send nobody is watching. Both therefore pass the same persona
 * gate, account admission, model checks, developer-worktree guard and
 * runtime-prompt door — a background start may not skip one the user's own
 * send would have met.
 *
 * What differs is only where the answers go, which the caller's
 * {@link FirstSendHost} decides: a connection reports to its client and views
 * the session; a job records each fact on its durable row.
 */
import {
  isOrdinarilyCreatableAgentType,
  unavailableHarnessReason,
  type AgentType,
  type PromptAttachment,
  type TaskSessionRef,
  type WorktreeProvisionDisplay,
} from "@assistant/shared";
import { isAgentAvailable } from "./agents.ts";
import { sessionDriveRefusal } from "./harnesses/sessionDrive.ts";
import { errorText } from "./errors.ts";
import {
  firstSendEngine,
  type FirstSendRefusal,
  type FirstSendRequest,
  type PersonaGate,
} from "./harnesses/firstSend.ts";
import type { LiveSession } from "./harness.ts";
import {
  applySessionContext,
  resolveSessionContext,
  sessionContextEvidence,
  type ResolvedSessionContext,
} from "./sessionContext.ts";
import type { PromptDeliveryReceipt } from "./session/runtime/promptDelivery.ts";
import { promptRuntimeSession } from "./session/runtimePrompt.ts";
import { resolveUsableWorktree } from "./worktrees/sessionCwd.ts";

/** The worktree a first send runs in. */
export interface FirstSendWorktree {
  id: string;
  path: string;
  projectId: string;
}

/** Where a first send's facts go. Every method is synchronous unless named. */
export interface FirstSendHost {
  /**
   * The send commits its caller to this session, claimed BEFORE the first
   * await. `clientId` is the send's id when the engine takes it as the
   * session's.
   */
  claimView(clientId: string | undefined): void;
  /** The send ends here, refused or failed, with no session or no turn. */
  refuse(refusal: FirstSendRefusal): void;
  /**
   * The staged worktree: `null` when none was named, or `undefined` once the
   * host reported why it cannot be used ({@link resolveFirstSendWorktree}).
   */
  stagedWorktree(
    worktreeId: string | undefined,
  ): Promise<FirstSendWorktree | null | undefined>;
  /**
   * Whether the session may start where it would run, false once the host
   * reported why not ({@link developerWorktreeRefusal} is the rule).
   */
  admitWorktree(
    agentType: AgentType,
    worktree: FirstSendWorktree | null,
  ): boolean;
  /** "+ New worktree": provision one, or `null` when none was asked for. */
  provisionWorktree(
    msg: FirstSendRequest,
  ): Promise<
    | { worktree: FirstSendWorktree; provision: WorktreeProvisionDisplay }
    | null
    | undefined
  >;
  /**
   * The engine is about to create the session. Until {@link sessionExists}
   * follows, a send that ends may or may not have left one behind.
   */
  creating(): void;
  /**
   * The engine created the session: said the moment creation returns, before
   * its window or anything else can refuse or throw, so a caller recording its
   * id durably always knows the session it may resume.
   */
  sessionExists(live: LiveSession): void;
  /**
   * Creation finished (its window applied): the session is the send's. Said
   * after {@link sessionExists}, before the staged context is applied.
   */
  created(
    live: LiveSession,
    provision: WorktreeProvisionDisplay | undefined,
  ): void;
  /** The staged context was applied; `taskLinked` when a Task was attached. */
  contextApplied(
    live: LiveSession,
    context: ResolvedSessionContext,
    taskLinked: boolean,
  ): void;
  /** The first prompt was handed to the runtime; observe its receipt here. */
  prompted(live: LiveSession, receipt: PromptDeliveryReceipt): void;
  /** The first prompt was refused or failed. */
  promptFailed(live: LiveSession, error: unknown): void;
}

/** Why a persona may not be created, or undefined when it may. */
function personaRefusal(
  agentType: AgentType,
  gate: PersonaGate,
): FirstSendRefusal | undefined {
  if (gate === "available")
    return isAgentAvailable(agentType)
      ? undefined
      : { message: `The "${agentType}" agent is not available.` };
  return isOrdinarilyCreatableAgentType(agentType)
    ? undefined
    : { message: `The "${String(agentType)}" agent cannot be created.` };
}

/**
 * Resolve a staged worktree id: `null` when none was named, the usable
 * checkout, or a refusal when it is unknown or gone. Its own Worker check
 * proves the checkout is there; a failure is not absence.
 */
export async function resolveFirstSendWorktree(
  worktreeId: string | undefined,
): Promise<FirstSendWorktree | null | { refusal: FirstSendRefusal }> {
  const id = worktreeId?.trim();
  if (!id) return null;
  let usable: Awaited<ReturnType<typeof resolveUsableWorktree>>;
  try {
    usable = await resolveUsableWorktree(id);
  } catch (err) {
    return { refusal: { message: errorText(err) } };
  }
  if (!usable)
    return { refusal: { message: "That worktree is no longer available." } };
  return {
    id: usable.row.id,
    path: usable.path,
    projectId: usable.row.projectId,
  };
}

/**
 * Developer sessions run in a worktree: the app CWD is the server's home
 * directory in production. Workshop stays exempt.
 */
export function developerWorktreeRefusal(
  agentType: AgentType,
  worktree: { id: string } | null,
): FirstSendRefusal | undefined {
  if (agentType !== "developer" || worktree) return undefined;
  return {
    message:
      "Developer sessions run in a worktree — pick a worktree and try again.",
  };
}

/**
 * The staged Task/Project/knowledge context a first send starts with, resolved
 * by the one rule (`sessionContext.ts`). A first send adopts its worktree's
 * Project when it names none. Resolved BEFORE creation, because the session's
 * frozen evidence comes from the same resolution as the attachments.
 */
export function firstSendContext(
  msg: Pick<FirstSendRequest, "attachTaskId" | "projectId" | "fileContext">,
  worktree: { projectId?: string } | null,
): ResolvedSessionContext {
  return resolveSessionContext({
    ...(msg.attachTaskId ? { taskId: msg.attachTaskId } : {}),
    ...(msg.projectId ? { projectId: msg.projectId } : {}),
    ...(msg.fileContext ? { fileContext: msg.fileContext } : {}),
    ...(worktree?.projectId ? { worktreeProjectId: worktree.projectId } : {}),
  });
}

/**
 * Apply a first send's context to a session that already exists: its links,
 * and the attachments its first prompt carries. What `runFirstSend` does after
 * creation, for a caller that resumes a session created by an earlier first
 * send whose later step failed (the review job's Retry). Idempotent: links are
 * upserts and the Project binding is replaced, so a send that already applied
 * part of it gains no duplicate; the attachments go out with the one prompt.
 */
export async function resumeFirstSendContext(
  context: ResolvedSessionContext,
  ref: TaskSessionRef,
): Promise<PromptAttachment[]> {
  return (await applySessionContext(context, ref)).attachments;
}

/**
 * Run a first send. The caller has already validated the message shape (the
 * id is safe). Returns the session it created, or undefined when the send
 * ended before one existed (the host was told why) or the engine is off.
 */
export async function runFirstSend(
  msg: FirstSendRequest,
  host: FirstSendHost,
): Promise<LiveSession | undefined> {
  // The engine the send asks for: a wire ref, not a stored session's.
  const harness = msg.harness;
  const unavailable =
    unavailableHarnessReason(harness, msg.modelProvider) ??
    sessionDriveRefusal(msg.id);
  if (unavailable) {
    host.refuse({ message: unavailable, onSession: true });
    return undefined;
  }
  const engine = firstSendEngine(harness);
  if (engine.disabled()) {
    host.refuse({ message: `The ${harness} engine is switched off.` });
    return undefined;
  }
  const heldId = engine.admitId(msg);
  if (heldId) {
    host.refuse(heldId);
    return undefined;
  }
  const persona = personaRefusal(msg.agentType, engine.personaGate);
  if (persona) {
    host.refuse(persona);
    return undefined;
  }
  const pendingAccount = engine.account(msg);
  host.claimView(engine.takesClientId ? msg.id : undefined);
  const admitted = await pendingAccount;
  if ("refusal" in admitted) {
    host.refuse(admitted.refusal);
    return undefined;
  }
  const prepared = await engine.prepare(msg, admitted.profileId);
  if ("refusal" in prepared) {
    host.refuse(prepared.refusal);
    return undefined;
  }
  const staged = await host.stagedWorktree(msg.worktreeId);
  if (staged === undefined) return undefined;
  const refusal = sessionDriveRefusal(msg.id);
  if (refusal) {
    host.refuse({ message: refusal, onSession: true });
    return undefined;
  }
  // "+ New worktree": provision BEFORE creating the session, so the session is
  // born with the right cwd. A failure ends the send here — no session, no turn.
  const provisioned = staged ? null : await host.provisionWorktree(msg);
  if (provisioned === undefined) return undefined;
  const worktree = staged ?? provisioned?.worktree ?? null;
  if (!host.admitWorktree(msg.agentType, worktree)) return undefined;
  // Resolved BEFORE creation and applied after: the frozen evidence and the
  // attachments it promises then come from one resolution (`sessionContext.ts`).
  const context = firstSendContext(msg, worktree);
  const created = await prepared.create({
    worktree,
    evidence: sessionContextEvidence(context, {
      hasAttachments: Boolean(msg.attachments?.length),
    }),
    creating: () => host.creating(),
    exists: (session) => host.sessionExists(session),
  });
  if ("refusal" in created) {
    host.refuse(created.refusal);
    return undefined;
  }
  const { live, ref } = created;
  const lateRefusal = sessionDriveRefusal(live.sessionId);
  if (lateRefusal) {
    host.refuse({ message: lateRefusal, onSession: true });
    return undefined;
  }
  host.created(live, provisioned?.provision);
  // The staged Task/Project/knowledge context: its links, and what the agent
  // sees of it.
  const attachments = msg.attachments ? [...msg.attachments] : [];
  const started = await applySessionContext(context, ref);
  attachments.push(...started.attachments);
  host.contextApplied(live, context, Boolean(started.taskId));
  // Driven through the runtime so the user entry is appended to the log. The
  // human's own text is what the log keeps: user files AND started context
  // both ride to the model as attachments, never spliced into the prompt.
  const receipt = promptRuntimeSession(live, msg.text, {
    ...(msg.clientRequestId !== undefined
      ? { clientRequestId: msg.clientRequestId }
      : {}),
    attachments,
  });
  host.prompted(live, receipt);
  await receipt.catch((err: unknown) => host.promptFailed(live, err));
  return live;
}
