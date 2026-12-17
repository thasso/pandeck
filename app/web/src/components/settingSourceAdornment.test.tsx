// @vitest-environment jsdom
/**
 * Task-1652 PR3: the source adornment under a setting row, the offline note
 * and About's Replace, rendered as the user sees them. Copy is the user's
 * (S1-S14, C1-C9) and asserted verbatim.
 */
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { SettingValueSource } from "@assistant/shared";
import { mount } from "../test/mount.tsx";
import {
  GatewayOfflineNote,
  SettingSourceAdornment,
  SettingSourceContext,
  type SettingSourceContextValue,
} from "./SettingSourceAdornment.tsx";
import { AboutSettingsSection } from "./AboutSettingsSection.tsx";
import { ModelsSection } from "./SettingsPage.tsx";
import {
  settingsFixture,
  settingsModels,
} from "../../component-preview/fixtures/settings.ts";
import type {
  GatewayReplaceOutcome,
  SettingOverrideAction,
} from "../lib/settingSources.ts";

const SLOT = [
  "sessionNaming.provider",
  "sessionNaming.modelId",
  "sessionNaming.thinkingLevel",
  "sessionNaming.credentialProfileId",
];

function context(
  sources: Record<string, SettingValueSource>,
  extra: Partial<SettingSourceContextValue> = {},
): SettingSourceContextValue {
  return {
    sources,
    gatewayValues: {},
    actions: {},
    onOverride: vi.fn(),
    onUseGateway: vi.fn(),
    claim: vi.fn(() => () => {}),
    ...extra,
  };
}

function renderRow(
  value: SettingSourceContextValue | null,
  paths: string[],
  models?: { provider: string; id: string; name: string }[],
) {
  return mount(
    <SettingSourceContext.Provider value={value}>
      <SettingSourceAdornment paths={paths} {...(models ? { models } : {})} />
    </SettingSourceContext.Provider>,
  );
}

function button(container: ParentNode, name: string) {
  return [...container.querySelectorAll("button")].find(
    (element) => element.textContent === name,
  );
}

describe("SettingSourceAdornment", () => {
  it("renders nothing in local mode", () => {
    const view = renderRow(null, ["sessionNaming.enabled"]);
    expect(view.container.innerHTML).toBe("");
  });

  it("renders nothing for a path the projection does not describe", () => {
    const view = renderRow(context({}), ["sessionNaming.enabled"]);
    expect(view.container.innerHTML).toBe("");
  });

  it("labels a shared value Gateway and offers to keep it on this box", () => {
    const value = context({ "sessionNaming.enabled": "gateway" });
    const view = renderRow(value, ["sessionNaming.enabled"]);
    expect(view.container.textContent).toContain("Gateway");
    act(() => button(view.container, "Only on this box")!.click());
    expect(value.onOverride).toHaveBeenCalledWith(["sessionNaming.enabled"]);
    expect(value.claim).toHaveBeenCalledWith(
      "setting-override:sessionNaming.enabled",
    );
  });

  it("labels a default shared value Gateway too", () => {
    const view = renderRow(context({ "sessionNaming.enabled": "default" }), [
      "sessionNaming.enabled",
    ]);
    expect(view.container.textContent).toContain("Gateway");
    expect(button(view.container, "Only on this box")).toBeDefined();
  });

  it("labels an overridden value This box only, with the gateway's value", () => {
    const value = context(
      { "sessionNaming.enabled": "box" },
      { gatewayValues: { "sessionNaming.enabled": false } },
    );
    const view = renderRow(value, ["sessionNaming.enabled"]);
    expect(view.container.textContent).toContain("This box only");
    expect(view.container.textContent).toContain("Gateway value: Off");
    act(() => button(view.container, "Use gateway value")!.click());
    expect(value.onUseGateway).toHaveBeenCalledWith(["sessionNaming.enabled"]);
  });

  it("labels a box setting Per box with no action", () => {
    const view = renderRow(context({ projectsRoot: "box" }), ["projectsRoot"]);
    expect(view.container.textContent).toBe("Per box");
    expect(view.container.querySelector("button")).toBeNull();
  });

  it("gives a json row no gateway value", () => {
    const view = renderRow(
      context(
        { "speechToText.vocabulary": "box" },
        { gatewayValues: { "speechToText.vocabulary": [] } },
      ),
      ["speechToText.vocabulary"],
    );
    expect(view.container.textContent).toContain("This box only");
    expect(view.container.textContent).not.toContain("Gateway value");
  });

  it("treats a model slot as one unit", () => {
    const value = context(
      {
        "sessionNaming.provider": "box",
        "sessionNaming.modelId": "box",
        "sessionNaming.thinkingLevel": "box",
        "sessionNaming.credentialProfileId": "box",
      },
      {
        gatewayValues: {
          "sessionNaming.provider": "anthropic",
          "sessionNaming.modelId": "claude-x",
          "sessionNaming.thinkingLevel": "low",
          "sessionNaming.credentialProfileId": "",
        },
      },
    );
    const view = renderRow(value, SLOT, [
      { provider: "anthropic", id: "claude-x", name: "Claude X" },
    ]);
    expect(view.container.querySelectorAll("[data-setting-path]")).toHaveLength(
      1,
    );
    expect(view.container.textContent).toContain("Gateway value: Claude X");
    act(() => button(view.container, "Use gateway value")!.click());
    expect(value.onUseGateway).toHaveBeenCalledWith(SLOT);
  });

  it("stays busy while its request is unanswered, then shows its refusal", () => {
    const action: SettingOverrideAction = { requestId: "r1", busy: true };
    const view = renderRow(
      context(
        { "sessionNaming.enabled": "gateway" },
        { actions: { "sessionNaming.enabled": action } },
      ),
      ["sessionNaming.enabled"],
    );
    const control = button(view.container, "Only on this box")!;
    expect(control.disabled).toBe(true);
    expect(control.getAttribute("aria-busy")).toBe("true");

    view.render(
      <SettingSourceContext.Provider
        value={context(
          { "sessionNaming.enabled": "gateway" },
          {
            actions: {
              "sessionNaming.enabled": {
                requestId: "r1",
                busy: false,
                error: "Failed to save settings",
              },
            },
          },
        )}
      >
        <SettingSourceAdornment paths={["sessionNaming.enabled"]} />
      </SettingSourceContext.Provider>,
    );
    expect(button(view.container, "Only on this box")!.disabled).toBe(false);
    expect(view.container.textContent).toContain("Failed to save settings");
  });

  it("withdraws its claim when it leaves the page", () => {
    const release = vi.fn();
    const view = renderRow(
      context(
        { "sessionNaming.enabled": "gateway" },
        { claim: vi.fn(() => release) },
      ),
      ["sessionNaming.enabled"],
    );
    act(() => view.root.unmount());
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("the model list as one unit (A1, F008)", () => {
  const LIST = ["models.hidden", "models.order"];

  function renderList(value: SettingSourceContextValue) {
    return mount(
      <SettingSourceContext.Provider value={value}>
        <ModelsSection
          settings={settingsFixture}
          models={settingsModels}
          onUpdate={vi.fn()}
          onRefresh={() => {}}
          refreshing={false}
        />
      </SettingSourceContext.Provider>,
    );
  }

  for (const sources of [
    { "models.hidden": "gateway", "models.order": "box" },
    { "models.hidden": "box", "models.order": "gateway" },
  ] as const)
    it(`partly on this box (${sources["models.hidden"]} hidden) reads S2 and clears both paths`, async () => {
      const value = context(sources);
      const view = renderList(value);
      const adornment = view.container.querySelector<HTMLElement>(
        '[data-setting-path="models.hidden models.order"]',
      )!;
      expect(adornment.textContent).toContain("This box only");
      expect(button(adornment, "Only on this box")).toBeUndefined();
      await act(async () => button(adornment, "Use gateway value")!.click());
      expect(value.onUseGateway).toHaveBeenCalledWith(LIST);
    });

  it("from the gateway reads S1 and keeps both paths", async () => {
    const value = context({
      "models.hidden": "gateway",
      "models.order": "gateway",
    });
    const view = renderList(value);
    const adornment = view.container.querySelector<HTMLElement>(
      '[data-setting-path="models.hidden models.order"]',
    )!;
    await act(async () => button(adornment, "Only on this box")!.click());
    expect(value.onOverride).toHaveBeenCalledWith(LIST);
  });
});

describe("the model windows apart from the model list (main #474)", () => {
  const LIST = ["models.hidden", "models.order"];
  const WINDOWS = "models.compactionWindows";
  const SETTINGS = {
    ...settingsFixture,
    models: {
      hidden: [],
      order: [],
      compactionWindows: { "claude-sdk:claude-sonnet-4-6": 150_000 },
    },
  };

  function renderModels(value: SettingSourceContextValue, onUpdate = vi.fn()) {
    const view = mount(
      <SettingSourceContext.Provider value={value}>
        <ModelsSection
          settings={SETTINGS}
          models={settingsModels}
          onUpdate={onUpdate}
          onRefresh={() => {}}
          refreshing={false}
        />
      </SettingSourceContext.Provider>,
    );
    const at = (paths: string) =>
      view.container.querySelector<HTMLElement>(
        `[data-setting-path="${paths}"]`,
      )!;
    return { view, list: at(LIST.join(" ")), windows: at(WINDOWS) };
  }

  it("windows on the box, list from the gateway: each adornment acts on its own paths", async () => {
    const value = context({
      "models.hidden": "gateway",
      "models.order": "gateway",
      [WINDOWS]: "box",
    });
    const { list, windows } = renderModels(value);
    expect(windows.dataset.settingSource).toBe("box");
    expect(windows.textContent).toContain("This box only");
    expect(list.dataset.settingSource).toBe("gateway");
    await act(async () => button(windows, "Use gateway value")!.click());
    expect(value.onUseGateway).toHaveBeenCalledWith([WINDOWS]);
    await act(async () => button(list, "Only on this box")!.click());
    expect(value.onOverride).toHaveBeenCalledWith(LIST);
  });

  it("list on the box, windows from the gateway: Only on this box names only the windows", async () => {
    const value = context({
      "models.hidden": "box",
      "models.order": "box",
      [WINDOWS]: "gateway",
    });
    const { list, windows } = renderModels(value);
    expect(list.dataset.settingSource).toBe("box");
    expect(windows.dataset.settingSource).toBe("gateway");
    await act(async () => button(windows, "Only on this box")!.click());
    expect(value.onOverride).toHaveBeenCalledWith([WINDOWS]);
    expect(value.onUseGateway).not.toHaveBeenCalled();
  });

  it("a hide states the windows as they are, and a window edit states the list as it is", () => {
    const onUpdate = vi.fn();
    const { view } = renderModels(
      context({
        "models.hidden": "gateway",
        "models.order": "gateway",
        [WINDOWS]: "box",
      }),
      onUpdate,
    );
    act(() =>
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Hide model"]')!
        .click(),
    );
    expect(onUpdate.mock.calls[0]![0].models.compactionWindows).toEqual(
      SETTINGS.models.compactionWindows,
    );
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label^="Default compaction window for GPT-5.4:"]',
        )!
        .click(),
    );
    act(() =>
      [...document.querySelectorAll("button")]
        .find((element) => element.textContent === "Apply")!
        .click(),
    );
    const edit = onUpdate.mock.calls[1]![0].models;
    expect(edit.hidden).toEqual(SETTINGS.models.hidden);
    expect(edit.order).toEqual(SETTINGS.models.order);
    expect(Object.keys(edit.compactionWindows).sort()).toEqual([
      "claude-sdk:claude-sonnet-4-6",
      "openai-codex:gpt-5.4",
    ]);
  });
});

describe("GatewayOfflineNote", () => {
  const sources = { "sessionNaming.enabled": "gateway" } as const;

  it("says the gateway is unreachable and when its settings arrived", () => {
    const view = mount(
      <GatewayOfflineNote
        projection={{
          sharedSettings: {
            state: "offline",
            receivedAt: "2026-12-16T08:00:00.000Z",
          },
          settingSources: sources,
        }}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toMatch(
      /^Can't reach your gateway\. Showing the settings it last sent \(.+\)\. Shared settings can't be changed until it's back; settings only on this box still can\.$/,
    );
  });

  it("S7b (F014): the server's projection after a failed first cache write names no time", () => {
    // Exactly what `gatewaySettingsMirror.test.ts` proves a cold box whose
    // first cache write failed projects once its gateway disconnects.
    const view = mount(
      <GatewayOfflineNote
        projection={{
          sharedSettings: { state: "offline" },
          settingSources: { "profile.displayName": "gateway" },
        }}
      />,
    );
    expect(view.container.textContent).toBe(
      "Can't reach your gateway. Showing the settings it last sent. Shared settings can't be changed until it's back; settings only on this box still can.",
    );
    expect(view.container.querySelector('[role="note"]')).not.toBeNull();
  });

  it("says nothing while the gateway is live or too old, with or without a time", () => {
    for (const sharedSettings of [
      { state: "live" as const },
      { state: "unsupported" as const },
    ]) {
      const view = mount(
        <GatewayOfflineNote
          projection={{ sharedSettings, settingSources: sources }}
        />,
      );
      expect(view.container.innerHTML).toBe("");
    }
  });

  it("says nothing while the gateway is live", () => {
    const view = mount(
      <GatewayOfflineNote
        projection={{
          sharedSettings: {
            state: "live",
            receivedAt: "2026-12-16T08:00:00.000Z",
          },
          settingSources: sources,
        }}
      />,
    );
    expect(view.container.innerHTML).toBe("");
  });

  it("says nothing on a box not following the gateway", () => {
    const view = mount(
      <GatewayOfflineNote
        projection={{ sharedSettings: { state: "offline" } }}
      />,
    );
    expect(view.container.innerHTML).toBe("");
  });
});

describe("About: Gateway settings", () => {
  const REPLACE = "Replace gateway settings with this box's";

  it("has no gateway card on a box without a gateway", () => {
    const view = mount(<AboutSettingsSection serverBuild={null} />);
    expect(view.container.textContent).not.toContain("Gateway settings");
  });

  it("says a gateway too old to hold settings", () => {
    const view = mount(
      <AboutSettingsSection
        serverBuild={null}
        sharedSettings={{ state: "unsupported" }}
        onReplace={vi.fn()}
      />,
    );
    expect(view.container.textContent).toContain("Gateway settings");
    expect(view.container.textContent).toContain(
      "Your gateway can't hold settings yet, so this box uses its own.",
    );
    expect(button(view.container, REPLACE)).toBeUndefined();
  });

  it("cannot replace while the gateway is offline", () => {
    const view = mount(
      <AboutSettingsSection
        serverBuild={null}
        sharedSettings={{ state: "offline" }}
        onReplace={vi.fn()}
      />,
    );
    expect(button(view.container, REPLACE)!.disabled).toBe(true);
    expect(view.container.textContent).toContain(
      "Your gateway is offline, so its settings can't be replaced now. Try again when it's back.",
    );
  });

  function openReplace() {
    let answer: ((outcome: GatewayReplaceOutcome) => void) | undefined;
    const onReplace = vi.fn(
      (onOutcome: (outcome: GatewayReplaceOutcome) => void) => {
        answer = onOutcome;
      },
    );
    const release = vi.fn();
    const claim = vi.fn(() => release);
    const view = mount(
      <AboutSettingsSection
        serverBuild={null}
        sharedSettings={{ state: "live" }}
        onReplace={onReplace}
        claim={claim}
      />,
    );
    act(() => button(view.container, REPLACE)!.click());
    return {
      view,
      onReplace,
      claim,
      release,
      answer: (outcome: GatewayReplaceOutcome) => act(() => answer!(outcome)),
    };
  }

  it("asks first, in the app's own dialog", () => {
    const { onReplace, claim } = openReplace();
    expect(document.body.textContent).toContain(
      "Every box connected to your gateway will use the settings saved on this box, from before it followed the gateway. Settings set only on a box stay as they are.",
    );
    expect(onReplace).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledWith("gateway-settings-replace");
  });

  it("stays busy until the answer, then closes when replaced", () => {
    const { onReplace, release, answer } = openReplace();
    act(() => button(document.body, "Replace")!.click());
    expect(onReplace).toHaveBeenCalledTimes(1);
    expect(button(document.body, "Replace")!.getAttribute("aria-busy")).toBe(
      "true",
    );
    answer({ type: "replaced" });
    expect(button(document.body, "Replace")).toBeUndefined();
    expect(release).toHaveBeenCalled();
  });

  it("keeps a refusal in the dialog", () => {
    const { answer } = openReplace();
    act(() => button(document.body, "Replace")!.click());
    answer({
      type: "failed",
      message: "Your gateway couldn't replace its settings. Try again later.",
    });
    const confirm = button(document.body, "Replace")!;
    expect(confirm.getAttribute("aria-busy")).toBeNull();
    expect(document.body.textContent).toContain(
      "Your gateway couldn't replace its settings. Try again later.",
    );
  });

  it("only stops being busy when the connection dropped first", () => {
    const { answer } = openReplace();
    act(() => button(document.body, "Replace")!.click());
    answer({ type: "unknown" });
    const confirm = button(document.body, "Replace")!;
    expect(confirm.getAttribute("aria-busy")).toBeNull();
  });
});
