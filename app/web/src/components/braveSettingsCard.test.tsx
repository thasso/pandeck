// @vitest-environment jsdom
/**
 * Settings → Web Search in client mode (Task-1609, Task-1632): the key lives on
 * the gateway, so the card has no key field, checks the gateway's key on open
 * and shows its status line; a save sends no key and is a check. Outside
 * client mode the key field and "Test saved key" stay.
 */
import { act } from "react";
import { expect, it, vi } from "vitest";
import type {
  AppSettings,
  BraveConnectionStatus,
  BraveSettingsPatch,
  KeyedGatewayView,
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
import {
  idleGatewayStatus,
  type GatewayCheckOptions,
} from "../lib/gatewayStatus.ts";
import {
  settingsFixture,
  settingsMemory,
  settingsModels,
  settingsPrefs,
  settingsProfiles,
  settingsSkills,
} from "../../component-preview/fixtures/settings.ts";

const noop = () => {};

interface Handlers {
  onSaveAndTest?: (
    patch: BraveSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTest?: (options?: GatewayCheckOptions) => void;
  gatewayCheck?: LoadState<KeyedGatewayView>;
  status?: BraveConnectionStatus | null;
}

function page(brave: Partial<AppSettings["brave"]>, handlers: Handlers) {
  const settings: AppSettings = {
    ...settingsFixture,
    brave: { ...settingsFixture.brave, ...brave },
  };
  return (
    <SettingsPage
      section="web-search"
      settings={settings}
      gatewayChecks={{
        ...idleGatewayStatus(),
        brave: handlers.gatewayCheck ?? idle(),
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
      onSaveAndTestBrave={handlers.onSaveAndTest ?? noop}
      onTestBrave={handlers.onTest ?? noop}
      braveStatus={handlers.status ?? null}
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

function renderBrave(
  brave: Partial<AppSettings["brave"]>,
  handlers: Handlers = {},
): string {
  view = mount(page(brave, handlers));
  return text();
}

const text = () => view.container.textContent?.replace(/\s+/g, " ") ?? "";
const buttonNamed = (label: string) =>
  [...view.container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
const passwordInputs = () =>
  view.container.querySelectorAll('input[type="password"]');

const client = { credentialStore: "gateway" } as const;
const CONNECTED: KeyedGatewayView = { state: "connected" };

it("client mode: one gateway check on open, also with the toggle off; no key field and no Test the gateway's key", () => {
  for (const enabled of [true, false]) {
    const onTest = vi.fn();
    const shown = renderBrave({ ...client, enabled }, { onTest });
    expect(onTest.mock.calls).toEqual([[{ gatewayCheck: true }]]);
    expect(shown).toContain("Checking your gateway…");
    expect(passwordInputs()).toHaveLength(0);
    expect(buttonNamed("Test the gateway's key")).toBeUndefined();
    expect(buttonNamed("Test saved key")).toBeUndefined();
    expect(shown).toContain(
      "The key is kept on the credential gateway, which adds it to each search. Enter or change it on the gateway's page.",
    );
    expect(shown).toContain("web_fetch tool needs no key");
    expect(shown).not.toContain("DATA_DIR/settings/brave.json");
  }
});

it("client mode: each status line exactly", () => {
  for (const [gateway, line] of [
    [CONNECTED, "Brave Search API key on your gateway: works."],
    [
      { state: "absent" },
      "No Brave Search API key on your gateway. Add one on your gateway's page.",
    ],
    [
      { state: "problem", problem: "rejected" },
      "Brave Search no longer accepts the API key on your gateway. Replace it on your gateway's page.",
    ],
    [
      { state: "problem", problem: "reconnect" },
      "The Brave Search API key on your gateway cannot be used. Enter it again on your gateway's page.",
    ],
    [{ state: "off" }, "Your gateway does not serve Brave Search."],
    [
      { state: "outdated" },
      "Your gateway is too old to report its Brave Search API key here. See your gateway's page.",
    ],
  ] as const satisfies readonly (readonly [KeyedGatewayView, string])[]) {
    const shown = renderBrave(client, { gatewayCheck: ready(gateway) });
    expect(shown).toContain(line);
    expect(shown).not.toContain("Checking your gateway…");
  }
});

it("client mode: Check again is busy while pending; a failed re-check keeps the line beside the Brave Search reason", async () => {
  const onTest = vi.fn();
  renderBrave(client, { onTest, gatewayCheck: beginLoad(ready(CONNECTED)) });
  expect(text()).toContain("Brave Search API key on your gateway: works.");
  expect(buttonNamed("Check again")!.disabled).toBe(true);
  view.render(
    page(client, {
      onTest,
      gatewayCheck: failFrom(beginLoad(ready(CONNECTED)), "unreachable"),
    }),
  );
  expect(text()).toContain(
    "Could not check your gateway: Brave Search could not be reached.",
  );
  expect(text()).toContain("Brave Search API key on your gateway: works.");
  view.render(
    page(client, { onTest, gatewayCheck: failFrom(idle(), "not_served") }),
  );
  expect(text()).toContain(
    "Could not check your gateway: your gateway does not serve Brave Search.",
  );
  const again = buttonNamed("Check again")!;
  expect(again.disabled).toBe(false);
  onTest.mockClear();
  await act(async () => again.click());
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
});

it("client mode: Save and test sends no key and is a check; the banner shows only while the gateway is too old", async () => {
  const saved: [BraveSettingsPatch, GatewayCheckOptions | undefined][] = [];
  const status: BraveConnectionStatus = {
    ok: true,
    checkedAt: 1,
    message: "The gateway's Brave Search API key is valid.",
  };
  const shown = renderBrave(client, {
    onSaveAndTest: (patch, options) => saved.push([patch, options]),
    gatewayCheck: ready(CONNECTED),
    status,
  });
  expect(shown).not.toContain(status.message);
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([[{ enabled: true }, { gatewayCheck: true }]]);
  expect(
    renderBrave(client, {
      gatewayCheck: ready({ state: "outdated" }),
      status,
    }),
  ).toContain(status.message);
});

it("server mode: the key field, the local storage text and Test saved key stay, with no gateway check", async () => {
  const onTest = vi.fn();
  const shown = renderBrave(
    { credentialStore: "local" },
    {
      onTest,
      status: { ok: true, checkedAt: 1, message: "Brave Search key is valid." },
    },
  );
  expect(passwordInputs()).toHaveLength(1);
  expect(shown).toContain("DATA_DIR/settings/brave.json");
  expect(shown).not.toContain("credential gateway");
  expect(shown).not.toContain("Checking your gateway…");
  expect(shown).toContain("Brave Search key is valid.");
  expect(onTest).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Test saved key")!.click());
  expect(onTest.mock.calls).toEqual([[]]);
});
