// @vitest-environment jsdom
/**
 * The gateway page's Google connection (Task-1573) over mocked props: nothing
 * where the gateway does not offer Google, Connect Google starting once and
 * handing its URL to `navigate`, the connected row with the account's email
 * and the areas it GRANTED and is missing, a fixed text per stored problem
 * and per callback code, Disconnect asking first, and a start and a
 * Disconnect never overlapping.
 */
import {
  GATEWAY_UI_GOOGLE_CONNECT_CODES,
  GATEWAY_UI_GOOGLE_PROBLEMS,
  type GatewayUiGoogle,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { expect, test, vi } from "vitest";
import { failed, loading, ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayGoogle, type GatewayGoogleProps } from "./GatewayGoogle.tsx";

/** A synthetic authorize URL; the page only hands it to `navigate`. */
const AUTHORIZE =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=FAKE_CLIENT&state=FAKE_STATE";

const NOT_CONNECTED: GatewayUiGoogle = { offered: true, connected: false };
const CONNECTED: GatewayUiGoogle = {
  offered: true,
  connected: true,
  email: "fake.user@example.test",
  granted: ["gmail", "drive", "calendar", "meet"],
};

function props(over: Partial<GatewayGoogleProps> = {}) {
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

const MENU = "More actions for the Google connection";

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

test("nothing shows where Google is not offered, nor before the status is known", () => {
  for (const status of [
    ready<GatewayUiGoogle>({ offered: false, connected: false }),
    loading<GatewayUiGoogle>(),
  ]) {
    const view = mount(<GatewayGoogle {...props({ status })} />);
    expect(view.container.innerHTML).toBe("");
    act(() => view.root.unmount());
  }
});

test("a failed load shows its own text in the section", () => {
  mount(<GatewayGoogle {...props({ status: failed("unavailable") })} />);
  expect(document.querySelector('section[aria-label="Google"]')).not.toBeNull();
  expect(text()).toContain("The Google connection could not be loaded.");
});

test("not connected: Connect Google starts once, stays busy and hands the URL to navigate", async () => {
  const start = held<string>();
  const p = props({ connect: vi.fn(() => start.promise) });
  mount(<GatewayGoogle {...p} />);
  expect(text()).toContain("No Google connection yet.");
  expect(document.querySelectorAll("input")).toHaveLength(0);
  await act(async () => button("Connect Google")!.click());
  expect(button("Connect Google")!.disabled).toBe(true);
  await act(async () => button("Connect Google")!.click());
  expect(p.connect).toHaveBeenCalledTimes(1);
  await act(async () => start.resolve(AUTHORIZE));
  expect(p.navigate).toHaveBeenCalledTimes(1);
  expect(p.navigate).toHaveBeenCalledWith(AUTHORIZE);
  // The browser is leaving: the button does not come back.
  expect(button("Connect Google")!.disabled).toBe(true);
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
    [new Error("network"), "Connect Google could not start. Try again."],
  ];
  for (const [err, note] of cases) {
    const p = props({ connect: vi.fn(() => Promise.reject(err)) });
    const view = mount(<GatewayGoogle {...p} />);
    await act(async () => button("Connect Google")!.click());
    expect(text()).toContain(note);
    expect(p.navigate).not.toHaveBeenCalled();
    expect(button("Connect Google")!.disabled).toBe(false);
    act(() => view.root.unmount());
  }
});

test("connected reads as the account's email with every area granted", () => {
  mount(<GatewayGoogle {...props({ status: ready(CONNECTED) })} />);
  expect(text()).toContain("Connected as fake.user@example.test");
  expect(text()).toContain("Granted: Gmail, Drive, Calendar and Meet.");
  expect(text()).not.toContain("Not granted");
  expect(button("Connect Google")).toBeUndefined();
});

test("a partial grant names the granted and the missing areas (AC10)", () => {
  mount(
    <GatewayGoogle
      {...props({
        status: ready({ ...CONNECTED, granted: ["drive", "calendar"] }),
      })}
    />,
  );
  expect(text()).toContain(
    "Granted: Drive and Calendar. Not granted: Gmail and Meet. Connect again to grant them.",
  );
});

test("one missing area reads as it; none granted reads only the missing ones; no email reads as your Google account", () => {
  const view = mount(
    <GatewayGoogle
      {...props({
        status: ready({
          ...CONNECTED,
          granted: ["gmail", "drive", "calendar"],
        }),
      })}
    />,
  );
  expect(text()).toContain(
    "Granted: Gmail, Drive and Calendar. Not granted: Meet. Connect again to grant it.",
  );
  act(() => view.root.unmount());
  mount(
    <GatewayGoogle
      {...props({ status: ready({ offered: true, connected: true }) })}
    />,
  );
  expect(text()).toContain("Connected as your Google account");
  expect(text()).not.toContain("Granted:");
  expect(text()).toContain(
    "Not granted: Gmail, Drive, Calendar and Meet. Connect again to grant them.",
  );
});

test("Connect again on a stored connection starts the connect", async () => {
  const p = props({ status: ready(CONNECTED) });
  mount(<GatewayGoogle {...p} />);
  await choose("Connect again");
  expect(p.connect).toHaveBeenCalledTimes(1);
  expect(p.navigate).toHaveBeenCalledWith(AUTHORIZE);
});

test.each([...GATEWAY_UI_GOOGLE_PROBLEMS])(
  "the %s problem shows its fixed text and stays removable",
  async (problem) => {
    mount(
      <GatewayGoogle
        {...props({ status: ready({ ...NOT_CONNECTED, problem }) })}
      />,
    );
    expect(text()).toContain("Unavailable");
    expect(text()).not.toContain("No Google connection yet.");
    expect(text()).toMatch(
      /vault is locked|vault did not answer|cannot be read|no longer accepts/,
    );
    expect(await itemDisabled("Disconnect")).toBe(false);
  },
);

/** One fixed text per callback code; the Record in the component is typed. */
const CALLBACK_TEXT: [string, RegExp][] = [
  ["account_mismatch", /different Google account than the one you sign in/],
  ["not_configured", /not set up to finish Google connections/],
  ["unavailable", /Google or the gateway's vault could not be reached/],
  ["signed_out", /session ended before Google answered/],
  ["expired", /took too long or was started in another browser/],
  ["failed", /Connecting Google did not finish/],
  ["denied", /Access was not granted on Google's page/],
];

test("the callback table covers every fixed code", () => {
  expect(CALLBACK_TEXT.map(([code]) => code).sort()).toEqual(
    [...GATEWAY_UI_GOOGLE_CONNECT_CODES].sort(),
  );
});

test.each(CALLBACK_TEXT)(
  "the %s callback shows its fixed text, and a stored connection still reads connected",
  (code, note) => {
    mount(
      <GatewayGoogle
        {...props({
          status: ready(CONNECTED),
          callback: code as (typeof GATEWAY_UI_GOOGLE_CONNECT_CODES)[number],
        })}
      />,
    );
    expect(text()).toMatch(note);
    expect(text()).toContain("Connected as fake.user@example.test");
  },
);

test("the unavailable note makes no claim about the outcome and points to the status", () => {
  // A connect the edge stopped waiting for may still finish in the vault.
  mount(<GatewayGoogle {...props({ callback: "unavailable" })} />);
  expect(text()).toContain(
    "Google or the gateway's vault could not be reached. Reload the page to see whether the connection was kept, and connect again if it was not.",
  );
  expect(text()).not.toMatch(/was not kept|not stored|nothing was/);
});

test("the callback's note stays until the user acts", async () => {
  mount(<GatewayGoogle {...props({ callback: "account_mismatch" })} />);
  expect(text()).toContain("different Google account");
  await act(async () => button("Connect Google")!.click());
  expect(text()).not.toContain("different Google account");
});

test("Disconnect asks first, says Google keeps the grant, and clears only after confirming", async () => {
  const p = props({ status: ready(CONNECTED) });
  mount(<GatewayGoogle {...p} />);
  await choose("Disconnect");
  expect(p.clear).not.toHaveBeenCalled();
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(dialog()?.textContent).toContain("Disconnect Google?");
  expect(dialog()?.textContent).toContain("Google keeps the grant");
  await act(async () => dialogButton("Cancel")!.click());
  expect(dialog()).toBeNull();
  expect(p.clear).not.toHaveBeenCalled();
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(p.clear).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});

test("a refused Disconnect shows its fixed text in the dialog", async () => {
  const p = props({
    status: ready(CONNECTED),
    clear: vi.fn(() =>
      Promise.reject(new GatewayApiError(409, "integration_busy")),
    ),
  });
  mount(<GatewayGoogle {...p} />);
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Another change to this connection is still running. Try again.",
  );
});

test("while a Disconnect runs no connect starts; while a start runs Disconnect cannot", async () => {
  const removing = held<void>();
  const p = props({
    status: ready(CONNECTED),
    clear: vi.fn(() => removing.promise),
  });
  const view = mount(<GatewayGoogle {...p} />);
  await choose("Disconnect");
  await act(async () => dialogButton("Disconnect")!.click());
  expect(dialogButton("Disconnect")!.disabled).toBe(true);
  expect(await itemDisabled("Connect again")).toBe(true);
  expect(p.connect).not.toHaveBeenCalled();
  await act(async () => removing.resolve());
  act(() => view.root.unmount());

  const starting = held<string>();
  const q = props({
    status: ready(CONNECTED),
    connect: vi.fn(() => starting.promise),
  });
  mount(<GatewayGoogle {...q} />);
  await choose("Connect again");
  expect(await itemDisabled("Disconnect")).toBe(true);
  expect(await itemDisabled("Connect again")).toBe(true);
  expect(q.clear).not.toHaveBeenCalled();
});

test("Back from Google into the cached page abandons the start; the controls work again", async () => {
  const p = props();
  mount(<GatewayGoogle {...p} />);
  await act(async () => button("Connect Google")!.click());
  expect(button("Connect Google")!.disabled).toBe(true);
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: true });
  await act(async () => window.dispatchEvent(event));
  expect(button("Connect Google")!.disabled).toBe(false);
});
