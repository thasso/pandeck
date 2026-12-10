// @vitest-environment jsdom
/**
 * The gateway page's Forgejo token (Task-1607) over mocked props: nothing
 * where the gateway names no instance; the instance and an add form when no
 * token is stored; a password field emptied as soon as the token is sent; a
 * stored token as its login and date and a fixed text per problem; Check
 * keeping its problem on the row; Replace and Remove (asking first); a fixed
 * text per refusal. The token never reaches the page's text. Every value is
 * fake.
 */
import {
  GATEWAY_UI_FORGEJO_PROBLEMS,
  type GatewayUiForgejo,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { loading, ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayForgejo, type GatewayForgejoProps } from "./GatewayForgejo.tsx";

const TOKEN = "fake-forgejo-web-token-T1607-SENTINEL";
const INSTANCE = "https://git.example.test";
const ADDED_AT = new Date(2026, 11, 2, 9, 30).getTime();
const EMPTY: GatewayUiForgejo = { baseUrl: INSTANCE, configured: false };
const STORED: GatewayUiForgejo = {
  baseUrl: INSTANCE,
  configured: true,
  login: "fake-forgejo-user",
  addedAt: ADDED_AT,
};

function props(over: Partial<GatewayForgejoProps> = {}): GatewayForgejoProps {
  return {
    status: ready<GatewayUiForgejo | null>(EMPTY),
    set: vi.fn(() => Promise.resolve(STORED)),
    check: vi.fn(() => Promise.resolve(STORED)),
    clear: vi.fn(() => Promise.resolve()),
    ...over,
  };
}

const view = (p: GatewayForgejoProps) => mount(<GatewayForgejo {...p} />);

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
const dialogButton = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((b) => b.textContent === label);
const field = () =>
  document.querySelector<HTMLInputElement>("#gateway-forgejo-token");

const MENU = "More actions for the Forgejo token";

async function choose(label: string) {
  await act(async () => button(MENU)!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}

async function typeAndSubmit(value: string, submit = "Add") {
  const input = field()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(submit)!.click());
}

afterEach(() => {
  if (document.body.innerHTML.includes(TOKEN))
    throw new Error("the page showed the token");
});

test("nothing shows where the gateway names no instance, nor before the status is known", () => {
  for (const status of [
    ready<GatewayUiForgejo | null>(null),
    loading<GatewayUiForgejo | null>(),
  ]) {
    const v = view(props({ status }));
    expect(v.container.innerHTML).toBe("");
    act(() => v.root.unmount());
  }
});

test("no token yet: the instance, and Add sends the token and empties the field", async () => {
  const p = props();
  view(p);
  expect(
    document.querySelector('section[aria-label="Forgejo"]'),
  ).not.toBeNull();
  expect(text()).toContain("git.example.test");
  expect(text()).toContain("No Forgejo token yet.");
  expect(field()?.type).toBe("password");
  await typeAndSubmit(`  ${TOKEN}  `);
  expect(p.set).toHaveBeenCalledWith(TOKEN);
  expect(field()?.value ?? "").toBe("");
});

test("a stored token shows its login and date, and a fixed text per problem", () => {
  const v = view(props({ status: ready<GatewayUiForgejo | null>(STORED) }));
  expect(text()).toContain("Token of fake-forgejo-user");
  expect(text()).toContain("Added 2026-12-02");
  expect(text()).toContain("Stored");
  expect(field()).toBeNull();
  act(() => v.root.unmount());
  for (const problem of GATEWAY_UI_FORGEJO_PROBLEMS) {
    const w = view(
      props({
        status: ready<GatewayUiForgejo | null>({ ...STORED, problem }),
      }),
    );
    expect(text()).toContain("Not used");
    expect(text()).toMatch(
      problem === "rejected"
        ? /Forgejo no longer accepts this token/
        : /added for another Forgejo instance/,
    );
    act(() => w.root.unmount());
  }
});

test("Check keeps a rejection on the row until the token changes", async () => {
  const p = props({
    status: ready<GatewayUiForgejo | null>(STORED),
    check: vi.fn(() =>
      Promise.resolve<GatewayUiForgejo>({ ...STORED, problem: "rejected" }),
    ),
  });
  view(p);
  await choose("Check");
  expect(p.check).toHaveBeenCalledTimes(1);
  expect(text()).toMatch(/Forgejo no longer accepts this token/);
  await choose("Replace");
  await typeAndSubmit(TOKEN, "Replace");
  expect(p.set).toHaveBeenCalledWith(TOKEN);
  expect(text()).not.toMatch(/no longer accepts/);
});

test("Remove asks first, then clears", async () => {
  const p = props({ status: ready<GatewayUiForgejo | null>(STORED) });
  view(p);
  await choose("Remove");
  expect(p.clear).not.toHaveBeenCalled();
  expect(text()).toContain("Remove the Forgejo token?");
  await act(async () => dialogButton("Remove")!.click());
  expect(p.clear).toHaveBeenCalledTimes(1);
});

test("a refusal shows only its fixed text", async () => {
  const p = props({
    set: vi.fn(() =>
      Promise.reject(new GatewayApiError(422, "integration_rejected")),
    ),
  });
  view(p);
  await typeAndSubmit(TOKEN);
  expect(text()).toContain(
    "Forgejo did not accept this token. Check it and try again.",
  );
  expect(field()?.value ?? "").toBe("");
});

test("a vault that does not seal says so", async () => {
  view(
    props({
      set: vi.fn(() =>
        Promise.reject(new GatewayApiError(503, "vault_unsealed")),
      ),
    }),
  );
  await typeAndSubmit(TOKEN);
  expect(text()).toContain("does not seal credentials");
});
