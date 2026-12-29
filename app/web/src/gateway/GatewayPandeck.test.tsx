// @vitest-environment jsdom
/**
 * Open Pandeck on the gateway page (AISYS-18) over a mocked `open`: the click
 * waits while the gateway answers `preparing` and asks again on the poll
 * timer; only `ready` shows the link (new tab); a refusal shows fixed text
 * and no link; a wait past the cap is a failure; unmounting stops
 * the timer. The page wiring shows the card only with `me.pandeck`. Every
 * value is fake.
 */
import type { GatewayUiPandeck } from "@assistant/shared/gatewayUi";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount } from "../test/mount.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayPage } from "./GatewayPage.tsx";
import {
  GatewayPandeck,
  type GatewayPandeckProps,
  MAX_WAIT_MS,
  POLL_MS,
} from "./GatewayPandeck.tsx";

const PREPARING: GatewayUiPandeck = {
  state: "preparing",
  workspaceId: "ws-1",
  workspaceName: "pandeck",
};
const READY: GatewayUiPandeck = {
  ...PREPARING,
  state: "ready",
  url: "https://pandeck--pandeck--alice.apps.example.test/",
};
const CLICK = { poll: false };
const POLL = { poll: true, workspaceId: PREPARING.workspaceId };

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === label);
const link = () => document.querySelector<HTMLAnchorElement>("a[href]");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function click(label: string) {
  await act(async () => button(label)!.click());
}
async function tick(ms = POLL_MS) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

test("click (under StrictMode): waiting while preparing, then the link once ready, in a new tab", async () => {
  const open = vi
    .fn<GatewayPandeckProps["open"]>()
    .mockResolvedValueOnce(PREPARING)
    .mockResolvedValueOnce(PREPARING)
    .mockResolvedValueOnce(READY);
  // StrictMode, as `main.tsx` renders it: dev runs every effect twice.
  mount(
    <StrictMode>
      <GatewayPandeck open={open} />
    </StrictMode>,
  );
  expect(link()).toBeNull();
  const action = button("Open Pandeck")!;
  await click("Open Pandeck");
  expect(text()).toContain("Preparing your Pandeck (workspace pandeck)");
  expect(button("Open Pandeck")).toBe(action);
  expect(action.disabled).toBe(true);
  expect(action.getAttribute("aria-busy")).toBe("true");
  expect(link()).toBeNull();
  await tick();
  expect(open).toHaveBeenCalledTimes(2);
  expect(link()).toBeNull();
  await tick();
  expect(open).toHaveBeenCalledTimes(3);
  expect(text()).toContain("Your Pandeck is ready (workspace pandeck)");
  expect(link()!.href).toBe(READY.url);
  expect(link()!.target).toBe("_blank");
  expect(link()!.rel).toBe("noopener noreferrer");
  await tick(POLL_MS * 3);
  expect(open).toHaveBeenCalledTimes(3);
  // Only the click may start or create; every later step is a poll.
  expect(open.mock.calls).toEqual([[CLICK], [POLL], [POLL]]);
});

test("a poll that finds the workspace stopped or deleted ends the wait; only Try again starts it again", async () => {
  const open = vi
    .fn<GatewayPandeckProps["open"]>()
    .mockResolvedValueOnce(PREPARING)
    .mockRejectedValueOnce(new GatewayApiError(409, "pandeck_stopped"))
    .mockResolvedValueOnce(READY);
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick(POLL_MS * 3);
  expect(open.mock.calls).toEqual([[CLICK], [POLL]]);
  expect(text()).toContain("stopped or deleted before it was ready");
  expect(link()).toBeNull();
  await click("Try again");
  expect(open.mock.calls).toEqual([[CLICK], [POLL], [CLICK]]);
  expect(link()!.href).toBe(READY.url);
});

test.each([
  ["pandeck_stopping", "workspace is stopping or its build is being canceled"],
  ["pandeck_deleting", "workspace is queued for deletion"],
] as const)(
  "a click refused with %s explains the wait without polling until Try again",
  async (code, message) => {
    const open = vi
      .fn<GatewayPandeckProps["open"]>()
      .mockRejectedValueOnce(new GatewayApiError(409, code))
      .mockResolvedValueOnce(READY);
    mount(<GatewayPandeck open={open} />);
    await click("Open Pandeck");
    expect(text()).toContain(message);
    await tick(POLL_MS * 3);
    expect(open.mock.calls).toEqual([[CLICK]]);
    await click("Try again");
    expect(open.mock.calls).toEqual([[CLICK], [CLICK]]);
    expect(link()!.href).toBe(READY.url);
  },
);

test("a refused create or start can be retried", async () => {
  let answer!: (value: GatewayUiPandeck) => void;
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockRejectedValueOnce(new GatewayApiError(409, "pandeck_failed"))
    .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  expect(text()).toContain("could not create or start");
  expect(text()).toContain("ask the gateway's operator");
  expect(link()).toBeNull();
  const retry = button("Try again")!;
  await click("Try again");
  expect(retry.isConnected).toBe(true);
  expect(retry.disabled).toBe(true);
  expect(retry.getAttribute("aria-busy")).toBe("true");
  await act(async () => answer(READY));
  expect(link()!.href).toBe(READY.url);
});

test.each([
  ["signed_out", 401, "Your session ended."],
  ["session_changed", 409, "Reload the page and check the account"],
  ["pandeck_build_failed", 409, "workspace build failed."],
  ["pandeck_denied", 403, "refused the gateway."],
] as const)("polling stops on %s", async (code, status, message) => {
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockResolvedValueOnce(PREPARING)
    .mockRejectedValue(new GatewayApiError(status, code));
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick(POLL_MS * 3);
  expect(open).toHaveBeenCalledTimes(2);
  expect(text()).toContain(message);
  expect(link()).toBeNull();
  expect(button("Open Pandeck")).toBeUndefined();
  expect(Boolean(button("Try again"))).toBe(code === "pandeck_denied");
});

const unreachable = new GatewayApiError(503, "pandeck_unreachable");

test("an outage waits only after preparing and recovers without another click", async () => {
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockRejectedValueOnce(unreachable)
    .mockResolvedValueOnce(PREPARING)
    .mockRejectedValueOnce(unreachable)
    .mockResolvedValueOnce(READY);
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick();
  expect(open).toHaveBeenCalledTimes(1);
  await click("Try again");
  await tick();
  expect(text()).toContain("Preparing your Pandeck (workspace pandeck)");
  expect(link()).toBeNull();
  await tick();
  expect(link()?.href).toBe(READY.url);
});

test("an outage cannot extend the original wait", async () => {
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockResolvedValueOnce(PREPARING)
    .mockRejectedValue(unreachable);
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick(MAX_WAIT_MS + POLL_MS);
  expect(open).toHaveBeenCalledTimes(1 + MAX_WAIT_MS / POLL_MS);
  expect(text()).toContain("taking longer than expected");
  expect(link()).toBeNull();
});

test("a wait past the cap is a failure, and unmounting stops asking", async () => {
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockResolvedValue(PREPARING);
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick(MAX_WAIT_MS + POLL_MS);
  expect(text()).toContain("taking longer than expected");
  expect(link()).toBeNull();
  const calls = open.mock.calls.length;
  await tick(POLL_MS * 3);
  expect(open).toHaveBeenCalledTimes(calls);

  const again = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockResolvedValue(PREPARING);
  const v = mount(<GatewayPandeck open={again} />);
  await click("Open Pandeck");
  act(() => v.root.unmount());
  await tick(POLL_MS * 3);
  expect(again).toHaveBeenCalledTimes(1);
});

test("the cap is checked when an answer arrives: a pending call keeps waiting, a late ready still shows the link", async () => {
  let answer!: (value: GatewayUiPandeck) => void;
  const open = vi
    .fn<() => Promise<GatewayUiPandeck>>()
    .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  mount(<GatewayPandeck open={open} />);
  await click("Open Pandeck");
  await tick(MAX_WAIT_MS + POLL_MS);
  expect(text()).toContain("Preparing your Pandeck");
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => answer(READY));
  expect(link()?.href).toBe(READY.url);
});

test("the page shows the card only where /api/me offers it", async () => {
  const open = vi.fn<() => Promise<GatewayUiPandeck>>();
  const me = { userId: "u1", email: "alice@example.org", label: "alice" };
  for (const [offered, expected] of [
    [false, null],
    [true, "Pandeck"],
  ] as const) {
    const v = mount();
    await act(async () => {
      v.render(
        <GatewayPage
          state={{
            kind: "signedIn",
            me: offered ? { ...me, pandeck: true } : me,
          }}
          onSignOut={() => {}}
          signingOut={false}
          pandeck={{ open }}
        />,
      );
    });
    expect(
      document
        .querySelector('section[aria-label="Pandeck"]')
        ?.getAttribute("aria-label") ?? null,
    ).toBe(expected);
    expect(Boolean(button("Open Pandeck"))).toBe(offered);
    act(() => v.root.unmount());
  }
  expect(open).not.toHaveBeenCalled();
});
