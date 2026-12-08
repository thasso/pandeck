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
  GoogleSettingsPatch,
} from "@assistant/shared";
import { mount, type Mounted } from "../test/mount.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { ready } from "../lib/loadState.ts";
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
  onTest?: () => void;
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
      onUpdate={noop}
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
  "Google is connected through your gateway's page: use Connect Google there. Nothing is entered on this machine.";
const DESCRIPTION =
  "Allow the Assistant to use the Google account you connected on your gateway.";
const LINE = "Whether Google is connected shows on your gateway's page.";

const staleLocal: Partial<AppSettings["google"]> = {
  credentialStore: "gateway",
  enabled: false,
  oauthClientConfigured: true,
  refreshTokenConfigured: true,
  gmailArchiveAuthorized: false,
  accountEmail: STALE_EMAIL,
};

it("client mode with a stale local token: no check, sign-in, account or status; the toggle turns Google on", async () => {
  const onTest = vi.fn();
  const onUpdate = vi.fn();
  const onSaveAndTest = vi.fn();
  const shown = renderGoogle(
    staleLocal,
    { onTest, onUpdate, onSaveAndTest },
    { ok: false, checkedAt: 1, message: "Local Google check failed." },
  );
  expect(onTest).not.toHaveBeenCalled();
  for (const label of LOCAL_BUTTONS) expect(buttonNamed(label)).toBeUndefined();
  for (const badge of BADGES) expect(shown).not.toContain(badge);
  expect(shown).not.toContain(STALE_EMAIL);
  expect(shown).not.toContain("Email archiving needs updated Google");
  expect(shown).not.toContain("Local Google check failed.");
  expect(shown).toContain(SUBTITLE);
  expect(shown).toContain("Use Google Workspace");
  expect(shown).toContain(DESCRIPTION);
  expect(shown).toContain(LINE);
  expect(toggleDisabled()).toBe(false);
  await act(async () => toggle().click());
  expect(onUpdate).toHaveBeenCalledWith({ enabled: true });
  expect(onSaveAndTest).not.toHaveBeenCalled();
  expect(onTest).not.toHaveBeenCalled();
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
  expect(onTest).not.toHaveBeenCalled();
  view.render(page({ ...staleLocal, credentialStore: "local" }, { onTest }));
  expect(onTest).toHaveBeenCalledTimes(1);
  expect(buttonNamed("Reauthorize")).toBeDefined();
  expect(text()).toContain(`Connected as ${STALE_EMAIL}`);
  expect(text()).not.toContain(SUBTITLE);
});
