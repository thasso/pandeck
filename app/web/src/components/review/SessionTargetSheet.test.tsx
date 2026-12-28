// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionListItem } from "@assistant/shared";
import { SessionTargetSheet } from "./SessionTargetSheet.tsx";

/**
 * The one picker every comment hand-off goes through. What it owes the reader:
 * the object's own action back when it took that slot, a recipient that stays
 * the one they picked, a real radio group, and an All that reads the archive
 * instead of claiming there is nothing there.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

if (!window.matchMedia)
  window.matchMedia = (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as typeof window.matchMedia;

const NOW = 1_800_000_000_000;

function session(
  partial: Partial<SessionListItem> & { id: string },
): SessionListItem {
  return {
    harness: "pi",
    agentType: "assistant",
    title: partial.id,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000,
    messageCount: 2,
    ...partial,
  } as SessionListItem;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

type Props = ComponentProps<typeof SessionTargetSheet>;

function render(overrides: Partial<Props> = {}) {
  const props: Props = {
    count: 2,
    intro: "Where should these go?",
    sessions: [],
    suggested: [],
    newDetail: "Starts with these comments staged",
    onClose: () => {},
    onNew: () => {},
    onSend: () => {},
    ...overrides,
  };
  act(() => root.render(<SessionTargetSheet {...props} />));
  return props;
}

function button(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
}

function radios(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
}

function radio(name: string): HTMLElement {
  const found = radios().find((row) => row.textContent?.includes(name));
  if (!found) throw new Error(`no row ${name}`);
  return found;
}

function search(text: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Find a session"]',
  )!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("offers the object's own action as the way out that is not a review", () => {
  const onRun = vi.fn();
  const onClose = vi.fn();
  const onSend = vi.fn();
  render({
    onClose,
    onSend,
    startWithout: { label: "Start session with this entry", onRun },
  });

  act(() => button("Start session with this entry")!.click());
  expect(onRun).toHaveBeenCalledOnce();
  // It leaves for another screen, so the sheet goes with it.
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSend).not.toHaveBeenCalled();
});

it("omits it where the host has nothing to offer instead", () => {
  render();
  expect(button("Start session with this entry")).toBeUndefined();
  expect(button("Continue to new session")).toBeTruthy();
});

it("is a labelled radio group with one checked, focusable row", () => {
  render({
    sessions: [session({ id: "alpha" }), session({ id: "beta" })],
    suggested: [{ sessionId: "alpha", detail: "Edited this entry 3d ago" }],
  });

  const group = document.querySelector('[role="radiogroup"]');
  expect(group?.getAttribute("aria-label")).toBe("Send to");
  expect(radios().map((row) => row.getAttribute("aria-checked"))).toEqual([
    "false",
    "true",
    "false",
  ]);
  expect(radio("alpha").tabIndex).toBe(0);
  expect(radio("New session").tabIndex).toBe(-1);

  // Arrow keys move the selection and the focus together.
  act(() => {
    radio("alpha").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
  });
  expect(radio("beta").getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(radio("beta"));
});

it("keeps the recipient picked at open when the list re-sorts", () => {
  const onSend = vi.fn();
  const alpha = session({ id: "alpha" });
  const beta = session({ id: "beta" });
  const props = render({
    sessions: [alpha, beta],
    suggested: [{ sessionId: "alpha" }, { sessionId: "beta" }],
    onSend,
  });
  expect(radio("alpha").getAttribute("aria-checked")).toBe("true");

  // A live re-sort puts beta on top; Send still goes to alpha.
  act(() =>
    root.render(
      <SessionTargetSheet
        {...props}
        suggested={[{ sessionId: "beta" }, { sessionId: "alpha" }]}
      />,
    ),
  );
  act(() => button("Send")!.click());
  expect(onSend).toHaveBeenCalledWith("alpha", "");
});

it("selects nothing, and refuses Send, once the search hides the pick", () => {
  const onSend = vi.fn();
  const onMoveToComposer = vi.fn();
  render({
    sessions: [session({ id: "alpha" }), session({ id: "beta" })],
    suggested: [{ sessionId: "alpha" }, { sessionId: "beta" }],
    onSend,
    onMoveToComposer,
  });

  search("bet");
  expect(
    radios().some((row) => row.getAttribute("aria-checked") === "true"),
  ).toBe(false);
  expect(button("Send")!.disabled).toBe(true);
  expect(button("Move to composer")!.disabled).toBe(true);
  act(() => button("Send")!.click());
  expect(onSend).not.toHaveBeenCalled();

  // Picking again re-enables it, and New session stays a valid choice.
  act(() => radio("beta").click());
  act(() => button("Send")!.click());
  expect(onSend).toHaveBeenCalledWith("beta", "");
});

it("never offers saved-only engines as handoff targets, even in All", () => {
  const active = session({ id: "Readable active", harness: "antigravity" });
  const archived = session({
    id: "Readable archived",
    harness: "antigravity",
    archived: true,
  });
  render({
    sessions: [active, archived, session({ id: "Executable" })],
    suggested: [{ sessionId: active.id }, { sessionId: archived.id }],
  });
  act(() => button("All")!.click());
  expect(
    radios().map((row) => row.textContent?.trim().split(/\s/)[0]),
  ).not.toContain("Readable");
  expect(radio("Executable")).toBeDefined();
});

it("counts only what the scope hides, not what the search hides", () => {
  render({
    sessions: [
      session({ id: "alpha", settledAt: NOW - 1000 }),
      session({ id: "gamma", settledAt: NOW - 1000 }),
      session({ id: "beta" }),
    ],
    suggested: [{ sessionId: "alpha" }],
  });
  expect(button("2 settled or archived hidden — show all")).toBeTruthy();

  search("gam");
  expect(button("1 settled or archived hidden — show all")).toBeTruthy();
});

it("reads the archive on All and shows it loading, not empty", () => {
  const onRequestArchived = vi.fn();
  const props = render({
    sessions: [session({ id: "alpha" })],
    archived: { sessions: [], loaded: false, pending: false, error: null },
    onRequestArchived,
  });

  act(() => button("All")!.click());
  expect(onRequestArchived).toHaveBeenCalledOnce();
  search("zzz");
  expect(document.body.textContent).toContain("Loading archived sessions…");
  expect(document.body.textContent).not.toContain("sessions match");

  // The answer lands through the composed session rows.
  act(() =>
    root.render(
      <SessionTargetSheet
        {...props}
        sessions={[
          session({ id: "alpha" }),
          session({ id: "zzz-archived", archived: true }),
        ]}
        archived={{ sessions: [], loaded: true, pending: false, error: null }}
      />,
    ),
  );
  expect(document.body.textContent).not.toContain("Loading archived");
  expect(radio("zzz-archived")).toBeTruthy();
});

it("selects the first suggestion once when suggestions arrive late, then never moves", () => {
  const onSend = vi.fn();
  const sessions = [session({ id: "alpha" }), session({ id: "beta" })];
  const props = render({ sessions, suggested: [], onSend });
  expect(radio("New session").getAttribute("aria-checked")).toBe("true");

  const rerender = (suggested: Props["suggested"]) =>
    act(() =>
      root.render(<SessionTargetSheet {...props} suggested={suggested} />),
    );
  rerender([{ sessionId: "alpha" }]);
  expect(radio("alpha").getAttribute("aria-checked")).toBe("true");

  // A re-sort or a second batch never moves Send to another session.
  rerender([{ sessionId: "beta" }, { sessionId: "alpha" }]);
  expect(radio("alpha").getAttribute("aria-checked")).toBe("true");
  act(() => button("Send")!.click());
  expect(onSend).toHaveBeenCalledWith("alpha", "");
});

it("keeps New session when the reader picked it before suggestions arrived", () => {
  const props = render({ sessions: [session({ id: "alpha" })], suggested: [] });
  act(() => radio("New session").click());

  act(() =>
    root.render(
      <SessionTargetSheet {...props} suggested={[{ sessionId: "alpha" }]} />,
    ),
  );
  expect(radio("New session").getAttribute("aria-checked")).toBe("true");
  expect(button("Continue to new session")).toBeTruthy();
});

it("keeps New session when the reader typed before suggestions arrived", () => {
  const props = render({ sessions: [session({ id: "alpha" })], suggested: [] });
  search("al");
  search("");

  act(() =>
    root.render(
      <SessionTargetSheet {...props} suggested={[{ sessionId: "alpha" }]} />,
    ),
  );
  expect(radio("New session").getAttribute("aria-checked")).toBe("true");
});

it("draws its group bands as labels, never as toggles that could hide rows", () => {
  render({
    sessions: [session({ id: "alpha" }), session({ id: "beta" })],
    suggested: [{ sessionId: "alpha" }],
  });

  const group = document.querySelector('[role="radiogroup"]')!;
  expect(group.querySelectorAll("[aria-expanded]")).toHaveLength(0);
  const headings = [...group.querySelectorAll("h2")];
  expect(headings.map((heading) => heading.textContent)).toEqual([
    "Suggested",
    "Other sessions1",
  ]);
  for (const heading of headings)
    expect(heading.querySelector("button")).toBeNull();
  expect(radios()).toHaveLength(3);
});
