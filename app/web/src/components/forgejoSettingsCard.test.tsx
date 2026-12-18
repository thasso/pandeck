// @vitest-environment jsdom
/**
 * Settings → Forgejo in client mode (Task-1607, Task-1632): the token lives on
 * the gateway and so does the instance. The card has no token field and no
 * editable base URL in any state, names the instance read-only, checks the
 * gateway's token on open, and a save sends neither a token nor a base URL.
 * Outside client mode the URL and token fields stay.
 */
import { act } from "react";
import { expect, it, vi } from "vitest";
import type {
  AppSettings,
  ForgejoConnectionStatus,
  ForgejoGatewayView,
  ForgejoSettingsPatch,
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
  CONNECTION_LOST,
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
    patch: ForgejoSettingsPatch,
    options?: GatewayCheckOptions,
  ) => void;
  onTest?: (options?: GatewayCheckOptions) => void;
  gatewayCheck?: LoadState<ForgejoGatewayView>;
  status?: ForgejoConnectionStatus | null;
}

function page(forgejo: Partial<AppSettings["forgejo"]>, handlers: Handlers) {
  const settings: AppSettings = {
    ...settingsFixture,
    forgejo: { ...settingsFixture.forgejo, ...forgejo },
  };
  return (
    <SettingsPage
      section="forgejo"
      settings={settings}
      gatewayChecks={{
        ...idleGatewayStatus(),
        forgejo: handlers.gatewayCheck ?? idle(),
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
      forgejoStatus={handlers.status ?? null}
    />
  );
}

let view: Mounted;

function renderForgejo(
  forgejo: Partial<AppSettings["forgejo"]>,
  handlers: Handlers = {},
): string {
  view = mount(page(forgejo, handlers));
  return text();
}

const text = () => view.container.textContent?.replace(/\s+/g, " ") ?? "";
const buttonNamed = (label: string) =>
  [...view.container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
const passwordInputs = () =>
  view.container.querySelectorAll('input[type="password"]');
const urlInputs = () => view.container.querySelectorAll('input[type="url"]');

const URL = "https://git.example.com";
const ALICE: ForgejoGatewayView = { state: "connected", login: "alice" };
const learned = {
  credentialStore: "gateway",
  baseUrl: URL,
  baseUrlFrom: "gateway",
} as const;

const INTRO =
  "The Forgejo agent tools and worktree pull-request/CI integration work on your gateway's Forgejo instance, with the access token kept on your gateway. Repositories whose origin remote host matches that instance resolve to this provider. Add, replace or remove the token on your gateway's page.";

it("client mode: no URL or token field in any state, and each instance line exactly", () => {
  const cases: [Partial<AppSettings["forgejo"]>, Handlers, string][] = [
    [learned, {}, `Forgejo instance on your gateway: ${URL}`],
    [
      { ...learned, baseUrl: "" },
      {},
      "Your gateway has no Forgejo instance configured.",
    ],
    [
      { credentialStore: "gateway", baseUrl: URL, baseUrlFrom: "local" },
      {},
      `Forgejo instance: ${URL}, saved on this machine. Your gateway has not named its instance yet.`,
    ],
    [
      { credentialStore: "gateway", baseUrl: "", baseUrlFrom: "local" },
      {},
      "Your gateway has not named its Forgejo instance yet.",
    ],
    [
      learned,
      { gatewayCheck: failFrom(beginLoad(ready(ALICE)), CONNECTION_LOST) },
      `Forgejo instance on your gateway: ${URL}`,
    ],
    [
      { credentialStore: "gateway", baseUrl: URL, baseUrlFrom: "local" },
      { gatewayCheck: ready({ state: "outdated" }) },
      `Forgejo instance: ${URL}, saved on this machine. Your gateway has not named its instance yet.`,
    ],
  ];
  for (const [forgejo, handlers, line] of cases) {
    const shown = renderForgejo(forgejo, handlers);
    expect(urlInputs()).toHaveLength(0);
    expect(passwordInputs()).toHaveLength(0);
    expect(shown).not.toContain("Instance base URL");
    expect(shown).toContain(INTRO);
    expect(shown).toContain(line);
    expect(shown).not.toContain("DATA_DIR/settings/forgejo.json");
    if (forgejo.baseUrl)
      expect(
        [...view.container.querySelectorAll("strong")].map(
          (s) => s.textContent,
        ),
      ).toContain(URL);
  }
});

it("client mode: one gateway check on open, also with the toggle off", () => {
  for (const enabled of [true, false]) {
    const onTest = vi.fn();
    renderForgejo({ ...learned, enabled }, { onTest });
    expect(onTest.mock.calls).toEqual([[{ gatewayCheck: true }]]);
    expect(text()).toContain("Checking your gateway…");
  }
});

it("client mode: each status line exactly, the login in bold", () => {
  for (const [gateway, line] of [
    [ALICE, "Access token on your gateway: works, owned by alice."],
    [{ state: "connected" }, "Access token on your gateway: works."],
    [
      { state: "absent" },
      "No access token on your gateway. Add one on your gateway's page.",
    ],
    [
      { state: "problem", problem: "rejected", login: "alice" },
      "Forgejo no longer accepts the access token on your gateway (owned by alice). Replace it on your gateway's page.",
    ],
    [
      { state: "problem", problem: "rejected" },
      "Forgejo no longer accepts the access token on your gateway. Replace it on your gateway's page.",
    ],
    [
      { state: "problem", problem: "reconnect" },
      "The access token on your gateway does not fit its Forgejo instance. Enter it again on your gateway's page.",
    ],
    [{ state: "off" }, "Your gateway does not serve Forgejo."],
    [
      { state: "outdated" },
      "Your gateway is too old to report its Forgejo token here. See your gateway's page.",
    ],
  ] as const satisfies readonly (readonly [ForgejoGatewayView, string])[]) {
    const shown = renderForgejo(learned, { gatewayCheck: ready(gateway) });
    expect(shown).toContain(line);
    expect(shown).not.toContain("Checking your gateway…");
    const bold = [...view.container.querySelectorAll("strong")].map(
      (s) => s.textContent,
    );
    if ("login" in gateway) expect(bold).toContain("alice");
    else expect(bold).not.toContain("alice");
  }
});

it("client mode: Save and test sends no base URL or token and is a check; no Test saved settings", async () => {
  const saved: [ForgejoSettingsPatch, GatewayCheckOptions | undefined][] = [];
  renderForgejo(
    { ...learned, tokenConfigured: true },
    {
      onSaveAndTest: (patch, options) => saved.push([patch, options]),
      gatewayCheck: ready(ALICE),
    },
  );
  expect(buttonNamed("Test saved settings")).toBeUndefined();
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([
    [{ enabled: true, defaultOwner: "example" }, { gatewayCheck: true }],
  ]);
  expect("baseUrl" in saved[0]![0]).toBe(false);
});

it("client mode: the test banner shows only while the gateway is too old", () => {
  const status: ForgejoConnectionStatus = {
    ok: true,
    checkedAt: 1,
    message: "Authenticated as alice.",
  };
  expect(
    renderForgejo(learned, { gatewayCheck: ready(ALICE), status }),
  ).not.toContain("Authenticated as alice.");
  expect(
    renderForgejo(learned, {
      gatewayCheck: ready({ state: "outdated" }),
      status,
    }),
  ).toContain("Authenticated as alice.");
});

it("client mode lifecycle: a failed re-check keeps the line beside the Forgejo reason; Check again is busy while pending", async () => {
  const onTest = vi.fn();
  renderForgejo(learned, { onTest, gatewayCheck: beginLoad(ready(ALICE)) });
  expect(text()).toContain("Access token on your gateway: works, owned by");
  expect(buttonNamed("Check again")!.disabled).toBe(true);
  view.render(
    page(learned, {
      onTest,
      gatewayCheck: failFrom(beginLoad(ready(ALICE)), "unreachable"),
    }),
  );
  expect(text()).toContain(
    "Could not check your gateway: your Forgejo instance could not be reached.",
  );
  expect(text()).toContain("Access token on your gateway: works, owned by");
  view.render(
    page(learned, { onTest, gatewayCheck: failFrom(idle(), "not_served") }),
  );
  expect(text()).toContain(
    "Could not check your gateway: your gateway does not serve Forgejo.",
  );
  const again = buttonNamed("Check again")!;
  expect(again.disabled).toBe(false);
  onTest.mockClear();
  await act(async () => again.click());
  expect(onTest).toHaveBeenCalledWith({ gatewayCheck: true });
});

it("server mode: the URL and token fields, the local storage text and Test saved settings stay, with no gateway check", async () => {
  const onTest = vi.fn();
  const saved: ForgejoSettingsPatch[] = [];
  const text = renderForgejo(
    { credentialStore: "local" },
    { onTest, onSaveAndTest: (patch) => saved.push(patch) },
  );
  expect(passwordInputs()).toHaveLength(1);
  expect(urlInputs()).toHaveLength(1);
  expect(text).toContain("Instance base URL");
  expect(text).toContain("DATA_DIR/settings/forgejo.json");
  expect(text).toContain("Moving to another host clears the saved token.");
  expect(text).not.toContain("credential gateway");
  expect(text).not.toContain("Checking your gateway…");
  expect(onTest).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Test saved settings")!.click());
  expect(onTest.mock.calls).toEqual([[]]);
  await act(async () => buttonNamed("Save and test")!.click());
  expect(saved).toEqual([
    { enabled: true, baseUrl: URL, defaultOwner: "example" },
  ]);
});
