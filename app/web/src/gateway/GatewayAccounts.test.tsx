// @vitest-environment jsdom
/**
 * The gateway page's accounts (Task-1402 B2) under `StrictMode`, as `main.tsx`
 * renders it: one Add click opens the login dialog and starts exactly one
 * login; Remove asks first and removes only on confirmation.
 *
 * Task-1617 V-W1: OpenAI-compatible rows show the base URL, whether a key is
 * stored and the model count; Add and Edit post exactly the form's fields
 * with the CSRF header; the key leaves the field when the save is pressed,
 * before the gateway answers, and never reaches the page's markup; each
 * refusal shows fixed text; an unconfirmed create closes the form, reloads
 * the list once and is never sent again. Every value is fake.
 *
 * Task-1617 PR2 W-T1..W-T5: a compatible row's Discover models posts its id
 * with the CSRF header, says it is running, then shows the count with the
 * chat caveat; each refusal shows its fixed text (keyless wording by the key
 * state at request time); it is disabled without a base URL or while another
 * discovery runs; every answer reloads the list once except
 * `unknown_account`, which keeps the row.
 */
import { act, StrictMode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount } from "../test/mount.tsx";
import { GatewayApp } from "./GatewayApp.tsx";
import {
  COMPAT_ADD_UNCONFIRMED_TEXT,
  COMPAT_KEY_CLEARED_TEXT,
  COMPAT_NETWORK_NOTE,
  COMPAT_SAVE_FAILED_TEXT,
} from "./GatewayCompatDialog.tsx";
import { DISCOVERY_FAILED_TEXT } from "./GatewayAccounts.tsx";
import { VAULT_WRITE_UNKNOWN_TEXT } from "./vaultWriteText.ts";

const KEY = "sk-fake-T1617-WEB-SENTINEL-0123456789";
const REPLACEMENT_KEY = ["sk", "fake", "replacement", "222222"].join("-");
const KEY_CLEARED_NOTICE = COMPAT_KEY_CLEARED_TEXT;
const SAVE = "/api/accounts/compat/save";
const DISCOVER = "/api/accounts/compat/test";

const calls: { method: string; path: string; body?: unknown }[] = [];
/** Each POST's path and its `x-gateway-ui` header. */
const posts: { path: string; csrf: string | null }[] = [];
let accounts: unknown[] = [];
/** How the next compatible save answers; by default it is accepted. */
let saveAnswer: () => Promise<Response> = () =>
  Promise.resolve(json(200, { accountId: "openai-compatible-000000000009" }));
/** How the next discovery answers; by default it finds two models. */
let discoverAnswer: () => Promise<Response> = () =>
  Promise.resolve(json(200, { models: 2 }));

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const fetchMock = vi.fn<typeof fetch>((input, init) => {
  const url = new URL(String(input), "https://gateway.test");
  const method = init?.method ?? "GET";
  calls.push({
    method,
    path: url.pathname,
    ...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
  });
  if (method === "POST")
    posts.push({
      path: url.pathname,
      csrf: new Headers(init?.headers).get("x-gateway-ui"),
    });
  switch (url.pathname) {
    case "/api/me":
      return Promise.resolve(
        json(200, { userId: "u1", email: "p@example.org", label: "p" }),
      );
    case "/api/accounts":
      return Promise.resolve(json(200, { accounts }));
    case "/api/logins/start":
      return Promise.resolve(
        json(200, { loginId: "L1", accountId: "claude-new" }),
      );
    case "/api/logins/read":
      return Promise.resolve(
        json(200, { state: "running", output: "Starting…", cursor: 9 }),
      );
    case "/api/accounts/remove":
      accounts = [];
      return Promise.resolve(json(204));
    case SAVE:
      return saveAnswer();
    case DISCOVER:
      return discoverAnswer();
    default:
      return Promise.resolve(json(404));
  }
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );

async function render() {
  window.history.replaceState(null, "", "/");
  const view = mount();
  await act(async () => {
    view.render(
      <StrictMode>
        <GatewayApp reload={() => {}} />
      </StrictMode>,
    );
  });
  await act(async () => {});
  return view;
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  accounts = [
    { id: "claude-a", provider: "claude", name: "Work", needsLogin: true },
  ];
});

afterEach(() => {
  vi.unstubAllGlobals();
  calls.length = 0;
  fetchMock.mockClear();
  saveAnswer = () =>
    Promise.resolve(json(200, { accountId: "openai-compatible-000000000009" }));
  discoverAnswer = () => Promise.resolve(json(200, { models: 2 }));
  posts.length = 0;
  // V-W1 (e): no test left the key in the page's markup.
  if (document.body.innerHTML.includes(KEY))
    throw new Error("the page held the key");
});

test("lists the user's accounts with their needs-login state", async () => {
  const view = await render();
  const text = document.body.textContent ?? "";
  expect(text).toContain("Work");
  expect(text).toContain("Needs login");
  expect(text).toContain("Claude");
  act(() => view.root.unmount());
});

test("one Add click opens the dialog and starts exactly one login, under StrictMode", async () => {
  const view = await render();
  expect(calls.some((c) => c.path === "/api/logins/start")).toBe(false);
  await act(async () => button("Add Claude")!.click());
  await act(async () => {});
  expect(calls.filter((c) => c.path === "/api/logins/start")).toEqual([
    { method: "POST", path: "/api/logins/start", body: { kind: "claude" } },
  ]);
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.getAttribute("aria-label")).toBe("Connect Claude");
  // While it runs the only way out is Cancel (B1.1); nothing cancelled yet.
  expect(button("Close Claude login")).toBeUndefined();
  expect(button("Cancel login")).toBeDefined();
  expect(calls.some((c) => c.path === "/api/logins/cancel")).toBe(false);
  act(() => view.root.unmount());
});

test("Reconnect on a listed account starts with its id", async () => {
  const view = await render();
  await act(async () => button("Reconnect")!.click());
  await act(async () => {});
  expect(calls.filter((c) => c.path === "/api/logins/start")).toEqual([
    {
      method: "POST",
      path: "/api/logins/start",
      body: { kind: "claude", accountId: "claude-a" },
    },
  ]);
  act(() => view.root.unmount());
});

test("Remove asks first and removes only on confirmation", async () => {
  const view = await render();
  await act(async () => button("More actions for Work")!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === "Remove account");
  await act(async () => item!.click());
  expect(document.body.textContent).toContain("Remove Work?");
  expect(calls.some((c) => c.path === "/api/accounts/remove")).toBe(false);
  await act(async () => button("Remove")!.click());
  await act(async () => {});
  expect(calls.filter((c) => c.path === "/api/accounts/remove")).toEqual([
    {
      method: "POST",
      path: "/api/accounts/remove",
      body: { accountId: "claude-a" },
    },
  ]);
  expect(document.body.textContent).toContain("No accounts yet");
  act(() => view.root.unmount());
});

// --- Task-1617 V-W1: OpenAI-compatible accounts ------------------------------

const KEYED = {
  id: "openai-compatible-00000000000a",
  provider: "openai-compatible",
  name: "Qwen",
  endpoint: {
    baseUrl: "https://llm.example.test/v1",
    apiKeyConfigured: true,
    thinkingFormat: "qwen",
    models: [
      { id: "qwen-1", name: "Qwen 1", contextWindow: 32_768 },
      { id: "qwen-2", name: "Qwen 2", contextWindow: 65_536 },
    ],
    revision: 4,
  },
};
const KEYLESS = {
  id: "openai-compatible-00000000000b",
  provider: "openai-compatible",
  name: "Loopback",
  endpoint: {
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKeyConfigured: false,
    thinkingFormat: "none",
    models: [],
    revision: 1,
  },
};

const saves = () => calls.filter((c) => c.path === SAVE);
const listReads = () =>
  calls.filter((c) => c.method === "GET" && c.path === "/api/accounts").length;
const dialog = () => document.querySelector('[role="dialog"]');
const input = (id: string) =>
  document.querySelector<HTMLInputElement>(`#gateway-compat-${id}`);
const select = () =>
  document.querySelector<HTMLSelectElement>("#gateway-compat-thinking");
const dialogButton = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((b) => b.textContent === label);

async function fill(id: string, value: string) {
  const field = input(id)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function chooseFormat(value: string) {
  const field = select()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function click(target: HTMLElement | undefined) {
  expect(target).toBeDefined();
  await act(async () => target!.click());
  await act(async () => {});
}

async function openAdd(name = "") {
  if (name) {
    const field = document.querySelector<HTMLInputElement>(
      "#gateway-account-name",
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, name);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await click(button("Add OpenAI-compatible"));
}

async function openEdit(name: string) {
  const row = [
    ...document.querySelectorAll<HTMLElement>('[role="listitem"]'),
  ].find((node) => node.textContent?.startsWith(name));
  await click(
    [...(row?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === "Edit",
    ),
  );
}

test("V-W1 (a): compatible rows show the base URL, whether a key is stored and the models", async () => {
  accounts = [accounts[0], KEYED, KEYLESS];
  const view = await render();
  const rows = [...document.querySelectorAll('[role="listitem"]')].map(
    (row) => row.textContent ?? "",
  );
  expect(rows).toHaveLength(3);
  expect(rows[1]).toContain("Qwen");
  expect(rows[1]).toContain("OpenAI-compatible, https://llm.example.test/v1");
  expect(rows[1]).toContain("Key stored. 2 models.");
  expect(rows[2]).toContain("Loopback");
  expect(rows[2]).toContain("OpenAI-compatible, http://127.0.0.1:11434/v1");
  expect(rows[2]).toContain("No key. No models yet: choose Discover models.");
  // Login rows keep their own actions; compatible rows offer Edit instead.
  expect(rows[0]).toContain("Reconnect");
  expect(rows[1]).toContain("Edit");
  expect(rows[1]).not.toContain("Reconnect");
  act(() => view.root.unmount());
});

test("V-W1: the section and its Add are there with no accounts at all, and the form names the gateway as the caller", async () => {
  accounts = [];
  const view = await render();
  expect(document.body.textContent).toContain("No accounts yet");
  await openAdd();
  expect(dialog()?.textContent).toContain(COMPAT_NETWORK_NOTE);
  // W-T4: the new account's note names the page's own action.
  expect(dialog()?.textContent).toContain(
    "A new account has no models yet. Choose Discover models on its row to find them.",
  );
  expect(dialog()?.textContent).not.toContain("Pandeck Settings");
  act(() => view.root.unmount());
});

test("V-W1 (b): Add posts exactly the form's fields with the CSRF header; a keyless add sends no key", async () => {
  const view = await render();
  await openAdd("Loopback");
  expect(input("name")?.value).toBe("Loopback");
  await fill("url", "  http://127.0.0.1:11434/v1/  ");
  await chooseFormat("qwen");
  const before = listReads();
  await click(dialogButton("Add account"));
  expect(saves()).toEqual([
    {
      method: "POST",
      path: SAVE,
      body: {
        name: "Loopback",
        baseUrl: "http://127.0.0.1:11434/v1",
        thinkingFormat: "qwen",
      },
    },
  ]);
  expect(posts).toEqual([{ path: SAVE, csrf: "1" }]);
  expect(dialog()).toBeNull();
  expect(listReads()).toBe(before + 1);

  calls.length = 0;
  await openAdd();
  await fill("name", "Keyed");
  await fill("url", "https://llm.example.test/v1");
  await fill("key", `  ${KEY}\n`);
  await click(dialogButton("Add account"));
  expect(saves().map((c) => c.body)).toEqual([
    {
      name: "Keyed",
      baseUrl: "https://llm.example.test/v1",
      thinkingFormat: "none",
      apiKey: KEY,
    },
  ]);
  act(() => view.root.unmount());
});

test("V-W1 (c): Edit with a blank key keeps it; Remove key sends clearApiKey; neither renames", async () => {
  accounts = [KEYED];
  const view = await render();
  await openEdit("Qwen");
  expect(dialog()?.textContent).toContain("Edit Qwen");
  expect(input("name")).toBeNull();
  expect(input("url")?.value).toBe("https://llm.example.test/v1");
  expect(select()?.value).toBe("qwen");
  await fill("url", "https://llm2.example.test/v1");
  await chooseFormat("openai");
  await click(dialogButton("Save"));
  expect(saves().map((c) => c.body)).toEqual([
    {
      accountId: KEYED.id,
      baseUrl: "https://llm2.example.test/v1",
      thinkingFormat: "openai",
    },
  ]);
  expect(posts).toEqual([{ path: SAVE, csrf: "1" }]);
  expect(dialog()).toBeNull();

  calls.length = 0;
  await openEdit("Qwen");
  await fill("key", KEY);
  await click(dialogButton("Remove key"));
  expect(saves().map((c) => c.body)).toEqual([
    {
      accountId: KEYED.id,
      baseUrl: "https://llm.example.test/v1",
      thinkingFormat: "qwen",
      clearApiKey: true,
    },
  ]);

  calls.length = 0;
  await openEdit("Qwen");
  await fill("key", KEY);
  await click(dialogButton("Save"));
  expect(saves().map((c) => c.body)).toEqual([
    {
      accountId: KEYED.id,
      baseUrl: "https://llm.example.test/v1",
      thinkingFormat: "qwen",
      apiKey: KEY,
    },
  ]);
  act(() => view.root.unmount());
});

test("V-W1 (d): Remove on a compatible row asks first, then posts its id", async () => {
  accounts = [KEYLESS];
  const view = await render();
  await click(button("More actions for Loopback"));
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (node) => node.textContent === "Remove account",
    ),
  );
  expect(document.body.textContent).toContain("Remove Loopback?");
  expect(document.body.textContent).toContain(
    "forgets this account and its key",
  );
  expect(calls.some((c) => c.path === "/api/accounts/remove")).toBe(false);
  await click(button("Remove"));
  expect(calls.filter((c) => c.path === "/api/accounts/remove")).toEqual([
    {
      method: "POST",
      path: "/api/accounts/remove",
      body: { accountId: KEYLESS.id },
    },
  ]);
  expect(posts).toEqual([{ path: "/api/accounts/remove", csrf: "1" }]);
  act(() => view.root.unmount());
});

test("V-W1 (e): the key leaves the field and the page before the save answers, and stays out after success and failure", async () => {
  const pending: Array<(response: Response) => void> = [];
  saveAnswer = () => new Promise((resolve) => pending.push(resolve));
  const view = await render();
  for (const answer of [
    json(200, { accountId: "openai-compatible-000000000009" }),
    json(409, { error: "limit_reached" }),
  ]) {
    await openAdd("Keyed");
    await fill("url", "https://llm.example.test/v1");
    await fill("key", KEY);
    expect(input("key")?.type).toBe("password");
    expect(input("key")?.autocomplete).toBe("off");
    await click(dialogButton("Add account"));
    expect(pending).toHaveLength(1);
    // Still waiting: the field is empty and nothing on the page holds it.
    expect(dialogButton("Add account")?.disabled).toBe(true);
    expect(input("key")?.value).toBe("");
    expect(document.body.innerHTML).not.toContain(KEY);
    await act(async () => pending.shift()!(answer));
    await act(async () => {});
    expect(input("key")?.value ?? "").toBe("");
    expect(document.body.innerHTML).not.toContain(KEY);
  }
  // The refused one keeps the form open, its key field still empty.
  expect(dialog()).not.toBeNull();
  expect(document.body.textContent).toContain(
    "as many OpenAI-compatible accounts as the gateway keeps",
  );
  act(() => view.root.unmount());
});

test("V-W1: the page's own checks refuse a bad URL or key before sending, and the key is gone either way", async () => {
  const view = await render();
  await openAdd();
  await fill("url", "https://llm.example.test/v1");
  await fill("key", KEY);
  await click(dialogButton("Add account"));
  expect(document.body.textContent).toContain("Enter a name for the account.");
  expect(input("key")?.value).toBe("");
  await fill("name", "Bad");
  await fill("url", "ftp://llm.example.test/v1");
  await click(dialogButton("Add account"));
  expect(document.body.textContent).toContain(
    "Base URL must be an http or https URL",
  );
  await fill("url", "https://llm.example.test/v1");
  await fill("key", "has a space");
  await click(dialogButton("Add account"));
  expect(document.body.textContent).toContain("API key must contain");
  expect(input("key")?.value).toBe("");
  expect(saves()).toEqual([]);
  act(() => view.root.unmount());
});

test("V-W2: create validation failure warns that the key was cleared; re-entering it can save", async () => {
  const view = await render();
  await openAdd();
  await fill("url", "https://llm.example.test/v1");
  await fill("key", KEY);
  await click(dialogButton("Add account"));
  expect(document.body.textContent).toContain("Enter a name for the account.");
  expect(dialog()?.textContent).toContain(KEY_CLEARED_NOTICE);
  expect(input("key")?.value).toBe("");
  expect(saves()).toHaveLength(0);

  await fill("name", "Reentered");
  await fill("key", REPLACEMENT_KEY);
  await click(dialogButton("Add account"));
  expect(saves().map((call) => call.body)).toEqual([
    {
      name: "Reentered",
      baseUrl: "https://llm.example.test/v1",
      thinkingFormat: "none",
      apiKey: REPLACEMENT_KEY,
    },
  ]);
  expect(dialog()).toBeNull();
  expect(document.body.textContent).not.toContain(KEY_CLEARED_NOTICE);
  act(() => view.root.unmount());
});

test("V-W2: after a key-clearing validation failure, keyless add remains an available choice", async () => {
  const view = await render();
  await openAdd();
  await fill("url", "https://llm.example.test/v1");
  await fill("key", KEY);
  await click(dialogButton("Add account"));
  expect(dialog()?.textContent).toContain(KEY_CLEARED_NOTICE);
  await fill("name", "Keyless after correction");
  await click(dialogButton("Add account"));
  expect(saves().map((call) => call.body)).toEqual([
    {
      name: "Keyless after correction",
      baseUrl: "https://llm.example.test/v1",
      thinkingFormat: "none",
    },
  ]);
  expect(dialog()).toBeNull();
  act(() => view.root.unmount());
});

test("V-W2: refused key rotation warns; a keyless retry omits apiKey and preserves the stored key", async () => {
  accounts = [KEYED];
  let attempt = 0;
  saveAnswer = () =>
    Promise.resolve(
      attempt++ === 0
        ? json(409, { error: "integration_busy" })
        : json(200, { accountId: KEYED.id }),
    );
  const view = await render();
  await openEdit("Qwen");
  await fill("key", KEY);
  await click(dialogButton("Save"));
  expect(input("key")?.value).toBe("");
  expect(dialog()?.textContent).toContain(KEY_CLEARED_NOTICE);
  expect(dialog()?.textContent).toContain(
    "Leave it empty to keep the stored key.",
  );

  await click(dialogButton("Save"));
  expect(saves().map((call) => call.body)).toEqual([
    {
      accountId: KEYED.id,
      baseUrl: KEYED.endpoint.baseUrl,
      thinkingFormat: "qwen",
      apiKey: KEY,
    },
    {
      accountId: KEYED.id,
      baseUrl: KEYED.endpoint.baseUrl,
      thinkingFormat: "qwen",
    },
  ]);
  expect(accounts).toEqual([KEYED]);
  expect(
    [...document.querySelectorAll('[role="listitem"]')].some((row) =>
      row.textContent?.includes("Key stored."),
    ),
  ).toBe(true);
  expect(dialog()).toBeNull();
  act(() => view.root.unmount());
});

test("V-W2: a refused clear-key action shows the cleared-key notice", async () => {
  accounts = [KEYED];
  saveAnswer = () => Promise.resolve(json(409, { error: "integration_busy" }));
  const view = await render();
  await openEdit("Qwen");
  await fill("key", KEY);
  await click(dialogButton("Remove key"));
  expect(saves().map((call) => call.body)).toEqual([
    {
      accountId: KEYED.id,
      baseUrl: KEYED.endpoint.baseUrl,
      thinkingFormat: "qwen",
      clearApiKey: true,
    },
  ]);
  expect(input("key")?.value).toBe("");
  expect(dialog()?.textContent).toContain(KEY_CLEARED_NOTICE);
  act(() => view.root.unmount());
});

test("V-W1 (f): each refusal shows its fixed text, never the gateway's; an unknown one a generic text", async () => {
  const cases: Array<[number, string | undefined, string]> = [
    [400, "bad_request", "did not accept these details"],
    [400, "compat_invalid_url", "did not accept this base URL"],
    [400, "compat_invalid_key", "did not accept this API key"],
    [409, "compat_stale", "The account changed while this was saved"],
    [404, "unknown_account", "no longer has this account"],
    [409, "limit_reached", "as many OpenAI-compatible accounts"],
    [409, "integration_busy", "still running"],
    [503, "vault_locked", "vault is locked"],
    [401, "signed_out", "Your session ended"],
    [503, "unavailable", COMPAT_SAVE_FAILED_TEXT],
    [500, "something_new", COMPAT_SAVE_FAILED_TEXT],
    [502, undefined, COMPAT_SAVE_FAILED_TEXT],
  ];
  const view = await render();
  await openAdd("Refused");
  await fill("url", "https://llm.example.test/v1");
  for (const [status, error, expected] of cases) {
    saveAnswer = () =>
      Promise.resolve(
        json(status, {
          ...(error ? { error } : {}),
          message: "GATEWAY-TEXT-T1617",
        }),
      );
    await click(dialogButton("Add account"));
    const note = dialog()?.querySelector('[role="alert"]')?.textContent ?? "";
    expect(note, String(error)).toContain(expected);
    expect(dialog()?.textContent).not.toContain(KEY_CLEARED_NOTICE);
    expect(document.body.textContent).not.toContain("GATEWAY-TEXT-T1617");
  }
  expect(saves()).toHaveLength(cases.length);
  act(() => view.root.unmount());
});

test.each(["constructor", "toString", "__proto__", "something_new"])(
  "V-W1 (f): inherited or unknown refusal code %s shows generic text without rendering gateway data",
  async (error) => {
    const view = await render();
    await openAdd("Refused");
    await fill("url", "https://llm.example.test/v1");
    await fill("key", KEY);
    saveAnswer = () =>
      Promise.resolve(
        json(500, {
          error,
          message: "GATEWAY-TEXT-T1617",
        }),
      );
    await click(dialogButton("Add account"));
    expect(dialog()).not.toBeNull();
    expect(input("key")?.value).toBe("");
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      COMPAT_SAVE_FAILED_TEXT,
    );
    expect(document.body.textContent).not.toContain("GATEWAY-TEXT-T1617");
    expect(document.body.textContent).not.toContain(KEY);
    act(() => view.root.unmount());
  },
);

test("V-W1 (g): an unconfirmed create closes the form, says it may still complete, reloads once and never resends", async () => {
  saveAnswer = () => Promise.resolve(json(503, { error: "vault_unavailable" }));
  const view = await render();
  await openAdd("Maybe");
  await fill("url", "https://llm.example.test/v1");
  await fill("key", KEY);
  const before = listReads();
  await click(dialogButton("Add account"));
  // Let any stray retry or second reload show itself.
  for (let i = 0; i < 5; i++) await act(async () => {});
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain(COMPAT_ADD_UNCONFIRMED_TEXT);
  expect(COMPAT_ADD_UNCONFIRMED_TEXT).toContain(VAULT_WRITE_UNKNOWN_TEXT);
  expect(COMPAT_ADD_UNCONFIRMED_TEXT).toContain(
    "Reload the page before adding it again.",
  );
  expect(saves()).toHaveLength(1);
  expect(listReads()).toBe(before + 1);
  // The early list does not show it; the page does not call that a failure.
  expect(document.body.textContent).not.toContain("could not be saved");
  expect(document.body.textContent).not.toContain(KEY_CLEARED_NOTICE);
  act(() => view.root.unmount());
});

test("V-W1 (g): an unconfirmed edit closes too and shows the fixed may-still-complete text", async () => {
  accounts = [KEYED];
  saveAnswer = () => Promise.resolve(json(503, { error: "vault_unavailable" }));
  const view = await render();
  await openEdit("Qwen");
  await fill("key", KEY);
  await click(dialogButton("Save"));
  expect(dialog()).toBeNull();
  expect(document.body.textContent).toContain(VAULT_WRITE_UNKNOWN_TEXT);
  expect(document.body.textContent).not.toContain("before adding it again");
  expect(saves()).toHaveLength(1);
  act(() => view.root.unmount());
});

const discovers = () => calls.filter((c) => c.path === DISCOVER);
const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="listitem"]')].find(
    (node) => node.textContent?.startsWith(name),
  );
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (node) => node.textContent === label,
  );

/** Opens the row's menu; returns its Discover models item. */
async function discoverItem(name: string) {
  await click(button(`More actions for ${name}`));
  return menuItem("Discover models");
}

async function discoverOn(name: string) {
  await click(await discoverItem(name));
  for (let i = 0; i < 3; i++) await act(async () => {});
}

function held() {
  let answer: (response: Response) => void = () => {};
  discoverAnswer = () =>
    new Promise<Response>((resolve) => {
      answer = resolve;
    });
  return (response: Response) => answer(response);
}

test("W-T1: Discover models posts the id with the header, says it runs, then shows the count and reloads once", async () => {
  accounts = [KEYED];
  const view = await render();
  const answer = held();
  const before = listReads();
  await discoverOn("Qwen");
  expect(discovers()).toEqual([
    { method: "POST", path: DISCOVER, body: { accountId: KEYED.id } },
  ]);
  expect(posts).toEqual([{ path: DISCOVER, csrf: "1" }]);
  expect(row("Qwen")?.textContent).toContain("Discovering models…");
  expect(row("Qwen")?.textContent).not.toContain("Key stored.");
  expect(listReads()).toBe(before);
  await act(async () => answer(json(200, { models: 3 })));
  for (let i = 0; i < 5; i++) await act(async () => {});
  expect(row("Qwen")?.querySelector('[role="status"]')?.textContent).toBe(
    "Discovered 3 models. This checks the model list, not a chat.",
  );
  expect(row("Qwen")?.textContent).not.toContain("Discovering models…");
  expect(listReads()).toBe(before + 1);
  expect(discovers()).toHaveLength(1);

  // The singular form, and the next action on the row clears the result.
  discoverAnswer = () => Promise.resolve(json(200, { models: 1 }));
  await discoverOn("Qwen");
  expect(row("Qwen")?.querySelector('[role="status"]')?.textContent).toBe(
    "Discovered 1 model. This checks the model list, not a chat.",
  );
  expect(listReads()).toBe(before + 2);
  await openEdit("Qwen");
  expect(row("Qwen")?.querySelector('[role="status"]')).toBeNull();
  act(() => view.root.unmount());
});

test("W-T2: each refusal shows its fixed text, never the gateway's; an unknown one the generic text", async () => {
  const cases: Array<[number, string | undefined, string]> = [
    [
      502,
      "compat_unreachable",
      "The gateway's network cannot reach this endpoint (no DNS answer, no route or no connection). Check that the gateway host can reach it.",
    ],
    [
      502,
      "compat_tls",
      "The gateway reached the endpoint but could not establish a trusted HTTPS connection.",
    ],
    [422, "compat_rejected", "The endpoint refused the API key."],
    [
      502,
      "compat_not_found",
      "The endpoint has no model list at this base URL. Check the path, usually ending in /v1.",
    ],
    [
      502,
      "compat_failed",
      "The endpoint answered, but not with a usable model list.",
    ],
    [502, "compat_timeout", "The endpoint did not finish answering in time."],
    [
      422,
      "compat_invalid_models",
      "The endpoint's model list is too long or malformed, so the gateway kept nothing.",
    ],
    [
      422,
      "compat_credential_echo",
      "The endpoint's answer contained the API key; the gateway kept nothing.",
    ],
    [
      422,
      "compat_key_missing",
      "The gateway has no usable key for this account. Edit it and enter the key again.",
    ],
    [
      400,
      "compat_invalid_url",
      "Add a base URL to this account before discovering models.",
    ],
    [
      409,
      "compat_stale",
      "The account changed during discovery. Choose Discover models again.",
    ],
    [
      503,
      "vault_locked",
      "The gateway's vault is locked, so it cannot read the key. Ask its operator to unlock it.",
    ],
    [503, "vault_unavailable", VAULT_WRITE_UNKNOWN_TEXT],
    [
      409,
      "integration_busy",
      "Another change to your OpenAI-compatible accounts is still running. Try again.",
    ],
    [
      401,
      "signed_out",
      "Your session ended. Reload the page and sign in again.",
    ],
    [503, "unavailable", DISCOVERY_FAILED_TEXT],
    [400, "bad_request", DISCOVERY_FAILED_TEXT],
    [403, "forbidden", DISCOVERY_FAILED_TEXT],
    [500, "constructor", DISCOVERY_FAILED_TEXT],
    [500, "something_new", DISCOVERY_FAILED_TEXT],
    [502, undefined, DISCOVERY_FAILED_TEXT],
  ];
  expect(DISCOVERY_FAILED_TEXT).toBe(
    "Models could not be discovered. Try again.",
  );
  accounts = [KEYED];
  const view = await render();
  for (const [status, error, expected] of cases) {
    discoverAnswer = () =>
      Promise.resolve(
        json(status, {
          ...(error ? { error } : {}),
          message: "GATEWAY-TEXT-T1617",
        }),
      );
    await discoverOn("Qwen");
    const note = row("Qwen")?.querySelector('[role="alert"]')?.textContent;
    expect(note, String(error)).toBe(expected);
    expect(row("Qwen")?.querySelector('[role="status"]')).toBeNull();
    expect(document.body.textContent).not.toContain("GATEWAY-TEXT-T1617");
  }
  expect(discovers()).toHaveLength(cases.length);
  act(() => view.root.unmount());
});

test("W-T2: compat_rejected on a row keyless at request time shows the keyless text, even after the reload says keyed", async () => {
  accounts = [KEYLESS];
  const view = await render();
  discoverAnswer = () => {
    // The account gained a key while the discovery ran.
    accounts = [
      { ...KEYLESS, endpoint: { ...KEYLESS.endpoint, apiKeyConfigured: true } },
    ];
    return Promise.resolve(json(422, { error: "compat_rejected" }));
  };
  await discoverOn("Loopback");
  expect(row("Loopback")?.textContent).toContain("Key stored.");
  expect(row("Loopback")?.querySelector('[role="alert"]')?.textContent).toBe(
    "The endpoint refused the request. If it needs an API key, edit the account to add one.",
  );
  act(() => view.root.unmount());
});

test("W-T3: Discover models is disabled without a base URL and while another discovery runs", async () => {
  const noUrl = {
    ...KEYLESS,
    id: "openai-compatible-00000000000c",
    name: "Draft",
    endpoint: { ...KEYLESS.endpoint, baseUrl: "" },
  };
  accounts = [KEYED, KEYLESS, noUrl];
  const view = await render();
  const empty = await discoverItem("Draft");
  expect(empty?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => empty!.click());
  expect(discovers()).toHaveLength(0);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  const answer = held();
  await discoverOn("Qwen");
  expect(discovers()).toHaveLength(1);
  for (const name of ["Loopback", "Qwen"]) {
    const item = await discoverItem(name);
    expect(item?.getAttribute("aria-disabled"), name).toBe("true");
    await act(async () => item!.click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
  }
  expect(discovers()).toHaveLength(1);
  await act(async () => answer(json(200, { models: 2 })));
  for (let i = 0; i < 5; i++) await act(async () => {});
  const after = await discoverItem("Loopback");
  expect(after?.getAttribute("aria-disabled")).toBeNull();
  act(() => view.root.unmount());
});

test("W-T5: unknown_account keeps the row with its text and reloads nothing; any other refusal reloads once", async () => {
  accounts = [KEYED];
  const view = await render();
  discoverAnswer = () =>
    Promise.resolve(json(404, { error: "unknown_account" }));
  const before = listReads();
  await discoverOn("Qwen");
  for (let i = 0; i < 5; i++) await act(async () => {});
  expect(listReads()).toBe(before);
  expect(row("Qwen")).toBeDefined();
  expect(row("Qwen")?.querySelector('[role="alert"]')?.textContent).toBe(
    "The gateway no longer has this account. Reload the page.",
  );

  discoverAnswer = () =>
    Promise.resolve(json(502, { error: "compat_unreachable" }));
  await discoverOn("Qwen");
  for (let i = 0; i < 5; i++) await act(async () => {});
  expect(listReads()).toBe(before + 1);
  expect(discovers()).toHaveLength(2);
  act(() => view.root.unmount());
});
