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
  type ModelOption,
} from "@assistant/shared";
import { mount } from "../test/mount.tsx";
import {
  CredentialProfileCard,
  credentialProfilesForProvider,
  ModelsSection,
  SettingsPage,
  VoiceSection,
} from "./SettingsPage.tsx";
import { settingsFixture } from "../../component-preview/fixtures/settings.ts";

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
  const onUpdate = vi.fn();
  const view = mount(
    <SettingsPage
      {...({
        section: "personal-assistant",
        models: [],
        accountModels: [],
        credentialProfiles: [],
        projects: [],
        settings: settingsFixture,
        onUpdate,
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
    expect(onUpdate).not.toHaveBeenCalled();
    await act(async () =>
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
    );
    expect(onUpdate).toHaveBeenCalledWith({
      permanentAssistant: {
        ...settingsFixture.permanentAssistant,
        workingDirectory: "/tmp/errands",
      },
    });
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
      settings={{ models: { hidden: [], order: [] } } as unknown as AppSettings}
      onUpdate={() => {}}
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
  ({ models: { order, hidden: [] } }) as unknown as AppSettings;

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

function render(onUpdate: (patch: Partial<AppSettings>) => void) {
  const { container, render: draw } = mount();
  const show = (settings: AppSettings) =>
    draw(
      <ModelsSection
        models={models}
        settings={settings}
        onUpdate={onUpdate}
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
    const onUpdate = vi.fn();
    const view = render(onUpdate);

    act(() => {
      view.grip(0).dispatchEvent(pointer("pointerdown", 5));
    });
    act(() => {
      window.dispatchEvent(pointer("pointermove", 70));
    });
    act(() => {
      window.dispatchEvent(pointer("pointerup", 70));
    });

    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate.mock.calls[0]![0]).toEqual({
      models: { order: ["p:b", "p:c", "p:a"], hidden: [] },
    });
  });

  /**
   * The persisted order changing mid-drag (an echo from another surface, a
   * refresh) resyncs the working copy. That list is the authoritative one, so
   * the release must not save the arrangement the finger was building over it.
   */
  it("drops a drag that a settings change interrupts", () => {
    const onUpdate = vi.fn();
    const view = render(onUpdate);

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
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("announces where a keyboard move put the model", () => {
    const onUpdate = vi.fn();
    const view = render(onUpdate);

    act(() => {
      view.grip(0).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onUpdate.mock.calls[0]![0]).toEqual({
      models: { order: ["p:b", "p:a", "p:c"], hidden: [] },
    });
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
          onUpdate: () => {},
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
          onUpdate: () => {},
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

describe("GitHub client-mode coverage sentence (Task-1449)", () => {
  const renderGithub = (
    gatewayCoverage: AppSettings["github"]["gatewayCoverage"],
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
            github: { ...settingsFixture.github, gatewayCoverage },
          },
          onUpdate: () => {},
        } as unknown as Parameters<typeof SettingsPage>[0])}
      />,
    );

  /**
   * V7 (Task-1566, Task-1578, Task-1450): what the gateway's token and the
   * local one serve. The gateway's token does that work only on an updated
   * gateway, so the sentence names the local token as the fallback for an
   * older one. The write tools follow the gateway's routing (Task-1450), so
   * the local token always serves only container and package pulls.
   */
  const REST =
    "the GitHub write tools, pull-request work on other repositories and unscoped ticket search use the personal access token stored on the gateway's page, or, on a gateway that has not been updated for it, the token below; the token below always serves container pulls and package pulls.".replaceAll(
      "'",
      "&#x27;",
    );

  test("covered owners: the gateway serves their PR work, their writes and every read tool; its personal access token the rest; the local token its own uses", () => {
    const html = renderGithub([
      { owner: "acme", repositories: "all" },
      { owner: "beta", repositories: 2 },
    ]);
    expect(html).toContain(
      `Pull requests, merges, CI watches, ref checks, ticket search and the GitHub write tools for all acme repositories and 2 selected beta repositories use the gateway&#x27;s GitHub connection, as do the GitHub read tools for any repository; ${REST}`,
    );
  });

  test("nothing covered keeps the not-connected sentence and names both tokens; server mode shows none", () => {
    expect(renderGithub([])).toContain(
      `GitHub is not connected at the gateway; ${REST}`,
    );
    const server = renderGithub(null);
    expect(server).not.toContain("gateway&#x27;s GitHub connection");
    expect(server).not.toContain("GitHub is not connected at the gateway");
    expect(server).not.toContain("stored on the gateway&#x27;s page");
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
    const onUpdate = vi.fn();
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
        onUpdate={onUpdate}
      />,
    );

    act(() => toggle(container, "Conversation").click());

    expect(onUpdate).toHaveBeenCalledWith({
      speechConversation: { ...settings.speechConversation, enabled: true },
      speechSynthesis: { ...settings.speechSynthesis, enabled: true },
    });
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
        onUpdate={() => {}}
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
