// @vitest-environment jsdom
/**
 * Settings → Context7 and Settings → Web Search in client mode (Task-1609):
 * the key lives on the gateway, so each card has no key field and points at
 * the gateway's page, a save sends no key, and Test stays. Outside client
 * mode the key field stays.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type {
  AppSettings,
  BraveSettingsPatch,
  Context7SettingsPatch,
} from "@assistant/shared";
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

async function renderSection(
  section: "context7" | "web-search",
  store: "local" | "gateway",
  handlers: {
    onSaveContext7?: (patch: Context7SettingsPatch) => void;
    onSaveBrave?: (patch: BraveSettingsPatch) => void;
    onTest?: () => void;
  } = {},
): Promise<string> {
  const settings: AppSettings = {
    ...settingsFixture,
    brave: { ...settingsFixture.brave, credentialStore: store },
    context7: { ...settingsFixture.context7, credentialStore: store },
  };
  await act(async () =>
    root!.render(
      <SettingsPage
        section={section}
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
        onUpdateGoogle={noop}
        onSaveAndTestGoogle={noop}
        onTestGoogle={noop}
        googleStatus={null}
        onSaveAndTestSlack={noop}
        onTestSlack={noop}
        slackStatus={null}
        onSaveAndTestBrave={handlers.onSaveBrave ?? noop}
        onTestBrave={handlers.onTest ?? noop}
        braveStatus={null}
        onSaveAndTestContext7={handlers.onSaveContext7 ?? noop}
        onTestContext7={handlers.onTest ?? noop}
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

const passwordInputs = () =>
  container!.querySelectorAll('input[type="password"]');

it("client mode: Context7 has no key field, points at the gateway page, saves no key and keeps Test", async () => {
  const saved: Context7SettingsPatch[] = [];
  let tested = 0;
  const text = await renderSection("context7", "gateway", {
    onSaveContext7: (patch) => saved.push(patch),
    onTest: () => tested++,
  });
  expect(passwordInputs()).toHaveLength(0);
  expect(text).toContain(
    "The key is kept on the credential gateway, which adds it to each request. Enter or change it on the gateway's page.",
  );
  expect(text).not.toContain("DATA_DIR/settings/context7.json");
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([{ enabled: true }]);
  await act(async () => buttonNamed("Test the gateway's key")!.click());
  expect(tested).toBe(1);
});

it("client mode: Web Search has no key field, points at the gateway page, saves no key and keeps Test", async () => {
  const saved: BraveSettingsPatch[] = [];
  let tested = 0;
  const text = await renderSection("web-search", "gateway", {
    onSaveBrave: (patch) => saved.push(patch),
    onTest: () => tested++,
  });
  expect(passwordInputs()).toHaveLength(0);
  expect(text).toContain(
    "The key is kept on the credential gateway, which adds it to each search. Enter or change it on the gateway's page.",
  );
  expect(text).toContain("web_fetch tool needs no key");
  expect(text).not.toContain("DATA_DIR/settings/brave.json");
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([{ enabled: true }]);
  await act(async () => buttonNamed("Test the gateway's key")!.click());
  expect(tested).toBe(1);
});

it("server mode: both key fields and the local storage texts stay", async () => {
  let text = await renderSection("context7", "local");
  expect(passwordInputs()).toHaveLength(1);
  expect(text).toContain("DATA_DIR/settings/context7.json");
  expect(text).not.toContain("credential gateway");
  expect(buttonNamed("Test saved key")).toBeDefined();
  text = await renderSection("web-search", "local");
  expect(passwordInputs()).toHaveLength(1);
  expect(text).toContain("DATA_DIR/settings/brave.json");
  expect(text).not.toContain("credential gateway");
});
