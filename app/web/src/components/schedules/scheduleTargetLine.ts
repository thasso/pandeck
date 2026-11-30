import type { ScheduleNewSessionTarget } from "@assistant/shared/schedules";
import { AGENT_TYPE_DISPLAY } from "../agentTypeDisplay.ts";

/**
 * A new-session target as one line (D8): `New session · {agent | persona
 * display name} · {Project}{ · Task-N}`. A Project no list holds shows its id.
 */
export function newSessionTargetLine(
  target: Pick<
    ScheduleNewSessionTarget,
    "agentType" | "agent" | "projectId" | "taskId"
  >,
  projectName: string | undefined,
): string {
  const agent = target.agent ?? AGENT_TYPE_DISPLAY[target.agentType].label;
  return [
    "New session",
    agent,
    projectName ?? target.projectId,
    ...(target.taskId !== undefined ? [`Task-${target.taskId}`] : []),
  ].join(" · ");
}
