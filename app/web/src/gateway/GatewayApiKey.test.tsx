// @vitest-environment jsdom
/**
 * The gateway page's Context7 and Brave Search keys (Task-1609) and Tempo
 * API token (Task-1608) over mocked
 * props: nothing where the gateway does not offer the service; an add form
 * when no key is stored; a password field emptied as soon as the key is
 * sent and never filled again; a stored key as its date and a fixed text
 * per problem; Check keeping its problem on the row; Replace and Remove
 * (asking first); a fixed text per refusal naming the service. The key
 * never reaches the page's text. Every value is fake.
 */
import {
  GATEWAY_UI_API_KEY_PROBLEMS,
  type GatewayUiApiKey,
} from "@assistant/shared/gatewayUi";
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { loading, ready } from "../lib/loadState.ts";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayApiKey, type GatewayApiKeyProps } from "./GatewayApiKey.tsx";

const KEY = "fake-keyed-web-key-T1609-SENTINEL";
const ADDED_AT = new Date(2026, 11, 2, 9, 30).getTime();
const EMPTY: GatewayUiApiKey = { configured: false };
const STORED: GatewayUiApiKey = { configured: true, addedAt: ADDED_AT };

function props(over: Partial<GatewayApiKeyProps> = {}): GatewayApiKeyProps {
  return {
    service: "context7",
    status: ready<GatewayUiApiKey | null>(EMPTY),
    set: vi.fn(() => Promise.resolve(STORED)),
    check: vi.fn(() => Promise.resolve(STORED)),
    clear: vi.fn(() => Promise.resolve()),
    ...over,
  };
}

const view = (p: GatewayApiKeyProps) => mount(<GatewayApiKey {...p} />);

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
const dialogButton = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((b) => b.textContent === label);
const field = (service = "context7") =>
  document.querySelector<HTMLInputElement>(`#gateway-${service}-key`);

async function choose(menu: string, label: string) {
  await act(async () => button(menu)!.click());
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((node) => node.textContent === label);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}

async function typeAndSubmit(value: string, submit = "Add", service?: string) {
  const input = field(service)!;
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
  if (document.body.innerHTML.includes(KEY))
    throw new Error("the page showed the key");
});

test("nothing shows where the gateway does not offer the service, nor before the status is known", () => {
  for (const status of [
    ready<GatewayUiApiKey | null>(null),
    loading<GatewayUiApiKey | null>(),
  ]) {
    const v = view(props({ status }));
    expect(v.container.innerHTML).toBe("");
    act(() => v.root.unmount());
  }
});

test("no key yet: Add sends the key, empties the field and never fills it again", async () => {
  let finish = (_answer: GatewayUiApiKey) => {};
  const p = props({
    set: vi.fn(
      () =>
        new Promise<GatewayUiApiKey>((resolve) => {
          finish = resolve;
        }),
    ),
  });
  view(p);
  expect(
    document.querySelector('section[aria-label="Context7"]'),
  ).not.toBeNull();
  expect(text()).toContain("No Context7 key yet.");
  const input = field();
  expect(input?.type).toBe("password");
  expect(input?.maxLength).toBe(600);
  await typeAndSubmit(`  ${KEY}  `);
  expect(p.set).toHaveBeenCalledWith(KEY);
  // Emptied while the set is still running, and still empty after it.
  expect(field()?.value ?? "").toBe("");
  await act(async () => finish(STORED));
  expect(field()?.value ?? "").toBe("");
});

test("an empty field sends nothing", async () => {
  const p = props();
  view(p);
  await typeAndSubmit("   ");
  expect(p.set).not.toHaveBeenCalled();
});

test("a stored key shows its date, and a fixed text per problem", () => {
  const v = view(props({ status: ready<GatewayUiApiKey | null>(STORED) }));
  expect(text()).toContain("Context7 API key");
  expect(text()).toContain("Added 2026-12-02");
  expect(text()).toContain("Stored");
  expect(field()).toBeNull();
  act(() => v.root.unmount());
  for (const problem of GATEWAY_UI_API_KEY_PROBLEMS) {
    const w = view(
      props({
        status: ready<GatewayUiApiKey | null>({ ...STORED, problem }),
      }),
    );
    expect(text()).toContain("Not used");
    expect(text()).toMatch(
      problem === "rejected"
        ? /Context7 no longer accepts this key/
        : /can no longer read this key/,
    );
    act(() => w.root.unmount());
  }
});

test("Check keeps a rejection on the row until the key changes", async () => {
  const p = props({
    status: ready<GatewayUiApiKey | null>(STORED),
    check: vi.fn(() =>
      Promise.resolve<GatewayUiApiKey>({ ...STORED, problem: "rejected" }),
    ),
  });
  view(p);
  const menu = "More actions for the Context7 key";
  await choose(menu, "Check");
  expect(p.check).toHaveBeenCalledTimes(1);
  expect(text()).toMatch(/Context7 no longer accepts this key/);
  await choose(menu, "Replace");
  await typeAndSubmit(KEY, "Replace");
  expect(p.set).toHaveBeenCalledWith(KEY);
  expect(text()).not.toMatch(/no longer accepts/);
});

test("Remove asks first, then clears", async () => {
  const p = props({
    service: "brave",
    status: ready<GatewayUiApiKey | null>(STORED),
  });
  view(p);
  await choose("More actions for the Brave Search key", "Remove");
  expect(p.clear).not.toHaveBeenCalled();
  expect(text()).toContain("Remove the Brave Search key?");
  await act(async () => dialogButton("Remove")!.click());
  expect(p.clear).toHaveBeenCalledTimes(1);
});

test("a refusal shows only its fixed text, naming the service", async () => {
  const p = props({
    service: "brave",
    set: vi.fn(() =>
      Promise.reject(new GatewayApiError(422, "integration_rejected")),
    ),
  });
  view(p);
  expect(
    document.querySelector('section[aria-label="Brave Search"]'),
  ).not.toBeNull();
  await typeAndSubmit(KEY, "Add", "brave");
  expect(text()).toContain(
    "Brave Search did not accept this key. Check it and try again.",
  );
  expect(field("brave")?.value ?? "").toBe("");
});

test("the Tempo card names the token's only destination, its scopes and a refusal naming Tempo (Task-1608)", async () => {
  const p = props({
    service: "tempo",
    set: vi.fn(() =>
      Promise.reject(new GatewayApiError(422, "integration_rejected")),
    ),
  });
  view(p);
  expect(document.querySelector('section[aria-label="Tempo"]')).not.toBeNull();
  expect(text()).toContain(
    "Your Tempo API token lets Pandeck's Tempo tools read and write your worklogs through this gateway. The gateway sends it to api.tempo.io only.",
  );
  expect(text()).toContain(
    "with the scopes to view and manage worklogs and to view accounts",
  );
  await typeAndSubmit(KEY, "Add", "tempo");
  expect(p.set).toHaveBeenCalledWith(KEY);
  expect(text()).toContain(
    "Tempo did not accept this key. Check it and try again.",
  );
  expect(field("tempo")?.value ?? "").toBe("");
  expect(text()).not.toContain(KEY);
});

test("a vault that does not seal says so", async () => {
  view(
    props({
      set: vi.fn(() =>
        Promise.reject(new GatewayApiError(503, "vault_unsealed")),
      ),
    }),
  );
  await typeAndSubmit(KEY);
  expect(text()).toContain("does not seal credentials");
});
