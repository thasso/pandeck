// @vitest-environment jsdom
/**
 * Settings → Forgejo in client mode (Task-1607, AC12): the token lives on the
 * gateway, so the card has no token field and points at the gateway's page,
 * and a save sends no token. Outside client mode the token field stays.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppSettings, ForgejoSettingsPatch } from "@assistant/shared";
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

async function renderForgejo(
  forgejo: Partial<AppSettings["forgejo"]>,
  handlers: {
    onSaveAndTest?: (patch: ForgejoSettingsPatch) => void;
    onTest?: () => void;
  } = {},
): Promise<string> {
  const settings: AppSettings = {
    ...settingsFixture,
    forgejo: { ...settingsFixture.forgejo, ...forgejo },
  };
  await act(async () =>
    root!.render(
      <SettingsPage
        section="forgejo"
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
        onSaveAndTestBrave={noop}
        onTestBrave={noop}
        braveStatus={null}
        onSaveAndTestContext7={noop}
        onTestContext7={noop}
        context7Status={null}
        onSaveAndTestGithub={noop}
        onTestGithub={noop}
        githubStatus={null}
        onSaveAndTestForgejo={handlers.onSaveAndTest ?? noop}
        onTestForgejo={handlers.onTest ?? noop}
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

it("client mode: no token field, a pointer to the gateway page, and no token in a save", async () => {
  const saved: ForgejoSettingsPatch[] = [];
  const text = await renderForgejo(
    { credentialStore: "gateway", tokenConfigured: true },
    { onSaveAndTest: (patch) => saved.push(patch) },
  );
  expect(passwordInputs()).toHaveLength(0);
  expect(text).toContain(
    "the access token is kept on the credential gateway. Enter or change it on the gateway's page.",
  );
  expect(text).toContain("It must name the gateway's Forgejo instance");
  expect(text).not.toContain("DATA_DIR/settings/forgejo.json");
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([
    {
      enabled: true,
      baseUrl: "https://git.example.com",
      defaultOwner: "example",
    },
  ]);
});

it("server mode: the token field and the local storage text stay", async () => {
  const text = await renderForgejo({ credentialStore: "local" });
  expect(passwordInputs()).toHaveLength(1);
  expect(text).toContain("DATA_DIR/settings/forgejo.json");
  expect(text).toContain("Moving to another host clears the saved token.");
  expect(text).not.toContain("credential gateway");
});
