/**
 * A session settling ITSELF, optionally removing its own worktree first, when
 * the user tells it they are done (`session_settle`, docs/session-list.md
 * "Settling from the agent").
 *
 * Neither can happen while the caller's turn is running. Removal refuses a live
 * session mid-turn, and settling is soft: the turn's own outcome would pull a
 * session settled mid-turn straight back into the inbox. So the request is
 * checked when it is made, while the agent can still tell the user why it
 * cannot be done, and carried out once that same turn completes. It goes
 * through the user's own seams: removal through the verified `retireWorktree`
 * ("Remove worktree…"), and settlement through `settleSessionWithPeers`, the
 * Settle command, so its folded peers leave with it and the same blockers
 * refuse.
 *
 * A request lives in memory and belongs to the turn that made it. A turn that
 * is stopped or fails drops it, because the user then has something to look at
 * first, and a restart drops it with the turn it interrupted. A refusal that
 * only shows up at turn end (a file written after the check, a queued prompt,
 * a peer still running) keeps the session in the inbox and states why on its
 * card, without waking the agent.
 */
import type { WorktreeRetireResponse } from "@assistant/shared";
import type { AgentStopReason } from "@assistant/shared/session";
import { sessionStore } from "./db/sessionStore.ts";
import { worktreeIdForSession } from "./db/worktreeStore.ts";
import { errorText } from "./errors.ts";
import { subscribeSessionRunCompleted } from "./session/runtime/liveSession.ts";
import {
  settleSessionWithPeers,
  worktreeSettleBlockedReasonExcept,
} from "./sessionActivity.ts";
import { sessionIsDirectlyOwned } from "./sessionOutcomePolicy.ts";
import { preflightRetireWorktree, retireWorktree } from "./worktreeRemoval.ts";
import { isMainWorktreeId } from "./worktrees/worktreeResolve.ts";

/** What a session asked to happen when its turn ends. */
interface SelfSettleRequest {
  /** Its own worktree, removed before it settles. */
  removeWorktree?: { worktreeId: string; force: boolean };
}

export interface SelfSettleAnswer {
  /** The worktree that will be removed, absent for a plain settle. */
  worktreeId?: string;
}

/** The side-effecting seams, injectable for tests. */
export interface SelfSettleOperations {
  worktreeIdForSession(sessionId: string): string | undefined;
  isDirectlyOwned(sessionId: string): boolean;
  /** The refusal a removal would give now, leaving the caller itself out. */
  preflightRemoval(
    worktreeId: string,
    sessionId: string,
    force: boolean,
  ): Promise<string | undefined>;
  retire(worktreeId: string, force: boolean): Promise<WorktreeRetireResponse>;
  /** Settle through the Settle command; answers why it refused, if it did. */
  settle(sessionId: string): Promise<string | undefined>;
  /** Keep the session in the inbox and state why on its card. */
  notice(sessionId: string, message: string): Promise<void>;
  /** Run after the completed turn's own bookkeeping has finished. */
  defer(run: () => void): void;
}

const defaultOperations: SelfSettleOperations = {
  worktreeIdForSession,
  isDirectlyOwned: sessionIsDirectlyOwned,
  preflightRemoval: (worktreeId, sessionId, force) =>
    preflightRetireWorktree(
      worktreeId,
      { deleteBranch: true, force },
      async (id) => {
        const blocked = await worktreeSettleBlockedReasonExcept(id, sessionId);
        return blocked
          ? `Removing this worktree settles the sessions working in it, but ${blocked}`
          : undefined;
      },
    ),
  retire: (worktreeId, force) =>
    retireWorktree(worktreeId, { deleteBranch: true, force }),
  async settle(sessionId) {
    // The current revision: the user asked for this before the turn ended,
    // and the outcome that turn raised is the one they are done with.
    const revision = sessionStore.get(sessionId)?.outcomeAttention?.revision;
    const answer = await settleSessionWithPeers(sessionId, revision ?? 0);
    if ("blocked" in answer) return answer.blocked;
    return answer.written ? undefined : "its settlement could not be saved.";
  },
  async notice(sessionId, message) {
    // Removal may already have settled it; a notice nobody sees is no notice.
    sessionStore.setSettled(sessionId, false);
    sessionStore.recordRunFailure(sessionId, message);
    // Imported here, not at module scope: `hub.ts` reaches back into
    // `sessionActivity.ts` through `sessions.ts`.
    const { hub } = await import("./hub.ts");
    hub.getLiveById(sessionId)?.broadcastState();
    hub.publishSessionRowsNow();
  },
  defer: (run) => {
    setImmediate(run);
  },
};

let operations = defaultOperations;
const pending = new Map<string, SelfSettleRequest>();

/** Test-only seam. */
export function setSelfSettleOperationsForTests(
  override: Partial<SelfSettleOperations> | undefined,
): void {
  operations = override
    ? { ...defaultOperations, ...override }
    : defaultOperations;
  pending.clear();
}

/**
 * Check a session's request to settle itself — and remove its own worktree
 * first — and hold it for the end of the current turn. Throws the refusal when
 * it cannot be done; a second request in the same turn replaces the first.
 */
export async function requestSelfSettle(
  sessionId: string,
  { removeWorktree = false, force = false } = {},
): Promise<SelfSettleAnswer> {
  if (force && !removeWorktree)
    throw new Error("force applies only with removeWorktree.");
  if (!operations.isDirectlyOwned(sessionId))
    throw new Error(
      "This session's coordinator owns its settlement; report back to it instead.",
    );
  if (!removeWorktree) {
    pending.set(sessionId, {});
    return {};
  }
  const worktreeId = operations.worktreeIdForSession(sessionId);
  if (!worktreeId)
    throw new Error("This session does not run in a managed worktree.");
  if (isMainWorktreeId(worktreeId))
    throw new Error(
      "This session runs in the project's main checkout, which is never removed.",
    );
  const refusal = await operations.preflightRemoval(
    worktreeId,
    sessionId,
    force,
  );
  if (refusal) throw new Error(refusal);
  pending.set(sessionId, { removeWorktree: { worktreeId, force } });
  return { worktreeId };
}

/** Carry out a held request once the turn that made it completed. */
async function carryOut(
  sessionId: string,
  request: SelfSettleRequest,
): Promise<void> {
  try {
    if (request.removeWorktree) {
      const { worktreeId, force } = request.removeWorktree;
      const result = await operations.retire(worktreeId, force);
      if (result.status === "refused") {
        await operations.notice(
          sessionId,
          `Worktree ${result.branch} was not removed and this session was not settled: ${result.refusal}`,
        );
        return;
      }
    }
    const blocked = await operations.settle(sessionId);
    if (blocked)
      await operations.notice(
        sessionId,
        request.removeWorktree
          ? `The worktree was removed, but this session was not settled: ${blocked}`
          : `This session was not settled: ${blocked}`,
      );
  } catch (error) {
    await operations
      .notice(
        sessionId,
        `${request.removeWorktree ? "Removing the worktree and settling" : "Settling"} failed: ${errorText(error)}`,
      )
      .catch(() => undefined);
  }
}

function onRunCompleted(sessionId: string, stopReason: AgentStopReason): void {
  const request = pending.get(sessionId);
  if (!request) return;
  pending.delete(sessionId);
  if (stopReason === "aborted" || stopReason === "error") return;
  operations.defer(() => void carryOut(sessionId, request));
}

let installed = false;

/** Subscribe to run completions. Called once at boot; returns an unsubscribe for tests. */
export function installSessionSelfSettle(): () => void {
  if (installed) return () => {};
  installed = true;
  const unsubscribe = subscribeSessionRunCompleted(onRunCompleted);
  return () => {
    installed = false;
    pending.clear();
    unsubscribe();
  };
}
