/**
 * Who may come to hold a spawned worktree, decided in ONE place.
 *
 * Invariant (`docs/worktree-ownership.md`, I2): no live holder can appear on a
 * worktree that is being removed, and no session or run can be bound to one
 * that is already removed. A removal samples "is it idle?" and then deletes;
 * any write that makes a session or run hold the worktree after that sample
 * would have its checkout deleted under it, or be settled with it.
 *
 * Every such write calls one of the two choke points below in the same
 * synchronous step, inside the same transaction, as the write itself:
 *
 * - {@link admitWorktreeHolder}: a session linked to run in it, a run attached
 *   to it, a creator recorded for it.
 * - {@link admitLiveSessionTree}: a session that becomes live again (unsettled,
 *   unarchived, restored for a scheduled delivery) while it holds the
 *   worktree or coordinates a session that does, and a spawn edge that makes
 *   its parent the coordinator of a session tree holding one.
 *
 * `worktreeAdmission.test.ts` fails when a new write to those relations or
 * flags does not go through them.
 *
 * This module imports no other store: `sessionStore` and `worktreeStore` both
 * depend on it.
 */
import { getDb } from "./index.ts";

/** Synthetic main-checkout ids (`worktrees/worktreeResolve.ts`): no DB row. */
const MAIN_PREFIX = "main:";

/** worktreeId → removals in progress on it (the hold and `removeWorktree` nest). */
const removalsInProgress = new Map<string, number>();

/**
 * A write refused because its worktree is being removed right now. Nothing
 * was written.
 */
export class WorktreeBeingRemovedError extends Error {
  override readonly name = "WorktreeBeingRemovedError";
  constructor() {
    super(
      "This worktree is being removed right now. Nothing was saved — try again once the removal has finished or been refused.",
    );
  }
}

/** A session or run refused because its worktree was already removed. */
export class WorktreeRetiredError extends Error {
  override readonly name = "WorktreeRetiredError";
  constructor(readonly worktreeId: string) {
    super(
      "That worktree has been removed, so nothing can run in it any more. Nothing was saved.",
    );
  }
}

/**
 * Close the worktree to every write its removal would delete or orphan: new
 * holders and revived ones ({@link admitWorktreeHolder},
 * {@link admitLiveSessionTree}), and review comments and sets on it or on the
 * main checkout naming it as their branch subject (both are purged with it).
 * The removal's own checks read these AFTER the gate closes, so what they see
 * is what the removal deletes.
 *
 * SYNCHRONOUS on purpose, like `sessionRunLease.ts`: every guarded writer
 * checks the gate in the same synchronous step as its write, so no write can
 * land between a removal's last look and its purge. Re-entrant; the returned
 * release is idempotent and MUST run in a `finally`.
 */
export function enterWorktreeRemoval(worktreeId: string): () => void {
  removalsInProgress.set(
    worktreeId,
    (removalsInProgress.get(worktreeId) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (removalsInProgress.get(worktreeId) ?? 1) - 1;
    if (next > 0) removalsInProgress.set(worktreeId, next);
    else removalsInProgress.delete(worktreeId);
  };
}

/** Throws {@link WorktreeBeingRemovedError} while a removal holds the gate. */
export function assertWorktreeNotBeingRemoved(
  worktreeId: string | null | undefined,
): void {
  if (worktreeId && removalsInProgress.has(worktreeId))
    throw new WorktreeBeingRemovedError();
}

/**
 * The choke point for a write that makes a session or run HOLD `worktreeId`.
 * Call it inside the write's transaction, right before the write.
 *
 * - `execution` (a session linked to run in it, a run attached to it): no
 *   removal may be under way, and a recorded row must still be active.
 * - `provenance` (the creator edge): no removal may be under way. A removed
 *   row may still learn who created it — the startup backfill records history
 *   for removed rows too, and a removed row has no checkout left to lose.
 *
 * The main checkout is never removed and always admits.
 */
export function admitWorktreeHolder(
  worktreeId: string,
  kind: "execution" | "provenance",
): void {
  if (worktreeId.startsWith(MAIN_PREFIX)) return;
  assertWorktreeNotBeingRemoved(worktreeId);
  if (kind === "provenance") return;
  const row = getDb()
    .prepare("SELECT status FROM worktrees WHERE id = ?")
    .get(worktreeId) as { status: string } | undefined;
  // Rows are never deleted, so an id with no row has nothing to retire: it
  // is not a worktree this app removes (and one inserted later starts active).
  if (row && row.status !== "active")
    throw new WorktreeRetiredError(worktreeId);
}

/**
 * The choke point for a session tree gaining a live member: `sessionId`
 * unsettled, unarchived or restored for a scheduled delivery, or a spawn edge
 * placing a parent above `sessionId`. Refused while any worktree held (run in
 * or created) by `sessionId` or by a session it spawned, at any depth, is being
 * removed: a live coordinator blocks a removal as much as a live holder
 * (`worktrees/worktreeCleanup.ts` `liveGates`). Coordinators are spawn
 * ancestors, so checking the tree BELOW the session that changes covers every
 * worktree it newly holds or coordinates.
 *
 * A session whose worktree was already removed may still be restored: its
 * checkout is gone, so nothing can be lost, and refusing would make old
 * sessions impossible to reopen. Call it inside the write's transaction.
 */
export function admitLiveSessionTree(sessionId: string): void {
  if (removalsInProgress.size === 0) return;
  for (const worktreeId of worktreesHeldBelow(sessionId))
    assertWorktreeNotBeingRemoved(worktreeId);
}

/** Worktrees `sessionId` or any session it spawned runs in or created. */
function worktreesHeldBelow(sessionId: string): string[] {
  const rows = getDb()
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT ?
         UNION
         SELECT child_session_id FROM session_links
          JOIN tree ON parent_session_id = tree.id
          WHERE relation_type = 'spawned'
       )
       SELECT DISTINCT to_id AS worktreeId FROM links
        WHERE from_type = 'session'
          AND from_id IN (SELECT id FROM tree)
          AND relation IN ('in_worktree', 'created_worktree')
          AND to_type = 'worktree'`,
    )
    .all(sessionId) as Array<{ worktreeId: string }>;
  return rows.map((row) => row.worktreeId);
}
