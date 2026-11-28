/**
 * Who must approve an agent's Schedule operation (`docs/schedules.md`, "Who
 * may change what"): the first matching row of the authority table.
 *
 * 1. `card` always: a new-session create, an update to a new-session target,
 *    or any prompt or target change (the runtime is part of the target) of a
 *    new-session Schedule, a switch back to an existing session included.
 *    This row wins over control, near targets and the `schedule` grant.
 * 2. `cardless`: an existing-session create for a near target, or a change,
 *    enable, disable or delete of a Schedule the caller controls whose stored
 *    target and resulting target are both near.
 * 3. `grant`: everything else (card, or the `schedule` grant).
 *
 * Classification only: it reads the Schedule and the spawn ownership as
 * they are at each call and writes nothing. Whether a target may be named at
 * all (deleted, hidden, the Personal Assistant), whether the Schedule exists
 * and the cardless limit are the write's checks, not this one's.
 */
import type {
  ScheduleActor,
  ScheduleSummary,
  ScheduleTarget,
  ScheduleTiming,
} from "@assistant/shared/schedules";
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";

type ScheduleAuthority = "cardless" | "grant" | "card";

/**
 * One agent operation, normalized. A field that is present is a change, even
 * when it repeats the stored value: the card-always row protects a new-session
 * Schedule's prompt and target whatever is sent. A runtime edit is expressed
 * as the resulting `target`.
 */
export type ScheduleAuthorityOperation =
  | { operation: "create"; target: ScheduleTarget }
  | {
      operation: "update";
      id: string;
      name?: string;
      prompt?: string;
      timing?: ScheduleTiming;
      target?: ScheduleTarget;
    }
  | { operation: "enable" | "disable" | "delete"; id: string };

/** What classification reads, live, at every call. */
interface ScheduleAuthorityReads {
  schedule(
    id: string,
  ): Pick<ScheduleSummary, "target" | "controlledBy"> | undefined;
  isNear(caller: string, sessionId: string): boolean;
}

/**
 * A near target: the caller's own session, or a DIRECT child with a
 * `spawned` edge from the caller that its coordinator still owns. A child
 * the user took over is not near, though the edge remains; existence and
 * visibility are the write's checks.
 */
export function isNearTarget(caller: string, sessionId: string): boolean {
  if (sessionId === caller) return true;
  const spawn = sessionStore
    .spawnedParentsByChildIds([sessionId])
    .get(sessionId);
  return spawn?.parentSessionId === caller && spawn.ownership === "coordinator";
}

/** The stores as they are now. */
export const liveScheduleAuthority: ScheduleAuthorityReads = {
  schedule: (id) => scheduleStore.get(id),
  isNear: isNearTarget,
};

function controls(actor: ScheduleActor, caller: string): boolean {
  return actor.kind === "session" && actor.sessionId === caller;
}

/** The first matching row of the authority table for `caller`'s operation. */
export function classifyScheduleOperation(
  op: ScheduleAuthorityOperation,
  live: ScheduleAuthorityReads,
  caller: string,
): ScheduleAuthority {
  const near = (target: ScheduleTarget) =>
    target.kind === "session" && live.isNear(caller, target.sessionId);
  if (op.operation === "create") {
    if (op.target.kind === "newSession") return "card";
    return near(op.target) ? "cardless" : "grant";
  }
  if (op.operation === "update" && op.target?.kind === "newSession")
    return "card";
  const stored = live.schedule(op.id);
  if (
    op.operation === "update" &&
    stored?.target.kind === "newSession" &&
    (op.prompt !== undefined || op.target !== undefined)
  )
    return "card";
  if (
    stored &&
    controls(stored.controlledBy, caller) &&
    near(stored.target) &&
    (op.operation !== "update" || op.target === undefined || near(op.target))
  )
    return "cardless";
  return "grant";
}
