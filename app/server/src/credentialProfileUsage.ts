/**
 * What depends on one provider account, so disabling or deleting it is an
 * informed decision rather than a guess.
 *
 * Separate from `credentialProfiles.ts` on purpose: this reads settings, and
 * `settings.ts` already depends on the slot registry, which depends on the
 * profile registry. Keeping the projection here keeps that chain acyclic.
 */
import type {
  CredentialProfileSlotUsage,
  CredentialProfileSummary,
  CredentialProfileUsage,
} from "@assistant/shared";
import { listCredentialProfiles } from "./credentialProfiles.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { getSettings } from "./settings.ts";
import { saveSettings, settingsPatchForWrites } from "./settingsService.ts";
import { pinnedSlotsForProfile } from "./settingsModelSlots.ts";

/** Sessions durably bound to this account (they keep running even when it is disabled). */
function boundSessionCount(profileId: string): number {
  // Every scope, deliberately: this number explains why deleting the account is
  // refused, and `deleteCredentialProfile` counts a binding of ANY scope. A
  // default-scoped read here would report 0 bound sessions for an account the
  // deletion guard then refuses to release.
  return sessionStore
    .list({ scopes: "all" })
    .filter((session) => session.credentialProfileId === profileId).length;
}

export function credentialProfileUsage(
  profile: Pick<CredentialProfileSummary, "id" | "provider">,
): CredentialProfileUsage {
  const settings = getSettings();
  return {
    pinnedSlots: pinnedSlotsForProfile(settings, profile.id),
    boundSessionCount: boundSessionCount(profile.id),
  };
}

/** The account list with usage attached, for the Settings account pages. */
export function listCredentialProfilesWithUsage(): CredentialProfileSummary[] {
  return listCredentialProfiles().map((profile) => ({
    ...profile,
    usage: credentialProfileUsage(profile),
  }));
}

/**
 * Drop every settings pin naming a deleted account, returning the slots that
 * were unpinned so the caller can report them. Pins never block deletion: they
 * fall back to automatic anyway, and refusing would make an account
 * undeletable until every slot had been repointed by hand.
 */
export async function clearProfilePins(
  profileId: string,
): Promise<CredentialProfileSlotUsage[]> {
  const settings = getSettings();
  const cleared = pinnedSlotsForProfile(settings, profileId);
  if (cleared.length === 0) return [];
  // Only each pin naming the account is written, cleared, through the
  // ordinary settings write path, so normalization still applies and open
  // Settings pages see the change. Path-addressed: a save that waits in the
  // gateway mode queue clears the pins in the settings it then finds, and
  // never sends the rest of a slot's section as read here (F015 sweep).
  await saveSettings(
    settingsPatchForWrites(
      cleared.map(({ key }) => ({
        path: `${key}.credentialProfileId`,
        value: "",
      })),
      settings,
    ),
  );
  return cleared;
}
