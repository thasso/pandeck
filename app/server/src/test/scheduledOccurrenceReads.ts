/**
 * Canonical log reads of the scheduled prompt tests, free of Vitest so a
 * standalone child process (`scheduledSessionRestartChild.ts`) can use them
 * too. `scheduledOccurrences.ts` re-exports them for the in-process suites.
 */
import { readFileSync } from "node:fs";
import type { PromptOrigin } from "@assistant/shared/session";
import { scheduledPromptKey } from "../schedules/scheduledPrompts.ts";
import { canonicalSessionLogPath } from "../sessionStorage.ts";

interface LoggedUser {
  clientRequestId?: string;
  origin: PromptOrigin;
  content: Array<{ type: string; text?: string }>;
}

/** The user entries of a session's canonical log, in order. */
export function userEntries(sessionId: string): LoggedUser[] {
  let raw: string;
  try {
    raw = readFileSync(canonicalSessionLogPath(sessionId), "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.type === "message" && entry.role === "user")
    .map((entry) => entry as unknown as LoggedUser);
}

/** The user entries keyed with an occurrence's admission key. */
export function keyed(sessionId: string, occurrenceId: string): LoggedUser[] {
  const key = scheduledPromptKey(occurrenceId);
  return userEntries(sessionId).filter((e) => e.clientRequestId === key);
}
