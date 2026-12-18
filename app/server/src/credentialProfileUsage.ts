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
import { saveSettingsUpdate } from "./settingsService.ts";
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
 *
 * Which pins name the account is decided when the save runs, not here: in
 * gateway client mode a cleanup waiting in the settings queue clears the pins
 * that name the account when its turn comes, and reports exactly those. A pin
 * another box changed meanwhile stays; one it set to this account meanwhile
 * is cleared (Task-1656, F016). Only each such pin is written, cleared,
 * through the ordinary settings write path, so normalization still applies
 * and open Settings pages see the change.
 */
export function clearProfilePins(
  profileId: string,
): Promise<CredentialProfileSlotUsage[]> {
  return saveSettingsUpdate((current) => {
    const cleared = pinnedSlotsForProfile(current, profileId);
    return {
      writes: cleared.map(({ key }) => ({
        path: `${key}.credentialProfileId`,
        value: "",
      })),
      result: cleared,
    };
  });
}
