// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GatewayApp } from "./GatewayApp.tsx";
import { POLL_MS } from "./GatewayPandeck.tsx";

/**
 * The gateway's page against its own API (Task-1402): what `/api/me` and the
 * callback's `?signin=` code show, and how sign-out asks.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement;
const fetchMock = vi.fn<typeof fetch>();
const EPOCH = "e".repeat(32);

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function render(path: string, reload = () => {}): Promise<void> {
  window.history.replaceState(null, "", path);
  await act(async () => {
    root = createRoot(host);
    root.render(<GatewayApp reload={reload} />);
  });
  // The integration sections are lazy (Task-1573): wait for their chunks.
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.textContent).not.toContain("Loading integrations…");
  });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

test("signed out: a sign-in link to the gateway's own login", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/");
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/me",
    expect.objectContaining({ credentials: "same-origin" }),
  );
  const link = host.querySelector("a");
  expect(link?.getAttribute("href")).toBe("/auth/login");
  expect(link?.textContent).toBe("Sign in");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("the page scrolls itself: the shared stylesheet clips html, body and #root", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/");
  const page = host.firstElementChild;
  expect(page?.classList.contains("h-full")).toBe(true);
  expect(page?.classList.contains("overflow-y-auto")).toBe(true);
});

test("a fixed sentence per sign-in code, and for an unknown one", async () => {
  const expected: Record<string, string> = {
    denied: "This account may not use this gateway.",
    expired: "The sign-in took too long",
    failed: "The sign-in did not complete.",
    busy: "too many sign-ins",
    "<b>provider says no</b>": "The sign-in did not complete.",
  };
  for (const [code, text] of Object.entries(expected)) {
    fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
    await render(`/?signin=${encodeURIComponent(code)}`);
    expect(host.textContent).toContain(text);
    expect(host.textContent).not.toContain("provider says no");
    act(() => root?.unmount());
  }
});

test("signed in: the email, and sign-out posts with the header", async () => {
  fetchMock.mockResolvedValueOnce(
    answer(200, {
      userId: "u_abc",
      email: "person@example.org",
      label: "person@example.org",
    }),
  );
  const reload = vi.fn();
  await render("/", reload);
  expect(host.textContent).toContain("person@example.org");
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const button = [...host.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === "Sign out",
  );
  await act(async () => button!.click());
  expect(fetchMock).toHaveBeenLastCalledWith("/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-gateway-ui": "1" },
  });
  expect(reload).toHaveBeenCalledOnce();
});

test("Open Pandeck sends the displayed user on click, retry and every poll", async () => {
  const me = {
    userId: "u_page",
    email: "page@example.org",
    label: "Page",
    pandeck: true,
  };
  const workspace = { workspaceId: "ws-1", workspaceName: "pandeck" };
  const url = "https://pandeck--pandeck--page.apps.example.test/";
  const open = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(answer(503, { error: "pandeck_unreachable" }))
    .mockResolvedValueOnce(answer(200, { ...workspace, state: "preparing" }))
    .mockResolvedValueOnce(answer(503, { error: "pandeck_unreachable" }))
    .mockResolvedValueOnce(answer(200, { ...workspace, state: "ready", url }));
  fetchMock.mockImplementation(async (input, init) => {
    if (input === "/api/me") return answer(200, me);
    if (input === "/api/pandeck/open") return open(input, init);
    return answer(404, {});
  });
  await render("/");
  const card = host.querySelector('[aria-label="Pandeck"]')!;
  const action = () => card.querySelector("button")!;
  await vi.waitFor(() => expect(action()?.textContent).toBe("Open Pandeck"));
  vi.useFakeTimers();
  try {
    await act(async () => action().click());
    expect(action().textContent).toBe("Try again");
    await act(async () => action().click());
    await act(async () => vi.advanceTimersByTimeAsync(POLL_MS));
    expect(card.querySelector("a")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(POLL_MS));
    expect(card.querySelector("a")?.href).toBe(url);
    expect(open).toHaveBeenCalledTimes(4);
    // The click and the retry may start or create; the polls only read.
    const click = { userId: me.userId, poll: false };
    const poll = {
      userId: me.userId,
      poll: true,
      workspaceId: workspace.workspaceId,
    };
    expect(open.mock.calls.map(([, request]) => request)).toEqual(
      [click, click, poll, poll].map((body) =>
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(body),
        }),
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a 503 or a malformed answer shows the unavailable state", async () => {
  for (const response of [
    answer(503, { error: "unavailable" }),
    answer(200, { userId: 7 }),
  ]) {
    fetchMock.mockResolvedValueOnce(response);
    await render("/");
    expect(host.textContent).toContain("The gateway cannot answer right now.");
    expect(host.querySelector("a")).toBeNull();
    act(() => root?.unmount());
  }
});

test("signed in: Accounts, Jira, Slack, GitHub, Google, Clients, Tools and Requests each load; signed out none is fetched", async () => {
  const paths = () => fetchMock.mock.calls.map(([input]) => String(input));
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/");
  expect(paths()).toEqual(["/api/me"]);
  act(() => root?.unmount());

  fetchMock.mockReset();
  fetchMock.mockImplementation((input) => {
    switch (String(input)) {
      case "/api/me":
        return Promise.resolve(
          answer(200, { userId: "u1", email: "p@example.org", label: "p" }),
        );
      case "/api/accounts":
        return Promise.resolve(answer(200, { accounts: [] }));
      case "/api/integrations/atlassian":
        return Promise.resolve(
          answer(200, {
            connected: true,
            site: "x.atlassian.net",
            email: "p@example.org",
            connectWith: "token",
          }),
        );
      case "/api/integrations/slack":
        return Promise.resolve(
          answer(200, { offered: true, connected: true, teamName: "Fake" }),
        );
      case "/api/integrations/github":
        return Promise.resolve(
          answer(200, { offered: true, connected: true, login: "fake-login" }),
        );
      case "/api/integrations/google":
        return Promise.resolve(
          answer(200, {
            offered: true,
            connected: true,
            email: "fake.user@example.test",
            granted: ["drive", "calendar"],
          }),
        );
      case "/api/clients":
        return Promise.resolve(
          answer(200, {
            clients: [
              { id: "c1", label: "Laptop", createdAt: 1, mcpToken: false },
            ],
          }),
        );
      case "/api/requests?after=0":
        return Promise.resolve(answer(200, { epoch: EPOCH, requests: [] }));
      case "/api/tools":
        return Promise.resolve(
          answer(200, {
            tools: [
              {
                name: "jira_get_issue",
                effect: "read",
                pandeck: {
                  available: true,
                  enabled: true,
                  source: "default",
                  defaultEnabled: true,
                },
                mcp: { available: false },
              },
            ],
          }),
        );
      default:
        return Promise.resolve(answer(404, {}));
    }
  });
  host = document.createElement("div");
  document.body.append(host);
  await render("/");
  await act(async () => {});
  expect(paths().sort()).toEqual(
    [
      "/api/accounts",
      "/api/clients",
      "/api/integrations/atlassian",
      "/api/integrations/github",
      // Task-1566: asked once; its 404 (switch off) hides the token's part.
      "/api/integrations/github-pat",
      "/api/integrations/google",
      "/api/integrations/slack",
      "/api/me",
      "/api/requests?after=0",
      // A 404 hides a deployment-specific integration and its management UI.
      "/api/integrations/forgejo",
      "/api/integrations/coder",
      // Task-1609: each asked once; a 404 (switch off) hides its section.
      "/api/integrations/context7",
      "/api/integrations/brave",
      // Task-1608: likewise.
      "/api/integrations/tempo",
      "/api/tools",
      // Direct /mcp: asked once; its 404 (switch off) hides Connected apps.
      "/api/mcp/connections",
    ].sort(),
  );
  expect(host.querySelector('[aria-label="Personal access token"]')).toBeNull();
  const sections = [...host.querySelectorAll("section")].map((section) =>
    section.getAttribute("aria-label"),
  );
  expect(sections).toEqual([
    "Accounts",
    "Jira",
    "Slack",
    "GitHub",
    "Google",
    "Clients",
    "Tools",
    "Requests",
  ]);
  expect(host.textContent).toContain("Connected to Fake");
  expect(host.textContent).toContain("Connected as fake-login");
  expect(host.textContent).toContain("Connected as fake.user@example.test");
  expect(host.textContent).toContain(
    "Granted: Drive and Calendar. Not granted: Gmail and Meet.",
  );
  expect(host.textContent).toContain("x.atlassian.net");
  expect(host.textContent).toContain("Laptop");
});

test("signed in: a Context7 or Brave Search card shows only where the gateway offers it, and its key is set by POST (Task-1609)", async () => {
  const KEY = "fake-keyed-app-key-T1609-SENTINEL";
  const ADDED_AT = new Date(2026, 11, 2, 9, 30).getTime();
  fetchMock.mockImplementation((input) => {
    switch (String(input)) {
      case "/api/me":
        return Promise.resolve(
          answer(200, { userId: "u1", email: "p@example.org", label: "p" }),
        );
      case "/api/integrations/context7":
        return Promise.resolve(
          answer(200, { configured: true, addedAt: ADDED_AT }),
        );
      default:
        return Promise.resolve(answer(404, {}));
    }
  });
  await render("/");
  await vi.waitFor(() =>
    expect(host.querySelector('section[aria-label="Context7"]')).not.toBeNull(),
  );
  expect(host.textContent).toContain("Added 2026-12-02");
  // Brave answered 404: its switch is off, so no card.
  expect(host.querySelector('section[aria-label="Brave Search"]')).toBeNull();
  act(() => root?.unmount());

  fetchMock.mockClear();
  let braveSet = false;
  fetchMock.mockImplementation((input, init) => {
    const path = String(input);
    if (path === "/api/me")
      return Promise.resolve(
        answer(200, { userId: "u1", email: "p@example.org", label: "p" }),
      );
    if (path === "/api/integrations/brave")
      return Promise.resolve(
        answer(
          200,
          braveSet
            ? { configured: true, addedAt: ADDED_AT }
            : { configured: false },
        ),
      );
    if (path === "/api/integrations/brave/set") {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ key: KEY });
      braveSet = true;
      return Promise.resolve(
        answer(200, { configured: true, addedAt: ADDED_AT }),
      );
    }
    return Promise.resolve(answer(404, {}));
  });
  await render("/");
  await vi.waitFor(() =>
    expect(host.querySelector("#gateway-brave-key")).not.toBeNull(),
  );
  expect(host.querySelector('section[aria-label="Context7"]')).toBeNull();
  const input = host.querySelector<HTMLInputElement>("#gateway-brave-key")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, KEY);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const add = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Add",
  )!;
  await act(async () => add.click());
  // The status is asked again after the set, and the stored key shows.
  await vi.waitFor(() => expect(host.textContent).toContain("Stored"));
  expect(
    fetchMock.mock.calls.filter(
      ([path]) => String(path) === "/api/integrations/brave",
    ),
  ).toHaveLength(2);
  expect(host.innerHTML).not.toContain(KEY);
});

test("signed in: the Tempo card shows only where the gateway offers it, and its token is set by POST (Task-1608)", async () => {
  const TOKEN = "fake-tempo-app-token-T1608-SENTINEL";
  const ADDED_AT = new Date(2026, 11, 2, 9, 30).getTime();
  let stored = false;
  fetchMock.mockImplementation((input, init) => {
    const path = String(input);
    if (path === "/api/me")
      return Promise.resolve(
        answer(200, { userId: "u1", email: "p@example.org", label: "p" }),
      );
    if (path === "/api/integrations/tempo")
      return Promise.resolve(
        answer(
          200,
          stored
            ? { configured: true, addedAt: ADDED_AT }
            : { configured: false },
        ),
      );
    if (path === "/api/integrations/tempo/set") {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ key: TOKEN });
      stored = true;
      return Promise.resolve(
        answer(200, { configured: true, addedAt: ADDED_AT }),
      );
    }
    return Promise.resolve(answer(404, {}));
  });
  await render("/");
  await vi.waitFor(() =>
    expect(host.querySelector("#gateway-tempo-key")).not.toBeNull(),
  );
  expect(host.querySelector('section[aria-label="Tempo"]')).not.toBeNull();
  // Context7 and Brave answered 404: their switches are off, so no cards.
  expect(host.querySelector('section[aria-label="Context7"]')).toBeNull();
  expect(host.querySelector('section[aria-label="Brave Search"]')).toBeNull();
  const input = host.querySelector<HTMLInputElement>("#gateway-tempo-key")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, TOKEN);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const add = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "Add",
  )!;
  await act(async () => add.click());
  await vi.waitFor(() => expect(host.textContent).toContain("Stored"));
  expect(
    fetchMock.mock.calls.filter(
      ([path]) => String(path) === "/api/integrations/tempo",
    ),
  ).toHaveLength(2);
  expect(host.innerHTML).not.toContain(TOKEN);
});

// --- the Atlassian callback's code (Task-1411, AC8) --------------------------

/**
 * Signed in with nothing stored on a gateway that signs in with Atlassian,
 * and answers `slack`, `github` and `google` for their statuses (by default,
 * none offered).
 */
function signedInRoutes(
  slack: unknown = { offered: false, connected: false },
  github: unknown = { offered: false, connected: false },
  google: unknown = { offered: false, connected: false },
) {
  fetchMock.mockImplementation((input) => {
    switch (String(input)) {
      case "/api/me":
        return Promise.resolve(
          answer(200, {
            userId: "u_abc",
            email: "p@example.org",
            label: "p@example.org",
          }),
        );
      case "/api/accounts":
        return Promise.resolve(answer(200, { accounts: [] }));
      case "/api/integrations/atlassian":
        return Promise.resolve(
          answer(200, { connected: false, connectWith: "oauth" }),
        );
      case "/api/integrations/slack":
        return Promise.resolve(answer(200, slack));
      case "/api/integrations/github":
        return Promise.resolve(answer(200, github));
      case "/api/integrations/google":
        return Promise.resolve(answer(200, google));
      case "/api/clients":
        return Promise.resolve(answer(200, { clients: [] }));
      case "/api/requests?after=0":
        return Promise.resolve(answer(200, { epoch: EPOCH, requests: [] }));
      default:
        return Promise.resolve(answer(404, { error: "not_found" }));
    }
  });
}

const jiraSection = () => host.querySelector('section[aria-label="Jira"]');

test("Task-1551: a gateway whose /api/tools is 404 shows no Tools section", async () => {
  signedInRoutes();
  await render("/");
  await act(async () => {});
  expect(
    fetchMock.mock.calls.some(([input]) => String(input) === "/api/tools"),
  ).toBe(true);
  expect(host.querySelector('section[aria-label="Clients"]')).not.toBeNull();
  expect(host.querySelector('section[aria-label="Tools"]')).toBeNull();
});

test("signed in, a kept ?atlassian= code shows in the Jira section and leaves the address", async () => {
  signedInRoutes();
  await render("/?atlassian=site_ambiguous");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(jiraSection()?.textContent).toContain(
    "Your Atlassian sign-in includes more than one Jira site",
  );
});

test("an unknown ?atlassian= value is dropped unshown and leaves the address", async () => {
  signedInRoutes();
  await render("/?atlassian=bogus");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(jiraSection()).not.toBeNull();
  expect(host.textContent).not.toContain("bogus");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("signed out, ?atlassian=signed_out shows on the sign-in card; other codes do not", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?atlassian=signed_out");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.textContent).toContain(
    "Your gateway session ended before Atlassian answered. Sign in, then use Sign in with Atlassian again.",
  );
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/auth/login");
  act(() => root?.unmount());

  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?atlassian=site_missing");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

// --- the Slack callback's code (Task-1453, AC7) ------------------------------

const slackSection = () => host.querySelector('section[aria-label="Slack"]');
const SLACK_OFFERED = { offered: true, connected: false };

test("without Slack offered no Slack section renders", async () => {
  signedInRoutes();
  await render("/");
  expect(jiraSection()).not.toBeNull();
  expect(slackSection()).toBeNull();
});

test("signed in, ?slack=team_mismatch shows its text in the Slack section and leaves the address", async () => {
  signedInRoutes(SLACK_OFFERED);
  await render("/?slack=team_mismatch");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(slackSection()?.textContent).toContain(
    "You signed in to a different Slack workspace than this gateway's.",
  );
  expect(jiraSection()?.querySelector('[role="alert"]')).toBeNull();
});

test("an unknown ?slack= value is dropped unshown and leaves the address", async () => {
  signedInRoutes(SLACK_OFFERED);
  await render("/?slack=%3Cb%3Eslack%20says%20no%3C%2Fb%3E");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(slackSection()).not.toBeNull();
  expect(host.textContent).not.toContain("slack says no");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("?atlassian=denied&slack=failed keeps both codes, each in its own section, and the rest of the address", async () => {
  signedInRoutes(SLACK_OFFERED);
  await render("/?atlassian=denied&keep=1&slack=failed#x");
  expect(
    window.location.pathname + window.location.search + window.location.hash,
  ).toBe("/?keep=1#x");
  expect(jiraSection()?.textContent).toContain(
    "Access was not granted on Atlassian's page",
  );
  expect(jiraSection()?.textContent).not.toContain("Slack");
  expect(slackSection()?.textContent).toContain(
    "The sign-in with Slack did not finish.",
  );
  expect(slackSection()?.textContent).not.toContain("Atlassian");
});

test("signed out, ?slack=signed_out shows the Slack text on the sign-in card; other codes do not", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?slack=signed_out");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.textContent).toContain(
    "Your gateway session ended before Slack answered. Sign in, then use Sign in with Slack again.",
  );
  expect(host.textContent).not.toContain("Atlassian");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/auth/login");
  act(() => root?.unmount());

  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?slack=expired");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

// --- the pasted Slack user token (Task-1620, AC1) ----------------------------

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const PASTED_SLACK = "xoxp-t1620-app-0001";

test("paste mode: a pasted token posts once with the header, then the reloaded status reads connected", async () => {
  let stored = false;
  signedInRoutes();
  const routes = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input, init) => {
    const path = String(input);
    if (path === "/api/integrations/slack")
      return Promise.resolve(
        answer(
          200,
          stored
            ? {
                offered: true,
                paste: true,
                connected: true,
                teamName: "Fake Team",
              }
            : { offered: true, paste: true, connected: false },
        ),
      );
    if (path === "/api/integrations/slack/token") {
      stored = true;
      return Promise.resolve(
        answer(200, {
          offered: true,
          paste: true,
          connected: true,
          teamName: "Fake Team",
        }),
      );
    }
    return routes(input, init);
  });
  await render("/");
  await act(async () => {});
  expect(slackSection()?.textContent).toContain("No Slack token yet.");
  expect(slackSection()?.textContent).not.toContain("Sign in with Slack");

  const input = host.querySelector<HTMLInputElement>("#gateway-slack-token")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, PASTED_SLACK);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = [...slackSection()!.querySelectorAll("button")].find(
    (b) => b.textContent === "Save",
  );
  const before = fetchMock.mock.calls.length;
  await act(async () => save!.click());
  await act(async () => {});

  const after = fetchMock.mock.calls
    .slice(before)
    .map(([path, init]) => [String(path), init?.method ?? "GET"]);
  expect(after).toEqual([
    ["/api/integrations/slack/token", "POST"],
    ["/api/integrations/slack", "GET"],
  ]);
  const [, init] = fetchMock.mock.calls[before]!;
  expect(init).toMatchObject({
    method: "POST",
    credentials: "same-origin",
    headers: expect.objectContaining({ "x-gateway-ui": "1" }),
  });
  expect(JSON.parse(String(init!.body))).toEqual({ token: PASTED_SLACK });
  expect(slackSection()?.textContent).toContain("Connected to Fake Team");
  expect(host.innerHTML).not.toContain(PASTED_SLACK);
});

// --- the GitHub callback's code (Task-1445) -----------------------------------

const githubSection = () => host.querySelector('section[aria-label="GitHub"]');
const GITHUB_OFFERED = { offered: true, connected: false };

test("without GitHub offered no GitHub section renders", async () => {
  signedInRoutes();
  await render("/");
  expect(jiraSection()).not.toBeNull();
  expect(githubSection()).toBeNull();
});

test("signed in, GitHub offered and not connected shows not connected and Connect GitHub", async () => {
  signedInRoutes(undefined, GITHUB_OFFERED);
  await render("/");
  expect(githubSection()?.textContent).toContain("GitHub is not connected.");
  expect(githubSection()?.textContent).toContain("Connect GitHub");
  expect(githubSection()?.textContent).toContain("Check repository access");
});

test("signed in, ?github=not_configured shows its text in the GitHub section and leaves the address", async () => {
  signedInRoutes(undefined, GITHUB_OFFERED);
  await render("/?github=not_configured");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(githubSection()?.textContent).toContain(
    "This gateway is not set up to finish GitHub connections.",
  );
  expect(jiraSection()?.querySelector('[role="alert"]')).toBeNull();
});

test("an unknown ?github= value is dropped unshown and leaves the address", async () => {
  signedInRoutes(undefined, GITHUB_OFFERED);
  await render("/?github=%3Cb%3Egithub%20says%20no%3C%2Fb%3E");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(githubSection()).not.toBeNull();
  expect(host.textContent).not.toContain("github says no");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("?slack=failed&github=denied keeps both codes, each in its own section, and the rest of the address", async () => {
  signedInRoutes({ offered: true, connected: false }, GITHUB_OFFERED);
  await render("/?slack=failed&keep=1&github=denied#x");
  expect(
    window.location.pathname + window.location.search + window.location.hash,
  ).toBe("/?keep=1#x");
  expect(githubSection()?.textContent).toContain(
    "Access was not granted on GitHub's page",
  );
  expect(githubSection()?.textContent).not.toContain("Slack");
  expect(slackSection()?.textContent).toContain(
    "The sign-in with Slack did not finish.",
  );
  expect(slackSection()?.textContent).not.toContain("GitHub");
});

test("signed out, ?github=signed_out shows the GitHub text on the sign-in card; other codes do not", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?github=signed_out");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.textContent).toContain(
    "Your gateway session ended before GitHub answered. Sign in, then use Connect GitHub again.",
  );
  expect(host.textContent).not.toContain("Slack");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/auth/login");
  act(() => root?.unmount());

  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?github=expired");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

// --- the personal access token's Check (Task-1566 F002) ---------------------

const STORED_PAT = {
  configured: true,
  login: "fake-login",
  tokenKind: "classic",
  addedAt: 1_900_000_000_000,
};
const patGroup = () =>
  host.querySelector('[role="group"][aria-label="Personal access token"]');

async function chooseInPatMenu(label: string): Promise<void> {
  const menu = [...host.querySelectorAll("button")].find(
    (b) =>
      b.getAttribute("aria-label") ===
      "More actions for the personal access token",
  );
  await act(async () => menu!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
  await act(async () => {});
}

test.each([
  ["rejected", "GitHub no longer accepts this token."],
  ["other_user", "This token belongs to another GitHub account"],
] as const)(
  "Check answering %s shows that problem, not the plain status's Stored",
  async (problem, shown) => {
    let fixed = false;
    signedInRoutes(undefined, {
      offered: true,
      connected: true,
      login: "fake-login",
    });
    const routes = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      const path = String(input);
      if (path === "/api/integrations/github-pat") {
        // The plain status never checks: it still says stored, no problem.
        return Promise.resolve(answer(200, STORED_PAT));
      }
      if (path === "/api/integrations/github-pat/check") {
        expect(init?.method).toBe("POST");
        return Promise.resolve(
          answer(200, fixed ? STORED_PAT : { ...STORED_PAT, problem }),
        );
      }
      return routes(input, init);
    });
    await render("/");
    await act(async () => {});
    expect(patGroup()?.textContent).toContain("Stored");
    expect(patGroup()?.textContent).not.toContain(shown);

    await chooseInPatMenu("Check");
    expect(patGroup()?.textContent).toContain(shown);
    expect(patGroup()?.textContent).toContain("Not used");
    expect(patGroup()?.textContent).not.toContain("Stored");

    // The next explicit Check replaces it.
    fixed = true;
    await chooseInPatMenu("Check");
    expect(patGroup()?.textContent).toContain("Stored");
    expect(patGroup()?.textContent).not.toContain(shown);
  },
);

// --- the Check answer never hides a newer plain status (Task-1566 F006) -----

/**
 * The page against a PAT status that changes once the Check has answered:
 * `before` until then, `after` for every later plain reload.
 */
function patRoutesChangingAtCheck(
  before: unknown,
  check: unknown,
  after: unknown,
): void {
  let checked = false;
  signedInRoutes(undefined, {
    offered: true,
    connected: true,
    login: "fake-login",
  });
  const routes = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input, init) => {
    const path = String(input);
    if (path === "/api/integrations/github-pat")
      return Promise.resolve(answer(200, checked ? after : before));
    if (path === "/api/integrations/github-pat/check") {
      checked = true;
      return Promise.resolve(answer(200, check));
    }
    return routes(input, init);
  });
}

const REJECTED_TEXT = "GitHub no longer accepts this token.";

test("a successful Check, then the reload answers identity_unproven: the identity warning shows", async () => {
  patRoutesChangingAtCheck(STORED_PAT, STORED_PAT, {
    ...STORED_PAT,
    problem: "identity_unproven",
  });
  await render("/");
  await act(async () => {});
  expect(patGroup()?.textContent).toContain("Stored");

  await chooseInPatMenu("Check");
  expect(patGroup()?.textContent).toContain(
    "Your GitHub connection needs reconnecting before the gateway can confirm this token is yours.",
  );
  expect(patGroup()?.textContent).toContain("Not used");
  expect(patGroup()?.textContent).not.toContain("Stored");
});

test("a rejecting Check, then the reload answers the same record's identity_unproven: the status problem wins", async () => {
  patRoutesChangingAtCheck(
    STORED_PAT,
    { ...STORED_PAT, problem: "rejected" },
    { ...STORED_PAT, problem: "identity_unproven" },
  );
  await render("/");
  await act(async () => {});

  await chooseInPatMenu("Check");
  expect(patGroup()?.textContent).toContain(
    "Your GitHub connection needs reconnecting",
  );
  expect(patGroup()?.textContent).not.toContain(REJECTED_TEXT);
});

test("a rejecting Check, then the reload answers no token: the row shows none", async () => {
  patRoutesChangingAtCheck(
    STORED_PAT,
    { ...STORED_PAT, problem: "rejected" },
    { configured: false },
  );
  await render("/");
  await act(async () => {});
  expect(patGroup()?.textContent).toContain("Token of fake-login");

  await chooseInPatMenu("Check");
  expect(patGroup()?.textContent).not.toContain("Token of fake-login");
  expect(patGroup()?.textContent).not.toContain(REJECTED_TEXT);
  expect(patGroup()?.textContent).not.toContain("Not used");
});

test.each([
  ["another addedAt", { ...STORED_PAT, addedAt: STORED_PAT.addedAt + 1 }],
  ["another login", { ...STORED_PAT, login: "fake-other-login" }],
  ["another kind", { ...STORED_PAT, tokenKind: "fine-grained" }],
])(
  "a rejecting Check, then the reload answers a different record (%s): that record shows without the stale rejection",
  async (_name, replaced) => {
    patRoutesChangingAtCheck(
      STORED_PAT,
      { ...STORED_PAT, problem: "rejected" },
      replaced,
    );
    await render("/");
    await act(async () => {});

    await chooseInPatMenu("Check");
    expect(patGroup()?.textContent).toContain("Stored");
    expect(patGroup()?.textContent).not.toContain(REJECTED_TEXT);
    expect(patGroup()?.textContent).toContain(`Token of ${replaced.login}`);
  },
);

// --- the Google callback's code (Task-1573) -----------------------------------

const googleSection = () => host.querySelector('section[aria-label="Google"]');
const GOOGLE_OFFERED = { offered: true, connected: false };

test("without Google offered no Google section renders", async () => {
  signedInRoutes();
  await render("/");
  expect(jiraSection()).not.toBeNull();
  expect(googleSection()).toBeNull();
});

test("signed in, ?google=account_mismatch shows its text in the Google section and leaves the address", async () => {
  signedInRoutes(undefined, undefined, GOOGLE_OFFERED);
  await render("/?google=account_mismatch");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(googleSection()?.textContent).toContain(
    "You picked a different Google account than the one you sign in to this gateway with.",
  );
  expect(googleSection()?.textContent).toContain("Connect Google");
  expect(jiraSection()?.querySelector('[role="alert"]')).toBeNull();
});

test("an unknown ?google= value is dropped unshown and leaves the address", async () => {
  signedInRoutes(undefined, undefined, GOOGLE_OFFERED);
  await render("/?google=%3Cb%3Egoogle%20says%20no%3C%2Fb%3E");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(googleSection()).not.toBeNull();
  expect(host.textContent).not.toContain("google says no");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("?github=denied&google=failed keeps both codes, each in its own section, and the rest of the address", async () => {
  signedInRoutes(undefined, GITHUB_OFFERED, GOOGLE_OFFERED);
  await render("/?github=denied&keep=1&google=failed#x");
  expect(
    window.location.pathname + window.location.search + window.location.hash,
  ).toBe("/?keep=1#x");
  expect(googleSection()?.textContent).toContain(
    "Connecting Google did not finish.",
  );
  expect(googleSection()?.textContent).not.toContain("GitHub");
  expect(githubSection()?.textContent).toContain(
    "Access was not granted on GitHub's page",
  );
  expect(githubSection()?.textContent).not.toContain("Google");
});

test("signed out, ?google=signed_out shows the Google text on the sign-in card; other codes do not", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?google=signed_out");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.textContent).toContain(
    "Your gateway session ended before Google answered. Sign in, then use Connect Google again.",
  );
  expect(host.textContent).not.toContain("GitHub");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/auth/login");
  act(() => root?.unmount());

  fetchMock.mockResolvedValueOnce(answer(401, { error: "signed_out" }));
  await render("/?google=expired");
  expect(window.location.pathname + window.location.search).toBe("/");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
