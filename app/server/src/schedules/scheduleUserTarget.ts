/**
 * The user's own Schedule targets (`docs/schedules.md`, U4), shared by the
 * user command, the `scheduleChange` executor and `schedule_manage`.
 */
import { hub } from "../hub.ts";
import { isPermanentAssistantSession } from "../permanentAssistant.ts";
import { sessionListHiddenProbe } from "../permanentAssistantVisibility.ts";

/**
 * Refuse a target the user may not schedule into (U4): any session the user
 * can see, archived included, except the Personal Assistant singleton.
 *
 * "Can see" is the PUBLIC session list, the picker's source: `hub.listSessions`
 * is the internal list and still returns the rows `sessionListHiddenProbe`
 * hides (a rotated Personal Assistant predecessor, a minted but unbound one),
 * which the singleton check alone does not catch.
 *
 * Shared with the `scheduleChange` executor: an approved card writes a
 * user-controlled Schedule, so its targets are the user's.
 */
export function assertUserTarget(sessionId: string): void {
  if (isPermanentAssistantSession(sessionId))
    throw new Error("The Personal Assistant can't be a Schedule target");
  const [row] = hub.listSessions({
    includeArchived: true,
    onlyIds: new Set([sessionId]),
  });
  if (!row || sessionListHiddenProbe()(row))
    throw new Error(`Session not found: ${sessionId}`);
}
