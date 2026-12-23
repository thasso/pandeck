// @vitest-environment jsdom
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import {
  CLEAR_UNFINISHED_LOGIN_LABEL,
  loginStuckText,
  modelKey,
  type AppSettings,
  type CredentialProfileSummary,
  type SettingsWrite,
  type GithubGatewayPatView,
  type ModelOption,
} from "@assistant/shared";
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
import { mount } from "../test/mount.tsx";
import {
  CredentialProfileCard,
  credentialProfilesForProvider,
  ModelsSection,
  SettingsPage,
  VoiceSection,
} from "./SettingsPage.tsx";
import {
  settingsAgents,
  settingsFixture,
  settingsMemory,
  settingsPrefs,
  settingsSkills,
} from "../../component-preview/fixtures/settings.ts";

const profiles = [
  {
    id: "claude-default",
    name: "Claude",
    health: { state: "unknown", since: null },
    provider: "claude",
    enabled: true,
    enterprise: false,
    status: "ready",
  },
  {
    id: "default",
    name: "OpenAI",
    health: { state: "unknown", since: null },
    provider: "openai-codex",
    enabled: true,
    enterprise: false,
    status: "ready",
  },
  {
    id: "openai-work",
    name: "OpenAI work",
    health: { state: "needs-login", since: null },
    provider: "openai-codex",
    enabled: true,
    enterprise: false,
    status: "disconnected",
  },
] as CredentialProfileSummary[];

test("PA working directory shows the server default and saves on blur", async () => {
  const onWrite = vi.fn();
  const view = mount(
    <SettingsPage
      {...({
        section: "personal-assistant",
        models: [],
        accountModels: [],
        credentialProfiles: [],
        projects: [],
        settings: settingsFixture,
        onWrite,
      } as unknown as Parameters<typeof SettingsPage>[0])}
    />,
  );
  try {
    const input = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Personal Assistant working directory"]',
    )!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(
      settingsFixture.permanentAssistant.defaultWorkingDirectory,
    );
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "/tmp/errands");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onWrite).not.toHaveBeenCalled();
    await act(async () =>
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
    );
    expect(onWrite).toHaveBeenCalledWith([
      { path: "permanentAssistant.workingDirectory", value: "/tmp/errands" },
    ]);
  } finally {
    act(() => view.root.unmount());
  }
});

describe("credential profile settings", () => {
  test("shows limited-until on the account card without a reconnect warning", () => {
    const html = renderToStaticMarkup(
      <CredentialProfileCard
        profile={{
          ...profiles[0]!,
          health: {
            state: "limited",
            since: Date.now(),
            until: Date.now() + 60_000,
            model: "opus",
          },
        }}
        providerLabel="Claude"
        connectionLabel="Connect"
        onToggle={() => {}}
        onToggleEnterprise={() => {}}
        onPriority={() => {}}
        onConnect={() => {}}
      />,
    );
    expect(html).toContain("Limited until ");
    expect(html).toContain("for opus");
    expect(html).not.toContain("Needs login");
  });
  test("shows needs-login and its app-owned reason beside setup status", () => {
    const html = renderToStaticMarkup(
      <CredentialProfileCard
        profile={{
          ...profiles[0]!,
          health: {
            state: "needs-login",
            since: 1,
            reason: "Reconnect this account.",
          },
        }}
        providerLabel="Claude"
        connectionLabel="Reconnect"
        onToggle={() => {}}
        onToggleEnterprise={() => {}}
        onPriority={() => {}}
        onConnect={() => {}}
      />,
    );
    expect(html).toContain("Needs login");
    expect(html).toContain("Reconnect this account.");
    expect(html).toContain("ready");
  });
  test("keeps Claude and OpenAI profile pages isolated", () => {
    expect(
      credentialProfilesForProvider(profiles, "claude").map(
        (profile) => profile.id,
      ),
    ).toEqual(["claude-default"]);
    expect(
      credentialProfilesForProvider(profiles, "openai-codex").map(
        (profile) => profile.id,
      ),
    ).toEqual(["default", "openai-work"]);
  });

  test("keeps rename and delete as icon-only top actions and gives reconnect an icon", () => {
    const profile = {
      ...profiles[0]!,
      id: "claude-private",
      name: "Claude private",
    };
    const html = renderToStaticMarkup(
      createElement(CredentialProfileCard, {
        profile,
        providerLabel: "Claude",
        connectionLabel: "Reconnect",
        onToggle: () => {},
        onToggleEnterprise: () => {},
        onPriority: () => {},
        onConnect: () => {},
        onRename: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain('aria-label="Rename Claude private"');
    expect(html).toContain('aria-label="Delete Claude private"');
    expect(html).not.toContain(">Rename<");
    expect(html).not.toContain(">Delete<");
    expect(html).toMatch(
      /<svg[^>]*>[\s\S]*?<\/svg><span class="truncate">Reconnect<\/span>/,
    );
    expect(html.indexOf('aria-label="Rename Claude private"')).toBeLessThan(
      html.indexOf('role="switch"'),
    );
  });
});

/**
 * Settings is an END-USER surface (`components/CLAUDE.md`), so its pending
 * states say what is happening in plain words and get their motion from
 * `common/load.tsx` — no hand-rolled spinner, no protocol or token diagnostics
 * leaking into the flow (`app/web/docs/loading-states.md`, Task-361 Phase 3d).
 */

const profile = (
  status: CredentialProfileSummary["status"],
): CredentialProfileSummary => ({
  id: "claude-default",
  name: "Claude personal",
  provider: "claude",
  enabled: true,
  enterprise: false,
  status,
  health: { state: "unknown", since: null },
  createdAt: 0,
  updatedAt: 0,
});

function card(status: CredentialProfileSummary["status"]): string {
  return renderToStaticMarkup(
    <CredentialProfileCard
      profile={profile(status)}
      providerLabel="Claude"
      connectionLabel={status === "connecting" ? "Continue login" : "Connect"}
      onToggle={() => {}}
      onToggleEnterprise={() => {}}
      onPriority={() => {}}
      onConnect={() => {}}
    />,
  );
}

describe("credential profile connection state", () => {
  it("spins the shared glyph while a profile is connecting", () => {
    const html = card("connecting");
    expect(html).toContain("motion-safe:animate-spin");
    expect(html).toContain("Continue login");
  });

  it("shows a still refresh icon when nothing is in flight", () => {
    const html = card("ready");
    expect(html).not.toContain("animate-spin");
    expect(html).toContain("Connect");
  });
});

function modelsSection(refreshing: boolean): string {
  return renderToStaticMarkup(
    <ModelsSection
      models={[]}
      settings={
        {
          models: { hidden: [], order: [], compactionWindows: {} },
        } as unknown as AppSettings
      }
      onWrite={() => {}}
      onRefresh={() => {}}
      refreshing={refreshing}
    />,
  );
}

describe("model refresh state", () => {
  /**
   * A refresh that found nothing new answers with a list identical to the one
   * already on screen, so the spinner is the ONLY thing distinguishing a
   * working button from a dead one.
   */
  it("spins and disables the button while a refresh is out", () => {
    const html = modelsSection(true);
    expect(html).toContain("motion-safe:animate-spin");
    expect(html).toContain('aria-busy="true"');
    // The attribute, not the `disabled:` utility classes the button always has.
    expect(html).toContain('disabled=""');
  });

  it("is idle and clickable when no refresh is in flight", () => {
    const html = modelsSection(false);
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain('disabled=""');
    expect(html).toContain("Refresh");
  });
});

/**
 * The drag gesture itself is covered by `hooks/usePointerReorder.test.tsx`.
 * This is the join between it and the settings surface: the working copy
 * `ModelsSection` keeps while a finger is down, and the resync effect that
 * replaces that copy whenever the PERSISTED order changes. The two meet when a
 * settings echo lands mid-drag, which no test of either half alone can reach.
 */

const models: ModelOption[] = ["a", "b", "c"].map((id) => ({
  provider: "p",
  id,
  name: `Model ${id.toUpperCase()}`,
  reasoning: false,
  contextWindow: 1000,
}));

const settingsWith = (order: string[]): AppSettings =>
  ({
    models: { order, hidden: [], compactionWindows: {} },
  }) as unknown as AppSettings;

const ROW_PITCH = 30;

/** The boxes a browser would have measured; jsdom lays nothing out. */
function stubRows(list: Element) {
  for (const row of Array.from(list.children))
    row.getBoundingClientRect = function (this: Element) {
      const index = Array.from(this.parentElement!.children).indexOf(this);
      return {
        top: index * ROW_PITCH,
        bottom: index * ROW_PITCH + 20,
      } as DOMRect;
    };
}

function pointer(type: string, y: number): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    buttons: 1,
    isPrimary: true,
    clientX: 0,
    clientY: y,
  });
  return event;
}

function render(onWrite: (writes: SettingsWrite[]) => void) {
  const { container, render: draw } = mount();
  const show = (settings: AppSettings) =>
    draw(
      <ModelsSection
        models={models}
        settings={settings}
        onWrite={onWrite}
        onRefresh={() => {}}
        refreshing={false}
      />,
    );
  show(settingsWith(models.map(modelKey)));
  const list = container.querySelector("ul")!;
  stubRows(list);
  return {
    container,
    show,
    list,
    order: () =>
      Array.from(list.querySelectorAll("li button[aria-label^='Reorder']")).map(
        (grip) => grip.getAttribute("aria-label")!.slice(8, 15).trim(),
      ),
    grip: (index: number) =>
      list.querySelectorAll<HTMLButtonElement>("button[aria-label^='Reorder']")[
        index
      ]!,
  };
}

describe("model order settings", () => {
  it("saves the dragged arrangement as the visible order", () => {
    const onWrite = vi.fn();
    const view = render(onWrite);

    act(() => {
      view.grip(0).dispatchEvent(pointer("pointerdown", 5));
    });
    act(() => {
      window.dispatchEvent(pointer("pointermove", 70));
    });
    act(() => {
      window.dispatchEvent(pointer("pointerup", 70));
    });

    // The list unit only: hidden with order, never the compaction windows.
    expect(onWrite).toHaveBeenCalledTimes(1);
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "models.hidden", value: [] },
      { path: "models.order", value: ["p:b", "p:c", "p:a"] },
    ]);
  });

  /**
   * The persisted order changing mid-drag (an echo from another surface, a
   * refresh) resyncs the working copy. That list is the authoritative one, so
   * the release must not save the arrangement the finger was building over it.
   */
  it("drops a drag that a settings change interrupts", () => {
    const onWrite = vi.fn();
    const view = render(onWrite);

    act(() => {
      view.grip(0).dispatchEvent(pointer("pointerdown", 5));
    });
    act(() => {
      window.dispatchEvent(pointer("pointermove", 70));
    });
    expect(view.order()).toEqual(["Model B", "Model C", "Model A"]);

    // The same models, ordered by someone else.
    view.show(settingsWith(["p:c", "p:b", "p:a"]));
    stubRows(view.list);
    expect(view.order()).toEqual(["Model C", "Model B", "Model A"]);

    act(() => {
      window.dispatchEvent(pointer("pointermove", 5));
      window.dispatchEvent(pointer("pointerup", 5));
    });
    expect(view.order()).toEqual(["Model C", "Model B", "Model A"]);
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("announces where a keyboard move put the model", () => {
    const onWrite = vi.fn();
    const view = render(onWrite);

    act(() => {
      view.grip(0).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "models.hidden", value: [] },
      { path: "models.order", value: ["p:b", "p:a", "p:c"] },
    ]);
    expect(view.container.querySelector("[aria-live]")!.textContent).toBe(
      "Model A moved to position 2 of 3",
    );
  });
});

/**
 * U7's login-stuck state (Task-1367 AC12): only a login account the server
 * marks `loginStuck` shows the text, and its Clear takes Connect's place.
 */
const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );

describe("login-stuck accounts", () => {
  const stuck: CredentialProfileSummary = {
    ...profile("ready"),
    loginStuck: true,
  };

  function stuckCard(
    value: CredentialProfileSummary,
    connectionLabel: string,
    handlers: { onConnect?: () => void; onClearLogin?: () => void } = {},
  ) {
    return mount(
      <CredentialProfileCard
        profile={value}
        providerLabel="Claude"
        connectionLabel={connectionLabel}
        onToggle={() => {}}
        onToggleEnterprise={() => {}}
        onPriority={() => {}}
        onConnect={handlers.onConnect ?? (() => {})}
        onClearLogin={handlers.onClearLogin ?? (() => {})}
      />,
    );
  }

  it("shows exactly U7's text with the account's name, and the U7 action in place of Connect", () => {
    const onConnect = vi.fn();
    const onClearLogin = vi.fn();
    const view = stuckCard(stuck, "Reconnect", { onConnect, onClearLogin });
    const text = [...view.container.querySelectorAll("p")].find(
      (node) => node.textContent === loginStuckText("Claude personal"),
    );
    expect(text?.className).toContain("text-xs text-destructive");
    expect(button(view.container, "Reconnect")).toBeUndefined();
    act(() => button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL)!.click());
    expect(onClearLogin).toHaveBeenCalledTimes(1);
    expect(onConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["a login account that is not stuck", profile("ready"), "Reconnect"],
    [
      "an endpoint account, even marked",
      {
        ...profile("ready"),
        id: "openai-compatible",
        provider: "openai-compatible",
        loginStuck: true,
      } as CredentialProfileSummary,
      "Test",
    ],
  ])("leaves %s unchanged", (_case, value, label) => {
    const onConnect = vi.fn();
    const view = stuckCard(value, label, { onConnect });
    expect(view.container.textContent).not.toContain("didn't finish");
    expect(view.container.textContent).not.toContain(
      CLEAR_UNFINISHED_LOGIN_LABEL,
    );
    act(() => button(view.container, label)!.click());
    expect(onConnect).toHaveBeenCalledTimes(1);
  });
});

describe("login-stuck Clear in the accounts section", () => {
  let stuckNow = true;
  let clearAnswer: { status: number; body: unknown } = {
    status: 200,
    body: { ok: true },
  };
  let requests: string[] = [];

  beforeEach(() => {
    stuckNow = true;
    clearAnswer = { status: 200, body: { ok: true } };
    requests = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname;
        requests.push(`${init?.method ?? "GET"} ${path}`);
        if (path.endsWith("/login/clear")) {
          if (clearAnswer.status === 200) stuckNow = false;
          return Response.json(clearAnswer.body, {
            status: clearAnswer.status,
          });
        }
        if (path === "/api/credential-profiles")
          return Response.json({
            profiles: [
              {
                ...profile("ready"),
                ...(stuckNow ? { loginStuck: true } : {}),
              },
            ],
          });
        return Response.json({});
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function section() {
    const view = mount(
      <SettingsPage
        {...({
          section: "claude-sdk",
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: settingsFixture,
          onWrite: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );
    await act(async () => {});
    return view;
  }
  it("calls the Clear helper, then refreshes the accounts", async () => {
    const view = await section();
    expect(view.container.textContent).toContain(
      loginStuckText("Claude personal"),
    );
    requests = [];
    await act(async () =>
      button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL)!.click(),
    );
    await act(async () => {});
    expect(requests).toEqual([
      "POST /api/credential-profiles/claude-default/login/clear",
      "GET /api/credential-profiles",
    ]);
    expect(view.container.textContent).not.toContain("didn't finish");
    expect(button(view.container, "Reconnect")).toBeDefined();
  });

  it("shows a failed Clear on the account's card and keeps the action", async () => {
    clearAnswer = {
      status: 400,
      body: { error: "Clear refused for this account." },
    };
    const view = await section();
    await act(async () =>
      button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL)!.click(),
    );
    await act(async () => {});
    expect(view.container.textContent).toContain(
      "Clear refused for this account.",
    );
    expect(button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL)).toBeDefined();
  });
});

test("a gateway login note replaces Connect with Clear until the gateway stops reporting the login", async () => {
  let running = true;
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname;
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (path.endsWith("/login/clear")) {
        running = false;
        return Response.json({ ok: true });
      }
      if (path === "/api/credential-profiles")
        return Response.json({
          profiles: [
            {
              ...profile("ready"),
              ...(running ? { gatewayLoginRunning: true } : {}),
            },
          ],
        });
      return Response.json({});
    }),
  );
  try {
    const view = mount(
      <SettingsPage
        {...({
          section: "claude-sdk",
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: settingsFixture,
          onWrite: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );
    await act(async () => {});
    const note =
      "A login for Claude personal is still running on the gateway. If you are not signing in to it anywhere else, choose Clear the unfinished login. An account that never finished a login is removed.";
    expect(view.container.textContent).toContain(note);
    expect(view.container.textContent).not.toContain(
      loginStuckText("Claude personal"),
    );
    expect(button(view.container, "Reconnect")).toBeUndefined();
    requests.length = 0;
    await act(async () =>
      button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL)!.click(),
    );
    expect(requests).toEqual([
      "POST /api/credential-profiles/claude-default/login/clear",
      "GET /api/credential-profiles",
    ]);
    expect(view.container.textContent).not.toContain(note);
    expect(
      button(view.container, CLEAR_UNFINISHED_LOGIN_LABEL),
    ).toBeUndefined();
    expect(button(view.container, "Reconnect")).toBeDefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

/**
 * Task-1402 B1: one login dialog for Claude and OpenAI (AC1, AC6, AC8). The
 * dialog is the real one over a fake socket; no login runs.
 */
describe("the login dialog in the accounts section", () => {
  let accounts: CredentialProfileSummary[] = [];
  let requests: string[] = [];
  let sockets: string[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    onmessage: unknown = null;
    onerror: unknown = null;
    onclose: unknown = null;
    constructor(url: string) {
      sockets.push(url);
    }
    send() {}
    close() {}
  }

  const openAi = (
    status: CredentialProfileSummary["status"],
  ): CredentialProfileSummary => ({
    ...profile(status),
    id: "openai-work",
    name: "OpenAI work",
    provider: "openai-codex",
    ...(status === "connecting"
      ? {
          setup: {
            path: "",
            command: "",
            detail: "Use Continue login to see the verification link.",
          },
        }
      : {}),
  });

  beforeEach(() => {
    requests = [];
    sockets = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname;
        requests.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/credential-profiles" && init?.method === "POST") {
          const { name, provider } = JSON.parse(String(init.body)) as {
            name: string;
            provider: CredentialProfileSummary["provider"];
          };
          const created = {
            ...profile("connecting"),
            id: `${provider}-new`,
            name,
            provider,
          };
          accounts = [...accounts, created];
          return Response.json({ profile: created }, { status: 201 });
        }
        if (path === "/api/credential-profiles")
          return Response.json({ profiles: accounts });
        return Response.json({});
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function section(name: "claude-sdk" | "openai") {
    const view = mount(
      <SettingsPage
        {...({
          section: name,
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: settingsFixture,
          onWrite: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );
    await act(async () => {});
    return view;
  }
  const dialog = (name: string) =>
    document.querySelector(`[role="dialog"][aria-label="Connect ${name}"]`);

  test.each([
    ["claude-sdk", profile("disconnected"), "Connect"],
    ["openai", openAi("disconnected"), "Connect"],
    ["openai", openAi("ready"), "Reconnect"],
  ] as const)(
    "AC1: %s's %s opens the one login dialog, starting its login",
    async (name, account, label) => {
      accounts = [account];
      const view = await section(name);
      expect(dialog(account.name)).toBeNull();
      await act(async () => button(view.container, label)!.click());
      expect(dialog(account.name)).not.toBeNull();
      expect(sockets).toHaveLength(1);
      expect(sockets[0]).toContain("/ws/account-login?");
      expect(sockets[0]).toContain(`profileId=${account.id}`);
      expect(sockets[0]).toContain("intent=start");
      // No HTTP login start remains.
      expect(requests.some((r) => r.endsWith("/login"))).toBe(false);
      act(() => view.root.unmount());
    },
  );

  test("AC1/AC6: a connecting OpenAI account offers Continue login, enabled, and shows no inline code", async () => {
    accounts = [openAi("connecting")];
    const view = await section("openai");
    const action = button(view.container, "Continue login")!;
    expect(action.disabled).toBe(false);
    expect(view.container.textContent).not.toContain("Code:");
    await act(async () => action.click());
    expect(dialog("OpenAI work")).not.toBeNull();
    act(() => view.root.unmount());
  });

  test.each([
    ["claude-sdk", "Claude profile", "claude"],
    ["openai", "OpenAI profile", "openai-codex"],
  ] as const)(
    "AC8: adding a %s login account opens the dialog for the returned profile",
    async (name, noun, provider) => {
      accounts = [];
      const view = await section(name);
      const input = view.container.querySelector<HTMLInputElement>(
        `input[aria-label="${noun} name"]`,
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(input, "Fresh account");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(view.container, `Add ${noun}`)!.click());
      await act(async () => {});
      expect(dialog("Fresh account")).not.toBeNull();
      expect(sockets[0]).toContain(`profileId=${provider}-new`);
      expect(sockets[0]).toContain("intent=start");
      act(() => view.root.unmount());
    },
  );
});

describe("Settings → GitHub in client mode (Task-1449, Task-1631)", () => {
  const renderGithub = (
    gatewayCoverage: AppSettings["github"]["gatewayCoverage"],
    gatewayPat: LoadState<GithubGatewayPatView> = idle(),
  ) =>
    renderToStaticMarkup(
      <SettingsPage
        {...({
          section: "github",
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: {
            ...settingsFixture,
            github: {
              ...settingsFixture.github,
              gatewayCoverage,
              credentialStore: gatewayCoverage === null ? "local" : "gateway",
            },
          },
          gatewayChecks: { ...idleGatewayStatus(), github: gatewayPat },
          onWrite: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    )
      .replaceAll("&#x27;", "'")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");

  const INTRO =
    "Agent work on GitHub goes through your gateway: its GitHub sign-in for the repositories it covers, otherwise the personal access token kept on your gateway. Add, replace or remove both on your gateway's page. Exceptions are listed under On this machine.";
  const HELP =
    "Pandeck uses this token only for container image pulls, private package downloads in builds and GitHub repository work by the project tool; the rest goes through your gateway.";
  const OLD_EDGE_HELP =
    "because your gateway is too old to keep a personal access token, for pull-request work, ticket search and the GitHub write tools on repositories its sign-in does not cover";
  const OLD_EDGE_COPY =
    "Pandeck uses this token only for container image pulls, private package downloads in builds and GitHub repository work by the project tool, and, because your gateway is too old to keep a personal access token, for pull-request work, ticket search and the GitHub write tools on repositories its sign-in does not cover; the rest goes through your gateway.";

  test("the intro, the coverage line, both cards, the optional local token and its help", () => {
    const text = renderGithub([
      { owner: "acme", repositories: "all" },
      { owner: "beta", repositories: 2 },
      { owner: "gamma", repositories: 1 },
    ]);
    expect(text).toContain(INTRO);
    expect(text).toContain(
      "Your gateway's GitHub sign-in covers all acme repositories, 2 selected beta repositories and 1 selected gamma repository.",
    );
    expect(text).toContain("On your gateway");
    expect(text).toContain("On this machine");
    expect(text).toContain("Personal access token on this machine (optional)");
    expect(text).toContain(HELP);
    expect(text).not.toContain(OLD_EDGE_HELP);
    expect(text).toContain("Test this machine's token");
    expect(text).not.toContain("Test saved token");
    expect(text).not.toContain("DATA_DIR/settings/github.json");
    // Nothing known yet: the loading row.
    expect(text).toContain("Checking your gateway…");
    expect(renderGithub([])).toContain(
      "No repositories use your gateway's GitHub sign-in.",
    );
  });

  test("each state of the gateway's token, the login in bold", () => {
    for (const [view, line] of [
      [
        { state: "connected", login: "acme-dev" },
        "Personal access token: works, owned by acme-dev .",
      ],
      [
        { state: "absent" },
        "No personal access token on your gateway. Add one on your gateway's page.",
      ],
      [
        { state: "problem", problem: "rejected", login: "acme-dev" },
        "GitHub no longer accepts the personal access token on your gateway (owned by acme-dev). Replace it on your gateway's page.",
      ],
      [
        { state: "problem", problem: "other_user", login: "acme-dev" },
        "The personal access token on your gateway belongs to another GitHub account (acme-dev) than your GitHub sign-in there. Replace or remove it on your gateway's page.",
      ],
      [
        { state: "problem", problem: "identity_unproven", login: "acme-dev" },
        "Your GitHub sign-in on the gateway must be connected again before its personal access token (acme-dev) can be used. Reconnect it on your gateway's page.",
      ],
      [{ state: "off" }, "Your gateway does not take personal access tokens."],
      [
        { state: "outdated", patRoute: true },
        "Your gateway is too old to report its personal access token here. See your gateway's page.",
      ],
    ] as const) {
      const text = renderGithub([], ready(view));
      expect(text).toContain(line);
      expect(text).not.toContain("Checking your gateway…");
      expect(text).toContain(HELP);
    }
    const html = renderToStaticMarkup(
      <SettingsPage
        {...({
          section: "github",
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          settings: {
            ...settingsFixture,
            github: {
              ...settingsFixture.github,
              gatewayCoverage: [],
              credentialStore: "gateway",
            },
          },
          gatewayChecks: {
            ...idleGatewayStatus(),
            github: ready({ state: "connected", login: "acme-dev" }),
          },
          onWrite: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );
    expect(html).toContain("<strong>acme-dev</strong>");
    expect(html).not.toContain("<a ");
  });

  test("an edge too old for the token route: the old-edge help, only then", () => {
    const old = renderGithub([], ready({ state: "outdated", patRoute: false }));
    expect(old).toContain(OLD_EDGE_COPY);
    expect(old).toContain(OLD_EDGE_HELP);
    expect(old).not.toContain(HELP);
  });

  test("a failed re-check keeps the login beside the reason; a re-check shows it refreshing", () => {
    const known = ready({ state: "connected", login: "acme-dev" } as const);
    const failed = renderGithub([], failFrom(beginLoad(known), "unreachable"));
    expect(failed).toContain(
      "Could not check your gateway: GitHub could not be reached.",
    );
    expect(failed).toContain("owned by acme-dev");
    const refreshing = renderGithub([], beginLoad(known));
    expect(refreshing).toContain("owned by acme-dev");
    expect(refreshing).toContain("Refreshing");
    expect(refreshing).not.toContain("Could not check");
  });

  test("server mode is unchanged: the old description, no gateway card or status", () => {
    const server = renderGithub(null);
    expect(server).toContain("DATA_DIR/settings/github.json");
    expect(server).toContain("Test saved token");
    expect(server).not.toContain("On your gateway");
    expect(server).not.toContain("Check again");
    expect(server).not.toContain("gateway");
    expect(server).not.toContain("on this machine (optional)");
  });
});

describe("Settings → GitHub in client mode, mounted (Task-1631)", () => {
  const props = (
    onTestGithub: (options?: GatewayCheckOptions) => void,
    onSaveAndTestGithub: (
      patch: unknown,
      options?: GatewayCheckOptions,
    ) => void,
    credentialStore: "local" | "gateway",
  ) =>
    ({
      section: "github",
      models: [],
      accountModels: [],
      credentialProfiles: [],
      projects: [],
      settings: {
        ...settingsFixture,
        github: {
          ...settingsFixture.github,
          gatewayCoverage: credentialStore === "gateway" ? [] : null,
          credentialStore,
        },
      },
      gatewayChecks: idleGatewayStatus(),
      onWrite: () => {},
      onTestGithub,
      onSaveAndTestGithub,
    }) as unknown as Parameters<typeof SettingsPage>[0];

  const buttonNamed = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label,
    )!;

  it("client mode: checks the gateway once on open; its local tests carry the check", async () => {
    const onTest = vi.fn();
    const onSaveAndTest = vi.fn();
    const view = mount(
      <SettingsPage {...props(onTest, onSaveAndTest, "gateway")} />,
    );
    expect(onTest.mock.calls).toEqual([[{ gatewayCheck: true }]]);
    await act(async () =>
      buttonNamed(view.container, "Test this machine's token").click(),
    );
    await act(async () => buttonNamed(view.container, "Save and test").click());
    await act(async () => buttonNamed(view.container, "Check again").click());
    expect(onTest.mock.calls).toEqual([
      [{ gatewayCheck: true }],
      [{ gatewayCheck: true }],
      [{ gatewayCheck: true }],
    ]);
    expect(onSaveAndTest).toHaveBeenCalledTimes(1);
    expect(onSaveAndTest.mock.calls[0]![1]).toEqual({ gatewayCheck: true });
  });

  it("server mode: the tests carry no check", async () => {
    const onTest = vi.fn();
    const onSaveAndTest = vi.fn();
    const view = mount(
      <SettingsPage {...props(onTest, onSaveAndTest, "local")} />,
    );
    await act(async () =>
      buttonNamed(view.container, "Test saved token").click(),
    );
    await act(async () => buttonNamed(view.container, "Save and test").click());
    for (const call of [...onTest.mock.calls, ...onSaveAndTest.mock.calls])
      expect(call).not.toContainEqual({ gatewayCheck: true });
  });
});

describe("voice settings", () => {
  const settings = settingsFixture;
  const toggle = (container: HTMLElement, label: string) =>
    Array.from(container.querySelectorAll("label"))
      .find((node) => node.textContent === label)!
      .closest('[data-slot="field"]')!
      .querySelector<HTMLButtonElement>('[role="switch"]')!;

  it("switches Conversation on together with the spoken replies it needs", () => {
    const onWrite = vi.fn();
    const { container } = mount(
      <VoiceSection
        settings={{
          ...settings,
          speechConversation: {
            ...settings.speechConversation,
            enabled: false,
          },
          speechSynthesis: { ...settings.speechSynthesis, enabled: false },
        }}
        status={null}
        onWrite={onWrite}
      />,
    );

    act(() => toggle(container, "Conversation").click());

    expect(onWrite.mock.calls).toEqual([
      [
        [
          { path: "speechConversation.enabled", value: true },
          { path: "speechSynthesis.enabled", value: true },
        ],
      ],
    ]);
  });

  it("switches Conversation off without touching spoken replies (Task-1661)", () => {
    const onWrite = vi.fn();
    const { container } = mount(
      <VoiceSection
        settings={{
          ...settings,
          speechConversation: { ...settings.speechConversation, enabled: true },
          speechSynthesis: { ...settings.speechSynthesis, enabled: true },
        }}
        status={null}
        onWrite={onWrite}
      />,
    );

    act(() => toggle(container, "Conversation").click());

    expect(onWrite.mock.calls).toEqual([
      [[{ path: "speechConversation.enabled", value: false }]],
    ]);
  });

  it("says why a feature is unavailable on this server", () => {
    const { container } = mount(
      <VoiceSection
        settings={settings}
        status={{
          configured: false,
          reason: "No speech model is deployed.",
          availableModelIds: [],
          maxUtteranceSeconds: 120,
          conversation: {
            configured: false,
            reason: "No streaming model.",
            availableModelIds: [],
          },
        }}
        onWrite={() => {}}
      />,
    );

    expect(container.textContent).toContain(
      "Not available on this server: No speech model is deployed.",
    );
    expect(container.textContent).toContain(
      "Not available on this server: No streaming model.",
    );
  });
});

describe("model compaction window defaults", () => {
  it("each row writes only its model's entry, and clears one", () => {
    const onWrite = vi.fn();
    const { render: draw } = mount();
    // pi models: the range ends at the window less pi's default reserve.
    const windowed = models.map((model) => ({
      ...model,
      contextWindow: 200_000,
    }));
    const settings = {
      models: {
        order: models.map(modelKey),
        hidden: [],
        compactionWindows: { "p:b": 500 },
      },
    } as unknown as AppSettings;
    draw(
      <ModelsSection
        models={windowed}
        settings={settings}
        onWrite={onWrite}
        onRefresh={() => {}}
        refreshing={false}
      />,
    );
    const trigger = (name: string) =>
      document.querySelector<HTMLButtonElement>(
        `button[aria-label^="Default compaction window for ${name}:"]`,
      )!;
    expect(trigger("Model A").getAttribute("aria-label")).toContain(
      "Provider default",
    );
    expect(trigger("Model B").getAttribute("aria-label")).toContain(
      "500 tokens",
    );

    act(() => trigger("Model A").click());
    const apply = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Apply",
    )!;
    act(() => apply.click());
    // The slider opens at the range's end. One entry, nothing about the list
    // or another model's window (Task-1657).
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "models.compactionWindows", key: "p:a", value: 183_616 },
    ]);

    act(() => trigger("Model B").click());
    // The popover's button, not Model A's trigger showing the same words.
    const clear = [...document.querySelectorAll("button")].findLast(
      (button) => button.textContent === "Provider default",
    )!;
    act(() => clear.click());
    expect(onWrite.mock.calls[1]![0]).toEqual([
      { path: "models.compactionWindows", key: "p:b", value: null },
    ]);
    expect(onWrite).toHaveBeenCalledTimes(2);
  });

  it("a Claude alias row says what it runs, picks its version, and follows a new one in place", () => {
    const onWrite = vi.fn();
    const { render: draw } = mount();
    const opus = (follows: string, latest: boolean): ModelOption => ({
      provider: "claude-sdk",
      id: "opus",
      name: "Opus",
      reasoning: true,
      contextWindow: 1_000_000,
      follows: { id: follows, name: follows, latest },
    });
    const version = (id: string, name: string): ModelOption => ({
      provider: "claude-sdk",
      id,
      name,
      reasoning: true,
      contextWindow: 1_000_000,
      versionOf: "opus",
    });
    const versions = [
      version("claude-opus-5-6", "Opus-5.6"),
      version("claude-opus-5-5", "Opus-5.5"),
    ];
    const settings = (aliasVersions: Record<string, string>) =>
      ({
        models: { order: [], hidden: [], compactionWindows: {} },
        claudeSdk: { enabled: true, aliasVersions },
      }) as unknown as AppSettings;
    const section = (alias: ModelOption, chosen: Record<string, string>) => (
      <ModelsSection
        models={[alias, ...versions]}
        settings={settings(chosen)}
        onWrite={onWrite}
        onRefresh={() => {}}
        refreshing={false}
      />
    );
    draw(section(opus("Opus-5.6", true), {}));
    // Versions are no rows of their own.
    expect(document.body.textContent).not.toContain("Opus-5.5claude-sdk");
    expect(document.body.textContent).toContain("runs Opus-5.6 (latest)");
    const select = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Version Opus runs"]',
    )!;
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "Latest",
      "Opus-5.6",
      "Opus-5.5",
    ]);
    act(() => {
      select.value = "claude-opus-5-5";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onWrite.mock.calls[0]![0]).toEqual([
      {
        path: "claudeSdk.aliasVersions",
        key: "opus",
        value: "claude-opus-5-5",
      },
    ]);
    // Same row, same key: the new version shows without a reorder.
    draw(section(opus("Opus-5.5", false), { opus: "claude-opus-5-5" }));
    expect(document.body.textContent).toContain("runs Opus-5.5 (fixed)");
  });

  it("keeps a saved version no account offers selected, and Latest resets it", () => {
    const onWrite = vi.fn();
    const { render: draw } = mount();
    const alias: ModelOption = {
      provider: "claude-sdk",
      id: "opus",
      name: "Opus",
      reasoning: true,
      contextWindow: 1_000_000,
      follows: { id: "claude-opus-5-8", name: "Opus-5.8", latest: true },
    };
    draw(
      <ModelsSection
        models={[
          alias,
          {
            ...alias,
            id: "claude-opus-5-8",
            name: "Opus-5.8",
            versionOf: "opus",
          },
        ]}
        settings={
          {
            models: { order: [], hidden: [], compactionWindows: {} },
            claudeSdk: {
              enabled: true,
              aliasVersions: { opus: "claude-opus-5-4" },
            },
          } as unknown as AppSettings
        }
        onWrite={onWrite}
        onRefresh={() => {}}
        refreshing={false}
      />,
    );
    const select = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Version Opus runs"]',
    )!;
    expect(select.value).toBe("claude-opus-5-4");
    expect(select.selectedOptions[0]?.textContent).toBe(
      "Opus-5.4 (unavailable)",
    );
    act(() => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "claudeSdk.aliasVersions", key: "opus", value: null },
    ]);
  });
});

/**
 * Task-1657: a window holding an outdated copy writes only the unit its
 * action changes, so another window's compaction window edit survives a hide
 * or show made here.
 */
describe("model list writes from a stale copy", () => {
  // This window's copy: windows `{p:a: 150000}`; elsewhere it is 200000 now.
  const stale = {
    models: {
      order: models.map(modelKey),
      hidden: ["p:c"],
      compactionWindows: { "p:a": 150_000 },
    },
  } as unknown as AppSettings;
  const draw = (onWrite: (writes: SettingsWrite[]) => void) => {
    const { render: paint } = mount();
    paint(
      <ModelsSection
        models={models}
        settings={stale}
        onWrite={onWrite}
        onRefresh={() => {}}
        refreshing={false}
      />,
    );
  };
  const button = (label: string, index = 0) =>
    document.querySelectorAll<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    )[index]!;

  it("Hide writes hidden and order, never the compaction windows", () => {
    const onWrite = vi.fn();
    draw(onWrite);
    act(() => button("Hide model", 0).click());
    expect(onWrite).toHaveBeenCalledTimes(1);
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "models.hidden", value: ["p:c", "p:a"] },
      { path: "models.order", value: ["p:b"] },
    ]);
  });

  it("Show writes hidden and order, never the compaction windows", () => {
    const onWrite = vi.fn();
    draw(onWrite);
    act(() => button("Show model").click());
    expect(onWrite.mock.calls[0]![0]).toEqual([
      { path: "models.hidden", value: [] },
      { path: "models.order", value: ["p:a", "p:b", "p:c"] },
    ]);
    const paths = onWrite.mock.calls.flatMap(([writes]) =>
      (writes as SettingsWrite[]).map((write) => write.path),
    );
    expect(paths).not.toContain("models.compactionWindows");
  });
});

describe("Task-1661: each section saves only the leaves its action changes", () => {
  // The window's copy is stale: sibling leaves differ from what the server
  // holds now. A save built from the copy would carry them; a path write
  // never does.
  const stale: AppSettings = {
    ...settingsFixture,
    appearance: { ...settingsFixture.appearance, turnStatsRow: false },
    profile: { ...settingsFixture.profile, timeZone: "Europe/Stale" },
    permanentAssistant: {
      ...settingsFixture.permanentAssistant,
      additionalInstructions: "stale instructions",
    },
    sessionNaming: { ...settingsFixture.sessionNaming, modelId: "stale" },
    worktrees: { ...settingsFixture.worktrees, root: "/stale/worktrees" },
    knowledgeBase: { ...settingsFixture.knowledgeBase, path: "/stale/kb" },
    pdfConversion: { ...settingsFixture.pdfConversion, timeoutMs: 31_000 },
    speechToText: { ...settingsFixture.speechToText, numThreads: 1 },
    taskIntakeAgent: { ...settingsFixture.taskIntakeAgent, modelId: "stale" },
    browserTools: { ...settingsFixture.browserTools, rawMcpEnabled: true },
    backgroundWork: { ...settingsFixture.backgroundWork, ownerSessionCap: 1 },
    memory: { ...settingsFixture.memory, maxRenderedChars: 1_234 },
    sessionPeerPromptReminderLimit: 1,
  };

  function page(section: string) {
    const onWrite = vi.fn<(writes: SettingsWrite[]) => void>();
    const view = mount(
      <SettingsPage
        {...({
          section,
          models: [],
          accountModels: [],
          credentialProfiles: [],
          projects: [],
          memory: settingsMemory,
          skills: ready(settingsSkills),
          agents: ready(settingsAgents),
          speechToText: null,
          prefs: settingsPrefs,
          settings: stale,
          onWrite,
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );
    return { container: view.container, onWrite };
  }

  const labelled = (container: HTMLElement, text: string) => {
    const label = [...container.querySelectorAll("label")].find(
      (node) => node.textContent?.replace(/\s+/g, " ").trim() === text,
    );
    expect(label, `label "${text}"`).toBeTruthy();
    const control = document.getElementById(label!.htmlFor);
    expect(control, `control for "${text}"`).toBeTruthy();
    return control as HTMLElement;
  };
  const type = (control: HTMLElement, value: string) =>
    act(() => {
      const proto =
        control instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(
        control,
        value,
      );
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const blur = (control: HTMLElement) =>
    act(() => {
      control.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
  const choose = (control: HTMLElement, value: string) =>
    act(() => {
      (control as HTMLSelectElement).value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const click = (control: HTMLElement) => act(() => control.click());

  const cases: {
    name: string;
    section: string;
    act: (container: HTMLElement) => void;
    writes: SettingsWrite[];
  }[] = [
    {
      name: "claudeSdk switch",
      section: "claude-sdk",
      act: (c) => click(labelled(c, "Enable Claude SDK sessions")),
      writes: [{ path: "claudeSdk.enabled", value: !stale.claudeSdk.enabled }],
    },
    {
      name: "accountRouting threshold, clamped",
      section: "models",
      act: (c) => type(labelled(c, "5-hour window used below"), "250"),
      writes: [{ path: "accountRouting.fiveHourUsedThreshold", value: 100 }],
    },
    {
      name: "profile name on blur",
      section: "profile",
      act: (c) => {
        const input = labelled(c, "Name");
        type(input, " Ada ");
        blur(input);
      },
      writes: [{ path: "profile.displayName", value: "Ada" }],
    },
    {
      name: "appearance switch",
      section: "appearance",
      act: (c) => click(labelled(c, "Separator at turn end")),
      writes: [
        {
          path: "appearance.separatorAtTurnEnd",
          value: !stale.appearance.separatorAtTurnEnd,
        },
      ],
    },
    {
      name: "Personal Assistant name",
      section: "personal-assistant",
      act: (c) => type(labelled(c, "Name"), "Larry"),
      writes: [{ path: "permanentAssistant.name", value: "Larry" }],
    },
    {
      name: "session naming switch",
      section: "naming",
      act: (c) =>
        click(
          labelled(c, "Automatically name sessions after the first prompt"),
        ),
      writes: [
        { path: "sessionNaming.enabled", value: !stale.sessionNaming.enabled },
      ],
    },
    {
      name: "projects root on blur",
      section: "worktrees",
      act: (c) => {
        const input = labelled(c, "Projects root folder");
        type(input, "/srv/projects ");
        blur(input);
      },
      writes: [{ path: "projectsRoot", value: "/srv/projects" }],
    },
    {
      name: "worktree merge strategy",
      section: "worktrees",
      act: (c) => choose(labelled(c, "Default merge strategy"), "rebase"),
      writes: [{ path: "worktrees.defaultMergeStrategy", value: "rebase" }],
    },
    {
      name: "worktree remote fetch minutes",
      section: "worktrees",
      act: (c) =>
        type(labelled(c, "Check remotes every N minutes (0 = never)"), "7"),
      writes: [{ path: "worktrees.remoteFetchMinutes", value: 7 }],
    },
    {
      name: "knowledge base switch",
      section: "knowledge-base",
      act: (c) => click(labelled(c, "Use a Knowledge Base")),
      writes: [
        { path: "knowledgeBase.enabled", value: !stale.knowledgeBase.enabled },
      ],
    },
    {
      name: "PDF fallback switch",
      section: "pdf-conversion",
      act: (c) =>
        click(labelled(c, "Enable the Claude fallback for scanned PDFs")),
      writes: [
        {
          path: "pdfConversion.fallbackEnabled",
          value: !stale.pdfConversion.fallbackEnabled,
        },
      ],
    },
    {
      name: "dictation switch",
      section: "voice",
      act: (c) => click(labelled(c, "Dictation")),
      writes: [
        { path: "speechToText.enabled", value: !stale.speechToText.enabled },
      ],
    },
    {
      name: "dictation vocabulary, as one whole list",
      section: "voice",
      act: (c) => {
        const written = c.querySelector<HTMLInputElement>(
          'input[id^="speech-to-"]',
        )!;
        type(written, "ForgeJo");
      },
      writes: [
        {
          path: "speechToText.vocabulary",
          value: [
            { from: "forge joe", to: "ForgeJo" },
            { from: "pan deck", to: "Pandeck" },
          ],
        },
      ],
    },
    {
      name: "task intake instructions",
      section: "task-intake",
      act: (c) => type(labelled(c, "Additional instructions"), "Be brief."),
      writes: [
        { path: "taskIntakeAgent.additionalInstructions", value: "Be brief." },
      ],
    },
    {
      name: "browser headed switch",
      section: "browserTools",
      act: (c) =>
        click(
          labelled(
            c,
            "Launch browser in headed/debug mode instead of headless",
          ),
        ),
      writes: [
        { path: "browserTools.headed", value: !stale.browserTools.headed },
      ],
    },
    {
      name: "background work switch",
      section: "background-processes",
      act: (c) => click(labelled(c, "Allow sessions to start background work")),
      writes: [
        {
          path: "backgroundWork.enabled",
          value: !stale.backgroundWork.enabled,
        },
      ],
    },
    {
      name: "memory card limit",
      section: "memory",
      act: (c) => type(labelled(c, "Max loaded cards"), "9"),
      writes: [{ path: "memory.maxCards", value: 9 }],
    },
    {
      name: "peer prompt hop limit",
      section: "peer-runtimes",
      act: (c) => type(c.querySelector('input[type="number"]')!, "75"),
      writes: [{ path: "sessionPeerPromptMaxHops", value: 75 }],
    },
  ];

  it.each(cases)("$name writes exactly its own leaf", (testCase) => {
    const { container, onWrite } = page(testCase.section);
    testCase.act(container);
    expect(onWrite.mock.calls).toEqual([[testCase.writes]]);
  });
});
