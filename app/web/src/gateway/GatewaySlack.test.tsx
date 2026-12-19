// @vitest-environment jsdom
/**
 * The gateway page's Slack connection (Task-1453) over mocked props: nothing
 * where the gateway does not offer Slack, the button starting the sign-in
 * once and handing its URL to `navigate`, the connected row with and without
 * the workspace's name, a fixed text per stored problem and per callback
 * code, Disconnect asking first, and a start and a Disconnect never
 * overlapping. A gateway taking pasted user tokens (Task-1620) shows the
 * paste card instead: the password field, emptied as the token is sent, one
 * save at a time, a fixed text per refusal, Replace and Remove (asking
 * first), and never the sign-in.
 */
import {
  GATEWAY_UI_SLACK_CONNECT_CODES,
  GATEWAY_UI_SLACK_PROBLEMS,
  type GatewayUiError,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { failed, loading, ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewaySlack, type GatewaySlackProps } from "./GatewaySlack.tsx";

/** A synthetic authorize URL; the page only hands it to `navigate`. */
const AUTHORIZE =
  "https://slack.com/oauth/v2/authorize?client_id=FAKE_CLIENT&state=FAKE_STATE";

const NOT_CONNECTED = { offered: true, connected: false };
const CONNECTED = { offered: true, connected: true, teamName: "Fake Team" };

function props(over: Partial<GatewaySlackProps> = {}) {
  return {
    status: ready(NOT_CONNECTED),
    clear: vi.fn(() => Promise.resolve()),
    connect: vi.fn(() => Promise.resolve(AUTHORIZE)),
    navigate: vi.fn(),
    ...over,
  };
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
const dialogButton = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((b) => b.textContent === label);

const MENU = "More actions for the Slack connection";

/** Opens the connection's ⋯ menu and answers its item `label`. */
async function menuItem(label: string): Promise<HTMLElement> {
  await act(async () => button(MENU)!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  return item!;
}

async function choose(label: string) {
  const item = await menuItem(label);
  await act(async () => item.click());
}

/** Whether the menu item `label` is disabled; closes the menu again. */
async function itemDisabled(label: string): Promise<boolean> {
  const item = await menuItem(label);
  const disabled =
    item.getAttribute("aria-disabled") === "true" ||
    item.hasAttribute("data-disabled");
  await act(async () => button(MENU)!.click());
  return disabled;
}

/** A promise and the function settling it, for holding a write open. */
function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("nothing shows where Slack is not offered, nor before the status is known", () => {
  for (const status of [
    ready({ offered: false, connected: false }),
    loading<{ offered: boolean; connected: boolean }>(),
  ]) {
    const view = mount(<GatewaySlack {...props({ status })} />);
    expect(view.container.innerHTML).toBe("");
    act(() => view.root.unmount());
  }
});

test("a failed load shows its own text in the section", () => {
  mount(<GatewaySlack {...props({ status: failed("unavailable") })} />);
  expect(document.querySelector('section[aria-label="Slack"]')).not.toBeNull();
  expect(text()).toContain("The Slack connection could not be loaded.");
});

test("not connected: the button starts the sign-in once, stays busy and hands the URL to navigate", async () => {
  const start = held<string>();
  const p = props({ connect: vi.fn(() => start.promise) });
  mount(<GatewaySlack {...p} />);
  expect(text()).toContain("No Slack connection yet.");
  expect(document.querySelectorAll("input")).toHaveLength(0);
  await act(async () => button("Sign in with Slack")!.click());
  expect(button("Sign in with Slack")!.disabled).toBe(true);
  await act(async () => button("Sign in with Slack")!.click());
  expect(p.connect).toHaveBeenCalledTimes(1);
  await act(async () => start.resolve(AUTHORIZE));
  expect(p.navigate).toHaveBeenCalledTimes(1);
  expect(p.navigate).toHaveBeenCalledWith(AUTHORIZE);
  // The browser is leaving: the button does not come back.
  expect(button("Sign in with Slack")!.disabled).toBe(true);
});

test("a refused start shows its fixed text and the button again", async () => {
  const cases: [unknown, string][] = [
    [
      new GatewayApiError(503, "unavailable"),
      "The gateway has too many sign-ins in progress. Try again in a few minutes.",
    ],
    [
      new GatewayApiError(401, "signed_out"),
      "Your session ended. Reload the page and sign in again.",
    ],
    [new Error("network"), "Sign in with Slack could not start. Try again."],
  ];
  for (const [err, note] of cases) {
    const p = props({ connect: vi.fn(() => Promise.reject(err)) });
    const view = mount(<GatewaySlack {...p} />);
    await act(async () => button("Sign in with Slack")!.click());
    expect(text()).toContain(note);
    expect(p.navigate).not.toHaveBeenCalled();
    expect(button("Sign in with Slack")!.disabled).toBe(false);
    act(() => view.root.unmount());
  }
});

test("connected reads as the workspace's name, or as your Slack workspace without one", async () => {
  const view = mount(<GatewaySlack {...props({ status: ready(CONNECTED) })} />);
  expect(text()).toContain("Connected to Fake Team");
  expect(text()).toContain("Connected");
  expect(button("Sign in with Slack")).toBeUndefined();
  act(() => view.root.unmount());
  mount(
    <GatewaySlack
      {...props({ status: ready({ offered: true, connected: true }) })}
    />,
  );
  expect(text()).toContain("Connected to your Slack workspace");
});

test("Sign in again on a stored connection starts the sign-in", async () => {
  const p = props({ status: ready(CONNECTED) });
  mount(<GatewaySlack {...p} />);
  await choose("Sign in again");
  expect(p.connect).toHaveBeenCalledTimes(1);
  expect(p.navigate).toHaveBeenCalledWith(AUTHORIZE);
});

test.each([...GATEWAY_UI_SLACK_PROBLEMS])(
  "the %s problem shows its fixed text and stays removable",
  async (problem) => {
    mount(
      <GatewaySlack
        {...props({ status: ready({ ...NOT_CONNECTED, problem }) })}
      />,
    );
    expect(text()).toContain("Unavailable");
    expect(text()).not.toContain("No Slack connection yet.");
    expect(text()).toMatch(
      /vault is locked|vault did not answer|cannot be read|no longer accepts/,
    );
    expect(await itemDisabled("Disconnect")).toBe(false);
  },
);

/** One fixed text per callback code; the Record in the component is typed. */
const CALLBACK_TEXT: [string, RegExp][] = [
  ["rejected", /Slack did not accept the sign-in/],
  ["unreachable", /Slack could not be reached/],
  ["team_mismatch", /different Slack workspace than this gateway's/],
  ["not_configured", /not set up to finish Slack sign-ins/],
  ["vault_locked", /vault is locked, so the sign-in could not be kept/],
  ["vault_unavailable", /may still complete\. Reload the page/],
  ["busy", /Another change to this connection was still running/],
  ["tools_unavailable", /does not run the Slack tools/],
  ["signed_out", /session ended before Slack answered/],
  ["expired", /took too long or was started in another browser/],
  ["failed", /The sign-in with Slack did not finish/],
  ["denied", /Access was not granted on Slack's page/],
];

test("the callback table covers every fixed code", () => {
  expect(CALLBACK_TEXT.map(([code]) => code).sort()).toEqual(
    [...GATEWAY_UI_SLACK_CONNECT_CODES].sort(),
  );
});

test.each(CALLBACK_TEXT)(
  "the %s callback shows its fixed text, and a stored connection still reads connected",
  (code, note) => {
    mount(
      <GatewaySlack
        {...props({
          status: ready(CONNECTED),
          callback: code as (typeof GATEWAY_UI_SLACK_CONNECT_CODES)[number],
        })}
      />,
    );
    expect(text()).toMatch(note);
    expect(text()).toContain("Connected to Fake Team");
  },
);

test("the callback's note stays until the user acts", async () => {
  mount(<GatewaySlack {...props({ callback: "team_mismatch" })} />);
  expect(text()).toContain("different Slack workspace");
  await act(async () => button("Sign in with Slack")!.click());
  expect(text()).not.toContain("different Slack workspace");
});

test("Disconnect asks first and clears only after confirming", async () => {
  const p = props({ status: ready(CONNECTED) });
  mount(<GatewaySlack {...p} />);
  await choose("Disconnect");
  expect(p.clear).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Disconnect Slack?",
  );
  await act(async () => dialogButton("Cancel")!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(p.clear).not.toHaveBeenCalled();
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(p.clear).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("a refused Disconnect shows its fixed text in the dialog", async () => {
  const p = props({
    status: ready(CONNECTED),
    clear: vi.fn(() =>
      Promise.reject(new GatewayApiError(409, "integration_busy")),
    ),
  });
  mount(<GatewaySlack {...p} />);
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Another change to this connection is still running. Try again.",
  );
});

test("while a Disconnect runs no sign-in starts; while a start runs Disconnect cannot", async () => {
  const removing = held<void>();
  const p = props({
    status: ready(CONNECTED),
    clear: vi.fn(() => removing.promise),
  });
  const view = mount(<GatewaySlack {...p} />);
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(dialogButton("Disconnect")!.disabled).toBe(true);
  expect(await itemDisabled("Sign in again")).toBe(true);
  expect(p.connect).not.toHaveBeenCalled();
  await act(async () => removing.resolve());
  act(() => view.root.unmount());

  const starting = held<string>();
  const q = props({
    status: ready(CONNECTED),
    connect: vi.fn(() => starting.promise),
  });
  mount(<GatewaySlack {...q} />);
  await choose("Sign in again");
  expect(await itemDisabled("Disconnect")).toBe(true);
  expect(await itemDisabled("Sign in again")).toBe(true);
  expect(q.clear).not.toHaveBeenCalled();
});

test("Back from Slack into the cached page abandons the start; the controls work again", async () => {
  const p = props();
  mount(<GatewaySlack {...p} />);
  await act(async () => button("Sign in with Slack")!.click());
  expect(button("Sign in with Slack")!.disabled).toBe(true);
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: true });
  await act(async () => window.dispatchEvent(event));
  expect(button("Sign in with Slack")!.disabled).toBe(false);
});

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const PASTED = "xoxp-t1620-web-0001";
const PASTE_EMPTY = { offered: true, paste: true as const, connected: false };
const PASTE_STORED = {
  offered: true,
  paste: true as const,
  connected: true,
  teamName: "Fake Team",
};
const PASTE_MENU = "More actions for the Slack token";

function pasteProps(over: Partial<GatewaySlackProps> = {}) {
  return props({
    status: ready(PASTE_EMPTY),
    save: vi.fn(() => Promise.resolve()),
    ...over,
  });
}

const tokenField = () =>
  document.querySelector<HTMLInputElement>("#gateway-slack-token");

async function type(value: string) {
  const input = tokenField()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function typeAndSave(value: string) {
  await type(value);
  await act(async () => button("Save")!.click());
}

async function choosePaste(label: string) {
  await act(async () => button(PASTE_MENU)!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}

afterEach(() => {
  // Whatever happened, the pasted token is nowhere on the page.
  if (document.body.innerHTML.includes(PASTED))
    throw new Error("the page showed the token");
});

test.each([PASTE_EMPTY, PASTE_STORED])(
  "paste mode reports failed status refresh while preserving cached state (%s)",
  (cached) => {
    mount(
      <GatewaySlack
        {...pasteProps({ status: failed("load failed", cached) })}
      />,
    );
    expect(text()).toContain(
      "The Slack connection could not be loaded. Reload the page to try again.",
    );
    expect(text()).toContain(
      cached === PASTE_EMPTY ? "No Slack token yet." : "Connected to Fake Team",
    );
  },
);

test("paste mode: the field shows only with paste, never the sign-in; without paste no field", () => {
  const view = mount(<GatewaySlack {...pasteProps()} />);
  expect(text()).toContain("No Slack token yet.");
  expect(
    document.querySelector('form[aria-label="Add a Slack token"]'),
  ).not.toBeNull();
  expect(tokenField()!.type).toBe("password");
  expect(tokenField()!.maxLength).toBe(300);
  expect(tokenField()!.autocomplete).toBe("off");
  expect(button("Sign in with Slack")).toBeUndefined();
  act(() => view.root.unmount());

  mount(<GatewaySlack {...props({ save: vi.fn() })} />);
  expect(tokenField()).toBeNull();
  expect(button("Sign in with Slack")).toBeDefined();
});

test("a paste is trimmed, sent once, and the field is emptied as it is sent", async () => {
  const saving = held<void>();
  const p = pasteProps({ save: vi.fn(() => saving.promise) });
  mount(<GatewaySlack {...p} />);
  await typeAndSave(`  ${PASTED}\n`);
  expect(tokenField()!.value).toBe("");
  expect(button("Save")!.disabled).toBe(true);
  // Enter in the field submits past the disabled button: still one save,
  // and the field is emptied all the same.
  await type(PASTED);
  await act(async () => tokenField()!.form!.requestSubmit());
  expect(tokenField()!.value).toBe("");
  expect(p.save).toHaveBeenCalledTimes(1);
  expect(p.save).toHaveBeenCalledWith(PASTED);
  await act(async () => saving.resolve());
  expect(button("Save")!.disabled).toBe(false);
  expect(p.connect).not.toHaveBeenCalled();
});

test("an empty field sends nothing", async () => {
  const p = pasteProps();
  mount(<GatewaySlack {...p} />);
  await typeAndSave("   ");
  expect(p.save).not.toHaveBeenCalled();
});

/** One fixed text per paste refusal. */
const PASTE_REFUSALS: [GatewayUiError["error"], RegExp][] = [
  ["integration_invalid", /not a Slack user token/],
  ["bad_request", /not a Slack user token/],
  ["integration_rejected", /Slack did not accept this token/],
  [
    "integration_team_mismatch",
    /different Slack workspace than this gateway's/,
  ],
  ["integration_unreachable", /Slack could not be reached/],
  ["vault_locked", /vault is locked/],
  ["vault_unavailable", /may still complete\. Reload the page/],
  ["vault_unsealed", /does not seal credentials/],
  ["integration_busy", /Another change to your Slack token is still running/],
  ["integration_not_configured", /no longer takes Slack tokens/],
  ["tools_unavailable", /does not run the Slack tools/],
  ["signed_out", /Your session ended/],
];

test.each(PASTE_REFUSALS)(
  "a %s refusal shows its fixed text; the field stays empty",
  async (code, note) => {
    const p = pasteProps({
      save: vi.fn(() => Promise.reject(new GatewayApiError(400, code))),
    });
    mount(<GatewaySlack {...p} />);
    await typeAndSave(PASTED);
    expect(text()).toMatch(note);
    expect(tokenField()!.value).toBe("");
    expect(button("Save")!.disabled).toBe(false);
  },
);

test("any other failure shows the fallback text", async () => {
  const p = pasteProps({
    save: vi.fn(() => Promise.reject(new Error("network"))),
  });
  mount(<GatewaySlack {...p} />);
  await typeAndSave(PASTED);
  expect(text()).toContain("The token could not be added. Try again.");
});

test("a stored token reads as its workspace, with Replace and Remove; a problem keeps Remove", async () => {
  const p = pasteProps({ status: ready(PASTE_STORED) });
  const view = mount(<GatewaySlack {...p} />);
  expect(text()).toContain("Connected to Fake Team");
  expect(tokenField()).toBeNull();
  await choosePaste("Replace token");
  expect(
    document.querySelector('form[aria-label="Replace the Slack token"]'),
  ).not.toBeNull();
  await typeAndSave(PASTED);
  expect(p.save).toHaveBeenCalledWith(PASTED);
  expect(tokenField()).toBeNull();
  act(() => view.root.unmount());

  mount(
    <GatewaySlack
      {...pasteProps({
        status: ready({ ...PASTE_EMPTY, problem: "rejected" as const }),
      })}
    />,
  );
  expect(text()).toContain("Slack no longer accepts this token");
  expect(text()).not.toContain("No Slack token yet.");
});

test("Remove asks first and clears only after confirming", async () => {
  const p = pasteProps({ status: ready(PASTE_STORED) });
  mount(<GatewaySlack {...p} />);
  await choosePaste("Remove");
  expect(p.clear).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Remove the Slack token?",
  );
  await act(async () => dialogButton("Cancel")!.click());
  expect(p.clear).not.toHaveBeenCalled();
  await choosePaste("Remove");
  await act(async () => dialogButton("Remove")!.click());
  expect(p.clear).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("a refused Remove shows its fixed text in the dialog", async () => {
  const p = pasteProps({
    status: ready(PASTE_STORED),
    clear: vi.fn(() =>
      Promise.reject(new GatewayApiError(503, "vault_locked")),
    ),
  });
  mount(<GatewaySlack {...p} />);
  await choosePaste("Remove");
  await act(async () => dialogButton("Remove")!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "The gateway's vault is locked.",
  );
});
