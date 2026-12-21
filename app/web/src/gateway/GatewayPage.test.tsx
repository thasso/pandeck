// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GatewayPage } from "./GatewayPage.tsx";

/**
 * A lazy integration section whose chunk fails to load (Task-1573): the page
 * says so in place of the sections and keeps its header, sign-out and the
 * eager sections, instead of unmounting the whole root.
 */

// The Google section's chunk cannot be fetched.
vi.mock("./GatewayGoogle.tsx", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

test("a section chunk that fails to load leaves the rest of the page up", async () => {
  const caught: unknown[] = [];
  const uncaught: unknown[] = [];
  const pending = () => new Promise<never>(() => {});
  await act(async () => {
    root = createRoot(host, {
      onCaughtError: (error) => caught.push(error),
      onUncaughtError: (error) => uncaught.push(error),
    });
    root.render(
      <GatewayPage
        state={{
          kind: "signedIn",
          me: {
            userId: "u_abc",
            email: "person@example.org",
            label: "person@example.org",
          },
        }}
        onSignOut={() => {}}
        signingOut={false}
        accounts={{
          accounts: { status: "loading" },
          login: {
            dialog: null,
            open: () => {},
            submit: pending,
            cancel: () => {},
            close: () => {},
          },
          remove: pending,
          saveCompat: pending,
          discoverCompat: pending,
        }}
        google={{
          status: { status: "loading" },
          clear: pending,
          connect: pending,
        }}
        clients={{
          clients: { status: "loading" },
          createCode: pending,
          revoke: pending,
          mintMcpToken: pending,
          revokeMcpToken: pending,
          reload: () => {},
        }}
        requests={{ fetchRequests: pending }}
      />,
    );
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.textContent).toContain(
      "The integration sections could not be loaded. Reload the page to try again.",
    );
  });
  expect(uncaught).toEqual([]);
  expect(caught).toHaveLength(1);
  expect(host.textContent).not.toContain("Loading integrations…");
  const headings = [...host.querySelectorAll("h2")].map((h) =>
    h.textContent?.trim(),
  );
  expect(headings).toEqual(["Accounts", "Clients", "Requests"]);
  expect(host.textContent).toContain("person@example.org");
  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.some((b) => b.getAttribute("aria-label") === "Sign out")).toBe(
    true,
  );
  expect(buttons.some((b) => b.textContent === "Reload")).toBe(true);
});
