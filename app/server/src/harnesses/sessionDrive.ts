import { savedHarnessDriveRefusal } from "@assistant/shared";
import { sessionStore } from "../db/sessionStore.ts";
import { activeEngine } from "./activeEngine.ts";

/** Check the saved source, not a resident driver or the requested next model. */
export function sessionDriveRefusal(id: string): string | undefined {
  const row = sessionStore.getIncludingDeleted(id);
  return row ? savedHarnessDriveRefusal(activeEngine(row).harness) : undefined;
}

export function assertSessionDrive(id: string): void {
  const refusal = sessionDriveRefusal(id);
  if (refusal) throw new Error(refusal);
}
