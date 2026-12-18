// @vitest-environment jsdom
/**
 * Task-1652 PR3 AC9 coverage: in gateway client mode every row that renders a
 * writable `shared` or `box` registry value — generic or hand-built — shows
 * where its value comes from. Each Settings section is mounted with a
 * projection naming a source for every such path, and the adornments it
 * renders must cover the registry's paths, minus the exemptions below, each
 * with its reason. A new hand-built row without an adornment fails here.
 */
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AppSettings,
  SettingValueSource,
  SpeechToTextStatus,
} from "@assistant/shared";
import {
  SETTINGS_REGISTRY,
  SETTINGS_SECTION_IDS,
} from "@assistant/shared/settingsRegistry";
import { mount, type Mounted } from "../test/mount.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { ready } from "../lib/loadState.ts";
import { idleGatewayStatus } from "../lib/gatewayStatus.ts";
import type { SettingSourceProjection } from "../lib/settingSources.ts";
import {
  settingsFixture,
  settingsMemory,
  settingsModels,
  settingsPrefs,
  settingsProfiles,
  settingsSkills,
} from "../../component-preview/fixtures/settings.ts";

/**
 * Value paths no row adorns, and why. Keep this short: every entry is a
 * setting whose source the user cannot see on the page.
 */
const EXEMPT: Readonly<Record<string, string>> = {};

const noop = () => {};

/** Every path the projection describes: writable shared and box values. */
const VALUE_PATHS = SETTINGS_REGISTRY.filter(
  (descriptor) =>
    descriptor.access === "value" &&
    (descriptor.scope === "shared" || descriptor.scope === "box"),
);

const SOURCES: Record<string, SettingValueSource> = Object.fromEntries(
  VALUE_PATHS.map((descriptor) => [
    descriptor.path,
    descriptor.scope === "box" ? "box" : "gateway",
  ]),
);

/**
 * Settings that reveal every conditional row: each feature that gates a
 * group of fields is on.
 */
const SETTINGS: AppSettings = {
  ...settingsFixture,
};

/** A voice host offering more than one model, so its model pickers render. */
const SPEECH: SpeechToTextStatus = {
  configured: true,
  modelId: "parakeet",
  availableModelIds: ["parakeet", "whisper"],
  maxUtteranceSeconds: 120,
  conversation: { configured: true, availableModelIds: ["a", "b"] },
  tts: { configured: true, availableVoices: [] },
};

let view: Mounted | undefined;
afterEach(() => {
  if (view) act(() => view!.root.unmount());
  view = undefined;
  vi.unstubAllGlobals();
});

const FOLLOWING: SettingSourceProjection = {
  sharedSettings: { state: "live" },
  settingSources: SOURCES,
  gatewayValues: {},
};

function adornedPaths(
  section: (typeof SETTINGS_SECTION_IDS)[number],
  projection: SettingSourceProjection = FOLLOWING,
) {
  view = mount(
    <SettingsPage
      section={section}
      settings={SETTINGS}
      settingSources={projection}
      gatewayChecks={idleGatewayStatus()}
      prefs={settingsPrefs}
      models={settingsModels}
      accountModels={settingsModels}
      credentialProfiles={settingsProfiles}
      projects={[]}
      memory={settingsMemory}
      skills={ready(settingsSkills)}
      agents={ready({ ...settingsSkills, entries: [] })}
      serverBuild={null}
      speechToText={SPEECH}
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
      onSaveAndTestForgejo={noop}
      onTestForgejo={noop}
      forgejoStatus={null}
    />,
  );
  // Collapsed disclosures ("Advanced") mount their rows only when open.
  for (const trigger of view.container.querySelectorAll<HTMLElement>(
    '[data-slot="accordion-trigger"][aria-expanded="false"]',
  ))
    act(() => trigger.click());
  const found = [
    ...view.container.querySelectorAll<HTMLElement>("[data-setting-path]"),
  ].flatMap((element) => element.dataset.settingPath!.split(" "));
  act(() => view!.root.unmount());
  view = undefined;
  return found;
}

it("adorns every writable shared and box value row on every section", () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  const missing: string[] = [];
  const twice: string[] = [];
  for (const section of SETTINGS_SECTION_IDS) {
    const found = adornedPaths(section);
    const expected = VALUE_PATHS.filter(
      (descriptor) =>
        descriptor.section === section && !(descriptor.path in EXEMPT),
    ).map((descriptor) => descriptor.path);
    for (const path of expected)
      if (!found.includes(path)) missing.push(`${section}: ${path}`);
    for (const path of new Set(found))
      if (found.filter((other) => other === path).length > 1)
        twice.push(`${section}: ${path}`);
  }
  expect(missing).toEqual([]);
  expect(twice).toEqual([]);
});

it("adorns nothing on a box that does not follow a gateway profile", () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  for (const section of SETTINGS_SECTION_IDS) {
    expect(adornedPaths(section, {})).toEqual([]);
    // Connected to a gateway that holds no profile for it yet: no sources.
    expect(
      adornedPaths(section, { sharedSettings: { state: "unsupported" } }),
    ).toEqual([]);
  }
});

it("keeps every exemption a real, adornable registry path", () => {
  for (const path of Object.keys(EXEMPT))
    expect(VALUE_PATHS.map((descriptor) => descriptor.path)).toContain(path);
});
