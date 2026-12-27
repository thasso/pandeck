import { hasWatchTools, isPersonalAssistantAgentType } from "@assistant/shared";
import { permanentAssistantStore } from "../db/permanentAssistantStore.ts";
import { sessionStore, type SessionMeta } from "../db/sessionStore.ts";
import {
  sessionBoundTargetAgrees,
  type WatchRecord,
} from "../db/watchStore.ts";
import { assertWatchTarget } from "./watchCommands.ts";

/** A tool's caller comes from its registered session, not the action it named. */
export function watchAgentCaller(id: string, write = false): SessionMeta {
  const row = sessionStore.get(id);
  if (
    row?.scope !== "user" ||
    row.archivedAt !== undefined ||
    !hasWatchTools(row.agentType) ||
    (isPersonalAssistantAgentType(row.agentType) &&
      permanentAssistantStore.sessionId() !== id)
  )
    throw new Error("This session can't use Watch tools.");
  if (write && row.mode === "plan")
    throw new Error("Watch writes are unavailable in Plan mode.");
  return row;
}

/** The same public, existing targets as manual Watches, plus account provenance. */
export function agentWatchTarget(
  caller: SessionMeta,
  id: string,
  prompts = false,
): SessionMeta {
  assertWatchTarget(id);
  const target = sessionStore.get(id);
  if (!target || (target.requiresEnterprise && !caller.requiresEnterprise))
    throw new Error("This session is not available for Watches.");
  // The target's own durable requirement is enforced at every prompt admission.
  // Never send enterprise-derived work into a session that can run personally.
  if (prompts && caller.requiresEnterprise && !target.requiresEnterprise)
    throw new Error("This Watch needs an enterprise-required target session.");
  return target;
}

/**
 * An existing Watch an agent may read or manage: an Actions run, workflow or
 * Gmail Watch's binding agrees with its row's session
 * ({@link sessionBoundTargetAgrees}), checked before that session is looked
 * up, and the session is an available target. Anything else is not found.
 */
export function assertAgentWatch(caller: SessionMeta, row: WatchRecord) {
  if (!sessionBoundTargetAgrees(row)) throw new Error("Watch not found.");
  try {
    agentWatchTarget(caller, row.sessionId);
  } catch {
    throw new Error("Watch not found.");
  }
}
