// @vitest-environment jsdom
/**
 * Settings → Google Workspace in client mode (Task-1575): the gateway holds
 * the Google connection, so the panel only turns Google's tools on and off. It
 * never checks or signs in locally and never shows the local account, even
 * when an old local token is still stored. Outside client mode the local
 * sign-in flow is unchanged.
 */
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import type {
  AppSettings,
  GoogleConnectionStatus,
  GoogleGatewayView,
  GoogleSettingsPatch,
} from "@assistant/shared";
import { mount, type Mounted } from "../test/mount.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import {
  beginLoad,
  failFrom,
  idle,
  ready,
  type LoadState,
} from "../lib/loadState.ts";
import { idleGatewayStatus } from "../lib/gatewayStatus.ts";
import {
  settingsFixture,
  settingsMemory,
  settingsModels,
  settingsPrefs,
  settingsProfiles,
  settingsSkills,
} from "../../component-preview/fixtures/settings.ts";

const startGoogleOAuth = vi.hoisted(() => vi.fn());
vi.mock("../lib/googleOAuth.ts", () => ({ startGoogleOAuth }));
afterEach(() => vi.clearAllMocks());

const noop = () => {};

interface Handlers {
  onUpdate?: (patch: GoogleSettingsPatch) => void;
  onSaveAndTest?: (patch: GoogleSettingsPatch) => void;
  onTest?: (options?: { gatewayCheck?: boolean }) => void;
  gatewayCheck?: LoadState<GoogleGatewayView>;
}

function page(
  google: Partial<AppSettings["google"]>,
  handlers: Handlers = {},
  status: GoogleConnectionStatus | null = null,
) {
  const settings: AppSettings = {
    ...settingsFixture,
    // No local account unless a test stores one.
    google: { ...settingsFixture.google, accountEmail: "", ...google },
  };
  return (
    <SettingsPage
      section="google"
      settings={settings}
      gatewayChecks={{
        ...idleGatewayStatus(),
        google: handlers.gatewayCheck ?? idle(),
      }}
      prefs={settingsPrefs}
      models={settingsModels}
      accountModels={settingsModels}
      credentialProfiles={settingsProfiles}
      projects={[]}
      memory={settingsMemory}
      skills={ready(settingsSkills)}
      agents={ready({ ...settingsSkills, entries: [] })}
      serverBuild={null}
      speechToText={null}
      modelsRefreshing={false}
      onWrite={noop}
      onUpdatePrefs={noop}
      onToggleSkill={noop}
      onRefreshModels={noop}
      onSaveAndTestJira={noop}
      onTestJira={noop}
      jiraStatus={null}
      onSaveAndTestConfluence={noop}
      onTestConfluence={noop}
      confluenceStatus={null}
      onUpdateTempo={noop}
      onSaveAndTestTempo={noop}
      onTestTempo={noop}
      tempoStatus={null}
      onUpdateGoogle={handlers.onUpdate ?? noop}
      onSaveAndTestGoogle={handlers.onSaveAndTest ?? noop}
      onTestGoogle={handlers.onTest ?? noop}
      googleStatus={status}
      onSaveAndTestSlack={noop}
      onTestSlack={noop}
      slackStatus={null}
      onSaveAndTestBrave={noop}
      onTestBrave={noop}
      braveStatus={null}
      onSaveAndTestContext7={noop}
      onTestContext7={noop}
      context7Status={null}
      onSaveAndTestGithub={noop}
      onTestGithub={noop}
      githubStatus={null}
      onSaveAndTestForgejo={noop}
      onTestForgejo={noop}
      forgejoStatus={null}
    />
  );
}

let view: Mounted;

function renderGoogle(
  google: Partial<AppSettings["google"]>,
  handlers: Handlers = {},
  status: GoogleConnectionStatus | null = null,
): string {
  view = mount(page(google, handlers, status));
  return text();
}

const text = () => view.container.textContent?.replace(/\s+/g, " ") ?? "";
const buttonNamed = (label: string) =>
  [...view.container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
const toggle = () =>
  view.container.querySelector<HTMLElement>(
    '[aria-label="Enable Google Workspace"]',
  )!;
const toggleDisabled = () => toggle().hasAttribute("data-disabled");

const LOCAL_BUTTONS = ["Sign in with Google", "Reauthorize", "Sign out"];
const BADGES = ["Connected as", "Connected", "Not authorized yet"];
const STALE_EMAIL = "stale@example.com";

const SUBTITLE =
  "Google is connected through your gateway's page. Nothing is entered on this machine.";
const DESCRIPTION =
  "Allow the Assistant to use the Google account you connected on your gateway.";
const LOADING = "Checking your gateway…";

const staleLocal: Partial<AppSettings["google"]> = {
  credentialStore: "gateway",
  enabled: false,
  oauthClientConfigured: true,
  refreshTokenConfigured: true,
  gmailArchiveAuthorized: false,
  accountEmail: STALE_EMAIL,
};

it("client mode with a stale local token: one gateway check on open, no sign-in, local account or local status; the toggle turns Google on", async () => {
  const onTest = vi.fn();
  const onUpdate = vi.fn();
  const onSaveAndTest = vi.fn();
  const shown = renderGoogle(
    staleLocal,
    { onTest, onUpdate, onSaveAndTest },
    { ok: false, checkedAt: 1, message: "Local Google check failed." },
  );
  // Checked once on open, with the local toggle off.
  expect(onTest).toHaveBeenCalledTimes(1);
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
  for (const label of LOCAL_BUTTONS) expect(buttonNamed(label)).toBeUndefined();
  for (const badge of BADGES) expect(shown).not.toContain(badge);
  expect(shown).not.toContain(STALE_EMAIL);
  expect(shown).not.toContain("Email archiving needs updated Google");
  expect(shown).not.toContain("Local Google check failed.");
  expect(shown).toContain(SUBTITLE);
  expect(shown).toContain("Use Google Workspace");
  expect(shown).toContain(DESCRIPTION);
  expect(shown).toContain(LOADING);
  expect(toggleDisabled()).toBe(false);
  await act(async () => toggle().click());
  expect(onUpdate).toHaveBeenCalledWith({ enabled: true });
  expect(onSaveAndTest).not.toHaveBeenCalled();
  expect(onTest).toHaveBeenCalledTimes(1);
  expect(startGoogleOAuth).not.toHaveBeenCalled();
});

it("client mode without a local token: the toggle is usable and there is no sign-in", async () => {
  renderGoogle({
    credentialStore: "gateway",
    enabled: false,
    oauthClientConfigured: false,
    refreshTokenConfigured: false,
  });
  expect(toggleDisabled()).toBe(false);
  for (const label of LOCAL_BUTTONS) expect(buttonNamed(label)).toBeUndefined();
  expect(text()).not.toContain("Google sign-in is not available yet");
});

it("locally connected: checks the connection once on open and shows a failed check", async () => {
  const onTest = vi.fn();
  const shown = renderGoogle(
    {
      credentialStore: "local",
      refreshTokenConfigured: true,
      accountEmail: "alex@example.com",
    },
    { onTest },
    { ok: false, checkedAt: 1, message: "Local Google check failed." },
  );
  expect(onTest).toHaveBeenCalledTimes(1);
  expect(buttonNamed("Sign out")).toBeDefined();
  expect(shown).toContain("Local Google check failed.");
  expect(shown).toContain("Connected as alex@example.com");
  expect(shown).not.toContain("gateway");
});

it("locally not connected: the toggle waits for Sign in with Google", async () => {
  renderGoogle({
    credentialStore: "local",
    enabled: false,
    refreshTokenConfigured: false,
  });
  expect(toggleDisabled()).toBe(true);
  expect(buttonNamed("Sign in with Google")).toBeDefined();
});

it("leaving client mode on the same page keeps the hooks and checks the local connection then", async () => {
  const onTest = vi.fn();
  renderGoogle(staleLocal, { onTest });
  expect(onTest.mock.calls).toEqual([[{ gatewayCheck: true }]]);
  view.render(page({ ...staleLocal, credentialStore: "local" }, { onTest }));
  expect(onTest.mock.calls).toEqual([[{ gatewayCheck: true }], []]);
  expect(buttonNamed("Reauthorize")).toBeDefined();
  expect(text()).toContain(`Connected as ${STALE_EMAIL}`);
  expect(text()).not.toContain(SUBTITLE);
});

const DEV: GoogleGatewayView = {
  state: "connected",
  email: "dev@example.test",
};

it("client mode: each gateway status line, the email in bold, the page as plain text", () => {
  for (const [gateway, line] of [
    [DEV, "Connected on your gateway as dev@example.test."],
    [
      { state: "absent" },
      "Not connected. Connect Google on your gateway's page.",
    ],
    [
      { state: "problem", problem: "rejected" },
      "Google no longer accepts your gateway's connection. Connect Google again on your gateway's page.",
    ],
    [
      { state: "problem", problem: "invalid" },
      "Your gateway's Google connection cannot be used. Remove it and connect Google again on your gateway's page.",
    ],
    [
      { state: "outdated" },
      "Whether Google is connected shows on your gateway's page.",
    ],
  ] as const) {
    const shown = renderGoogle(staleLocal, { gatewayCheck: ready(gateway) });
    expect(shown).toContain(line);
    expect(shown).not.toContain(LOADING);
    expect(shown).not.toContain(STALE_EMAIL);
    expect(view.container.querySelector("a")).toBeNull();
  }
  renderGoogle(staleLocal, { gatewayCheck: ready(DEV) });
  expect(view.container.querySelector("strong")?.textContent).toBe(
    "dev@example.test",
  );
});

it("client mode lifecycle: refreshing keeps the email; a failed re-check keeps it beside the note; Check again is busy while pending", async () => {
  const onTest = vi.fn();
  renderGoogle(staleLocal, { onTest, gatewayCheck: beginLoad(ready(DEV)) });
  expect(text()).toContain("Connected on your gateway as dev@example.test.");
  expect(
    view.container.querySelector('[role="status"] .sr-only')?.textContent,
  ).toBe("Refreshing");
  expect(buttonNamed("Check again")!.disabled).toBe(true);
  view.render(
    page(staleLocal, {
      onTest,
      gatewayCheck: failFrom(beginLoad(ready(DEV)), "not_served"),
    }),
  );
  expect(text()).toContain(
    "Could not check your gateway: your gateway does not serve Google.",
  );
  expect(text()).toContain("Connected on your gateway as dev@example.test.");
  view.render(
    page(staleLocal, {
      onTest,
      gatewayCheck: failFrom(idle(), "unreachable"),
    }),
  );
  expect(text()).toContain(
    "Could not check your gateway: the gateway is unreachable.",
  );
  expect(text()).not.toContain("Google could not be reached");
  const again = buttonNamed("Check again")!;
  expect(again.disabled).toBe(false);
  onTest.mockClear();
  await act(async () => again.click());
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
});

it("locally connected: the permission note names whichever write permission is missing (Task-1713)", () => {
  const connected = {
    credentialStore: "local" as const,
    refreshTokenConfigured: true,
    accountEmail: "alex@example.com",
  };
  for (const [gmailArchiveAuthorized, driveUploadAuthorized, note] of [
    [
      true,
      false,
      "Drive uploads need updated Google permission. Reauthorize once to enable them.",
    ],
    [
      false,
      true,
      "Email archiving needs updated Google permission. Reauthorize once to enable it.",
    ],
    [
      false,
      false,
      "Email archiving and Drive uploads need updated Google permission. Reauthorize once to enable them.",
    ],
    [true, true, null],
  ] as const) {
    const shown = renderGoogle({
      ...connected,
      gmailArchiveAuthorized,
      driveUploadAuthorized,
    });
    if (note) expect(shown).toContain(note);
    else expect(shown).not.toContain("need updated Google permission");
    expect(shown).not.toContain("auth/drive");
  }
});
