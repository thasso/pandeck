// @vitest-environment jsdom
/**
 * Settings → Tempo in client mode (Task-1608, AC6): the API token lives on
 * the gateway, so the card hides Connect, Reauthorize, Disconnect and the
 * API base URL, points at the gateway's page, saves only the enable switch
 * and checks through the gateway's Test when it opens. Outside client mode
 * the OAuth card stays as it was.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppSettings, TempoSettingsPatch } from "@assistant/shared";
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

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const noop = () => {};

async function renderTempo(
  tempo: Partial<AppSettings["tempo"]>,
  handlers: {
    onSaveAndTest?: (patch: TempoSettingsPatch) => void;
    onUpdate?: (patch: TempoSettingsPatch) => void;
    onTest?: () => void;
  } = {},
): Promise<string> {
  const settings: AppSettings = {
    ...settingsFixture,
    tempo: { ...settingsFixture.tempo, ...tempo },
  };
  await act(async () =>
    root!.render(
      <SettingsPage
        section="tempo"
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
        onUpdateTempo={handlers.onUpdate ?? noop}
        onSaveAndTestTempo={handlers.onSaveAndTest ?? noop}
        onTestTempo={handlers.onTest ?? noop}
        tempoStatus={null}
        onUpdateGoogle={noop}
        onSaveAndTestGoogle={noop}
        onTestGoogle={noop}
        googleStatus={null}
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
      />,
    ),
  );
  return container!.textContent?.replace(/\s+/g, " ") ?? "";
}

const buttonNamed = (label: string) =>
  [...container!.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );

const textInputs = () => container!.querySelectorAll("input:not([type])");

it("client mode: no OAuth controls, no base URL, a pointer to the gateway page; a save sends only the switch and Test goes through the gateway", async () => {
  const saved: TempoSettingsPatch[] = [];
  const updated: TempoSettingsPatch[] = [];
  let tests = 0;
  const text = await renderTempo(
    {
      credentialStore: "gateway",
      enabled: true,
      refreshTokenConfigured: true,
      oauthClientConfigured: true,
    },
    {
      onSaveAndTest: (patch) => saved.push(patch),
      onUpdate: (patch) => updated.push(patch),
      onTest: () => (tests += 1),
    },
  );
  // Checked once on open, through the gateway's Test.
  expect(tests).toBe(1);
  expect(text).toContain(
    "Tempo calls go through the credential gateway, which adds the Tempo API token kept there and calls api.tempo.io only. Enter or change the token on the gateway's page.",
  );
  expect(text).not.toContain("authorizes via OAuth");
  expect(text).not.toContain("Tempo API base URL");
  expect(text).not.toContain("Connected to Tempo");
  expect(textInputs()).toHaveLength(0);
  for (const label of ["Connect Tempo", "Reauthorize", "Disconnect"])
    expect(buttonNamed(label), label).toBeUndefined();
  await act(async () => buttonNamed("Save preferences")!.click());
  expect(saved).toEqual([{ enabled: true }]);
  await act(async () => buttonNamed("Test the gateway's token")!.click());
  expect(tests).toBe(2);
  expect(updated).toEqual([]);
});

it("client mode with Tempo off: nothing is checked on open", async () => {
  let tests = 0;
  await renderTempo(
    { credentialStore: "gateway", enabled: false },
    { onTest: () => (tests += 1) },
  );
  expect(tests).toBe(0);
});

it("server mode: the OAuth card, base URL and local Disconnect stay", async () => {
  const saved: TempoSettingsPatch[] = [];
  const updated: TempoSettingsPatch[] = [];
  const text = await renderTempo(
    {
      credentialStore: "local",
      refreshTokenConfigured: true,
      oauthClientConfigured: true,
    },
    {
      onSaveAndTest: (patch) => saved.push(patch),
      onUpdate: (patch) => updated.push(patch),
    },
  );
  expect(text).toContain("Tempo authorizes via OAuth");
  expect(text).toContain("Tempo API base URL");
  expect(text).toContain("Moving to another host disconnects Tempo.");
  expect(text).not.toContain("credential gateway");
  expect(textInputs()).toHaveLength(1);
  expect(buttonNamed("Reauthorize")).toBeDefined();
  expect(buttonNamed("Test the gateway's token")).toBeUndefined();
  await act(async () => buttonNamed("Save preferences")!.click());
  expect(saved).toEqual([
    { enabled: true, apiBaseUrl: "https://api.tempo.io/4" },
  ]);
  await act(async () => buttonNamed("Disconnect")!.click());
  expect(updated).toEqual([{ enabled: false, clearTokens: true }]);
});
