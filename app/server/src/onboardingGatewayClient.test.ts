/**
 * First run on a gateway client, with real account eligibility: the accounts
 * are the gateway's mirror and the models come from the live model listing,
 * nothing injected (`docs/onboarding.md`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "onboarding-gateway-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
const { checkOnboarding, initOnboarding, onboardingState } =
  await import("./onboarding.ts");
const { APP_SETTINGS_PATH, readStoredAppSettings } =
  await import("./appSettingsFile.ts");
const { saveSettings, settingsPatchForWrites } =
  await import("./settingsService.ts");
const { mirrorRemoteCredentialProfiles } =
  await import("./credentialProfiles.ts");
const { setGatewayClientMode } = await import("./gatewayStatus.ts");
const { installGatewayLink } = await import("./gatewayLink.ts");
type GatewayLink = import("./gatewayLink.ts").GatewayLink;
type GatewayConnectionState = import("./gatewayLink.ts").GatewayConnectionState;

/** A link with only a connection state, which a test moves. */
function fakeLink(initial: GatewayConnectionState) {
  let state = initial;
  const listeners = new Set<(state: GatewayConnectionState) => void>();
  const link = {
    connectionState: () => state,
    onConnectionState(listener: (state: GatewayConnectionState) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as GatewayLink;
  return {
    link,
    move(next: GatewayConnectionState) {
      state = next;
      for (const listener of listeners) listener(next);
    },
  };
}
let uninstallLink: (() => void) | undefined;
await import("./hub.ts");
const pa = await import("./permanentAssistant.ts");

const STATE_PATH = join(tmp, "data", "onboarding.json");
const FRESH = { settingsFile: false, sessions: false, accounts: false };
const GATEWAY_CLAUDE = {
  id: "claude-0123456789ab",
  provider: "claude" as const,
  name: "Claude",
  enabled: true,
  needsLogin: false,
};

setGatewayClientMode(() => undefined);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  uninstallLink?.();
  // Connected unless a test says otherwise.
  uninstallLink = installGatewayLink(fakeLink("connected").link);
  for (const path of [STATE_PATH, APP_SETTINGS_PATH])
    rmSync(path, { force: true });
  mirrorRemoteCredentialProfiles([]);
  vi.spyOn(pa, "rotatePermanentAssistantSession").mockResolvedValue();
});

test("a gateway Claude account already signed in begins setup with no Continue", async () => {
  initOnboarding(() => FRESH);
  assert.equal(onboardingState(), "pending");
  // Before the gateway's accounts arrive there is nothing to run.
  await checkOnboarding();
  assert.equal(onboardingState(), "pending");
  assert.equal(readStoredAppSettings().claudeSdk, undefined);

  mirrorRemoteCredentialProfiles([GATEWAY_CLAUDE]);
  await checkOnboarding();
  assert.equal(readStoredAppSettings().claudeSdk?.enabled, true);
  assert.equal(onboardingState(), "setup");
  assert.equal(
    readStoredAppSettings().permanentAssistant?.credentialProfileId,
    GATEWAY_CLAUDE.id,
  );
});

test("a gateway Claude account that still needs its login turns nothing on", async () => {
  initOnboarding(() => FRESH);
  mirrorRemoteCredentialProfiles([{ ...GATEWAY_CLAUDE, needsLogin: true }]);
  await checkOnboarding();
  assert.equal(readStoredAppSettings().claudeSdk, undefined);
  assert.equal(onboardingState(), "pending");
});

test("a saved Claude SDK off is the user's choice and stands", async () => {
  initOnboarding(() => FRESH);
  await saveSettings(
    settingsPatchForWrites([{ path: "claudeSdk.enabled", value: false }]),
  );
  mirrorRemoteCredentialProfiles([GATEWAY_CLAUDE]);
  await checkOnboarding();
  assert.equal(readStoredAppSettings().claudeSdk?.enabled, false);
  assert.equal(onboardingState(), "pending");
});

test("with the gateway's shared settings active, the Claude SDK switch is the profile's (AC18)", async () => {
  const { installGatewaySettings } = await import("./gatewaySettingsSync.ts");
  const uninstall = installGatewaySettings({
    view: () => ({
      capability: "supported",
      state: "current",
      namespace: "ns",
      userId: "u1",
      connectedUserId: "u1",
      generation: 1,
      receivedAt: undefined,
      entries: new Map([
        ["@profile", { revision: 1, value: { initialized: true } }],
      ]),
    }),
    subscribe: () => () => {},
    write: () => Promise.reject(new Error("unexpected gateway write")),
  });
  try {
    initOnboarding(() => FRESH);
    mirrorRemoteCredentialProfiles([GATEWAY_CLAUDE]);
    await checkOnboarding();
    assert.equal(readStoredAppSettings().claudeSdk, undefined);
    // The profile leaves the switch off, so the Claude account offers nothing.
    assert.equal(onboardingState(), "pending");
  } finally {
    uninstall();
  }
});

test("a link that fails after mirroring its accounts begins nothing until it connects", async () => {
  uninstallLink?.();
  const fake = fakeLink("connecting");
  uninstallLink = installGatewayLink(fake.link);
  initOnboarding(() => FRESH);
  // accounts.list landed, then the dial stalled before publication.
  mirrorRemoteCredentialProfiles([GATEWAY_CLAUDE]);
  await checkOnboarding();
  assert.equal(onboardingState(), "pending");
  assert.equal(readStoredAppSettings().claudeSdk, undefined);
  // The retry publishes the link; the same accounts fire no further change,
  // so the connect itself is what checks again (`index.ts`).
  fake.move("connected");
  await checkOnboarding();
  assert.equal(onboardingState(), "setup");
});
