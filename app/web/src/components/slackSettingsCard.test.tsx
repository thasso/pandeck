// @vitest-environment jsdom
/**
 * Settings → Slack in client mode (Task-1455): the gateway holds the Slack
 * connection, so the panel only turns Slack's tools on and off, never checks
 * or signs in locally, even when old local tokens are still stored. Outside
 * client mode the local sign-in flow is unchanged.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AppSettings,
  SlackGatewayView,
  SlackSettingsPatch,
} from "@assistant/shared";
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

async function renderSlack(
  slack: Partial<AppSettings["slack"]>,
  handlers: {
    onSaveAndTest?: (
      patch: SlackSettingsPatch,
      options?: GatewayCheckOptions,
    ) => void;
    onTest?: (options?: GatewayCheckOptions) => void;
    gatewayCheck?: LoadState<SlackGatewayView>;
    connected?: boolean;
  } = {},
): Promise<string> {
  const settings: AppSettings = {
    ...settingsFixture,
    slack: { ...settingsFixture.slack, ...slack },
  };
  await act(async () =>
    root!.render(
      <SettingsPage
        section="slack"
        settings={settings}
        gatewayChecks={{
          ...idleGatewayStatus(),
          slack: handlers.gatewayCheck ?? idle(),
        }}
        connected={handlers.connected ?? true}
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
        onSaveAndTestSlack={handlers.onSaveAndTest ?? noop}
        onTestSlack={handlers.onTest ?? noop}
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
const toggle = () =>
  container!.querySelector<HTMLElement>('[aria-label="Enable Slack"]')!;
const toggleDisabled = () => toggle().hasAttribute("data-disabled");

const BADGES = [
  "Connected to Slack",
  "Not connected",
  "Checking Slack connection…",
  "Slack needs attention",
];

it("client mode with stale local tokens: one gateway check on open, no sign-in or local status; the toggle turns Slack on and checks", async () => {
  const onTest = vi.fn();
  const onSaveAndTest = vi.fn();
  const text = await renderSlack(
    {
      credentialStore: "gateway",
      connected: true,
      userTokenConfigured: true,
      botTokenConfigured: true,
      enabled: false,
    },
    { onTest, onSaveAndTest },
  );
  // (a) one check on open, with the local toggle off too.
  expect(onTest).toHaveBeenCalledTimes(1);
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
  expect(buttonNamed("Sign in with Slack")).toBeUndefined();
  expect(buttonNamed("Sign out")).toBeUndefined();
  for (const badge of BADGES) expect(text).not.toContain(badge);
  expect(text).toContain(
    "Slack is connected through your gateway's page. Nothing is entered on this machine.",
  );
  expect(text).toContain(
    "Allow the Assistant to use the Slack account you connected on your gateway.",
  );
  // (e) nothing known yet: the loading row.
  expect(text).toContain("Checking your gateway…");
  expect(container!.querySelector("a")).toBeNull();
  expect(toggleDisabled()).toBe(false);
  await act(async () => toggle().click());
  expect(onSaveAndTest).toHaveBeenCalledWith(
    { enabled: true },
    { gatewayCheck: true },
  );
  expect(onTest).toHaveBeenCalledTimes(1);
});

const ACME: SlackGatewayView = { state: "connected", teamName: "Acme" };

it("client mode: each status line, the workspace name only, and the page as plain text", async () => {
  for (const [view, line] of [
    [ACME, "Connected on your gateway to the Acme workspace."],
    [{ state: "connected" }, "Connected on your gateway."],
    [
      { state: "absent" },
      "Not connected. Connect Slack on your gateway's page.",
    ],
    [
      { state: "problem", problem: "rejected" },
      "Slack no longer accepts your gateway's connection. Connect Slack again on your gateway's page.",
    ],
    [
      { state: "problem", problem: "invalid" },
      "Your gateway's Slack connection cannot be used. Remove it and connect Slack again on your gateway's page.",
    ],
    [
      { state: "outdated" },
      "Whether Slack is connected shows on your gateway's page.",
    ],
  ] as const) {
    const text = await renderSlack(
      { credentialStore: "gateway" },
      { gatewayCheck: ready(view) },
    );
    expect(text).toContain(line);
    expect(text).not.toContain("Checking your gateway…");
  }
  expect(container!.querySelector("strong")).toBeNull();
  await renderSlack(
    { credentialStore: "gateway" },
    { gatewayCheck: ready(ACME) },
  );
  expect(container!.querySelector("strong")?.textContent).toBe("Acme");
  expect(container!.querySelector("a")).toBeNull();
});

it("client mode lifecycle: a re-check keeps the workspace with a refresh indicator; a failed one keeps it beside the note; Check again is busy while pending", async () => {
  const onTest = vi.fn();
  const known = ready(ACME);
  // (b) refreshing: the identity stays, with the indicator.
  let text = await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: beginLoad(known) },
  );
  expect(text).toContain("Connected on your gateway to the Acme workspace.");
  expect(
    container!.querySelector('[role="status"] .sr-only')?.textContent,
  ).toBe("Refreshing");
  // (d) busy and disabled while pending.
  const busy = buttonNamed("Check again")!;
  expect(busy.getAttribute("aria-busy")).toBe("true");
  expect(busy.disabled).toBe(true);
  // (c) failed: the identity stays beside the note's reason.
  text = await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: failFrom(beginLoad(known), "vault_locked") },
  );
  expect(text).toContain(
    "Could not check your gateway: the gateway's vault is locked.",
  );
  expect(text).toContain("Connected on your gateway to the Acme workspace.");
  // (d) settled: enabled again, and it checks.
  const again = buttonNamed("Check again")!;
  expect(again.disabled).toBe(false);
  expect(again.hasAttribute("aria-busy")).toBe(false);
  onTest.mockClear();
  await act(async () => again.click());
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
  // A lost connection and an unknown reason have their own texts.
  text = await renderSlack(
    { credentialStore: "gateway" },
    { gatewayCheck: failFrom(beginLoad(known), "connection_lost") },
  );
  expect(text).toContain(
    "Could not check your gateway: the connection to Pandeck was lost.",
  );
  text = await renderSlack(
    { credentialStore: "gateway" },
    { gatewayCheck: failFrom(idle(), "not_served") },
  );
  expect(text).toContain(
    "Could not check your gateway: your gateway does not serve Slack.",
  );
  text = await renderSlack(
    { credentialStore: "gateway" },
    { gatewayCheck: failFrom(idle(), "unreachable") },
  );
  expect(text).toContain(
    "Could not check your gateway: the gateway is unreachable.",
  );
  expect(text).not.toContain("Slack could not be reached");
  expect(text).not.toContain("Checking your gateway…");
});

it("client mode: a section still open checks again when the socket returns after a lost check", async () => {
  const onTest = vi.fn();
  const lost = failFrom(beginLoad(ready(ACME)), "connection_lost");
  await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: lost, connected: false },
  );
  expect(onTest).toHaveBeenCalledTimes(1);
  await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: lost, connected: true },
  );
  expect(onTest).toHaveBeenCalledTimes(2);
  // Settled meanwhile: a later reconnect does not check again.
  await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: ready(ACME), connected: false },
  );
  await renderSlack(
    { credentialStore: "gateway" },
    { onTest, gatewayCheck: ready(ACME), connected: true },
  );
  expect(onTest).toHaveBeenCalledTimes(2);
});

it("client mode without local tokens: the toggle is usable and there is no sign-in", async () => {
  await renderSlack({
    credentialStore: "gateway",
    connected: false,
    userTokenConfigured: false,
    botTokenConfigured: false,
  });
  expect(toggleDisabled()).toBe(false);
  expect(buttonNamed("Sign in with Slack")).toBeUndefined();
});

it("locally connected: checks the connection once on open", async () => {
  const onTest = vi.fn();
  const text = await renderSlack(
    { credentialStore: "local", connected: true },
    { onTest },
  );
  expect(onTest).toHaveBeenCalledTimes(1);
  // Server mode: no gateway check flag, no gateway region.
  expect(onTest).toHaveBeenCalledWith();
  expect(buttonNamed("Sign out")).toBeDefined();
  expect(text).not.toContain("gateway");
  expect(buttonNamed("Check again")).toBeUndefined();
});

it("locally not connected: the toggle waits for Sign in with Slack", async () => {
  await renderSlack({
    credentialStore: "local",
    connected: false,
    userTokenConfigured: false,
    botTokenConfigured: false,
    enabled: false,
  });
  expect(toggleDisabled()).toBe(true);
  expect(buttonNamed("Sign in with Slack")).toBeDefined();
});
