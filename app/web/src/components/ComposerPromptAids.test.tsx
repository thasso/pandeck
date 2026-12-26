// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DisplayMessage } from "@assistant/shared";
import { persistentStore } from "../lib/persistentStore.ts";
import { promptHistoryOf } from "../lib/promptHistory.ts";
import { stubMatchMedia } from "../test/matchMedia.ts";
import { mount } from "../test/mount.tsx";
import { Composer } from "./Composer.tsx";

const suggestPrompt = vi.hoisted(() => vi.fn());
vi.mock("../lib/suggestPrompt.ts", () => ({ suggestPrompt }));

stubMatchMedia();
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
HTMLElement.prototype.scrollIntoView = vi.fn();

type ComposerProps = ComponentProps<typeof Composer>;
const DRAFTS = ["aids-draft-a", "aids-draft-b"] as const;
const PLACEHOLDER = "Message the assistant…";
let root: Root | null = null;

function compose(patch: Partial<ComposerProps> = {}) {
  const base = {
    onSend: vi.fn(),
    onAbort: vi.fn(),
    streaming: false,
    disabled: false,
    contextInfo: null,
    session: { sessionId: "a", agentType: "developer", harness: "pi" },
    models: [],
    slashCommands: [
      {
        name: "commit",
        description: "Commit",
        usage: "/commit",
        agentTypes: ["developer"],
      },
    ],
    actions: {},
    draftStorageKey: DRAFTS[0],
    ...patch,
  } as unknown as ComposerProps;
  const mounted = mount();
  root = mounted.root;
  const render = async (next: Partial<ComposerProps> = {}) => {
    await act(async () => {
      mounted.root.render(<Composer {...base} {...next} />);
    });
  };
  return {
    render,
    onSend: base.onSend,
    container: mounted.container,
    field: () => mounted.container.querySelector("textarea")!,
  };
}

function type(field: HTMLTextAreaElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Presses a key; true when the composer took it from the browser. */
function press(
  field: HTMLTextAreaElement,
  key: string,
  init: KeyboardEventInit = {},
): boolean {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    field.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

beforeEach(() => {
  suggestPrompt.mockReset();
  suggestPrompt.mockResolvedValue("yes, push it");
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  for (const key of DRAFTS) persistentStore().removeItem(key);
});

describe("prompt history", () => {
  const history = (...prompts: string[]) => ({
    read: () => prompts,
    loadOlder: vi.fn(),
  });

  it("walks back and forth, and returns the unsent draft", async () => {
    const view = compose({ promptHistory: history("one", "two") });
    await view.render();
    const field = view.field();
    type(field, "draft");
    expect(press(field, "ArrowUp")).toBe(true);
    expect(field.value).toBe("two");
    expect(field.selectionStart).toBe(3);
    press(field, "ArrowUp");
    expect(field.value).toBe("one");
    expect(press(field, "ArrowUp")).toBe(false);
    expect(field.value).toBe("one");
    press(field, "ArrowDown");
    expect(field.value).toBe("two");
    press(field, "ArrowDown");
    expect(field.value).toBe("draft");
    expect(press(field, "ArrowDown")).toBe(false);
    press(field, "ArrowUp");
    press(field, "Enter");
    expect(view.onSend).toHaveBeenCalledWith("two", []);
  });

  it("moves the caret inside multi-line text first", async () => {
    const view = compose({ promptHistory: history("old", "line 1\nline 2") });
    await view.render();
    const field = view.field();
    press(field, "ArrowUp");
    expect(field.value).toBe("line 1\nline 2");
    expect(press(field, "ArrowUp")).toBe(false);
    field.setSelectionRange(3, 3);
    expect(press(field, "ArrowDown")).toBe(false);
    expect(press(field, "ArrowUp")).toBe(true);
    expect(field.value).toBe("old");
  });

  it("leaves composition, modifiers and selections alone", async () => {
    const view = compose({ promptHistory: history("one") });
    await view.render();
    const field = view.field();
    expect(press(field, "ArrowUp", { isComposing: true })).toBe(false);
    expect(press(field, "ArrowUp", { shiftKey: true })).toBe(false);
    type(field, "text");
    field.setSelectionRange(0, 4);
    expect(press(field, "ArrowUp")).toBe(false);
    expect(field.value).toBe("text");
  });

  it("makes an edited recall the draft", async () => {
    const view = compose({ promptHistory: history("one", "two") });
    await view.render();
    const field = view.field();
    press(field, "ArrowUp");
    type(field, "two, edited");
    press(field, "ArrowUp");
    expect(field.value).toBe("two");
    press(field, "ArrowDown");
    expect(field.value).toBe("two, edited");
  });

  it("keeps the stored draft while browsing, across a remount", async () => {
    const view = compose({ promptHistory: history("one", "two") });
    await view.render();
    type(view.field(), "draft");
    press(view.field(), "ArrowUp");
    press(view.field(), "ArrowUp");
    expect(view.field().value).toBe("one");
    expect(persistentStore().getItem(DRAFTS[0])).toBe("draft");
    act(() => root?.unmount());

    const again = compose({ promptHistory: history("one", "two") });
    await again.render();
    expect(again.field().value).toBe("draft");
    // An edited recall is a draft like any other.
    press(again.field(), "ArrowUp");
    type(again.field(), "two, edited");
    act(() => root?.unmount());

    const last = compose({ promptHistory: history("one", "two") });
    await last.render();
    expect(last.field().value).toBe("two, edited");
  });

  it("ends a recall on an edit, a send and a session switch", async () => {
    const view = compose({ promptHistory: history("one", "two") });
    await view.render();
    const field = view.field();
    type(field, "draft");
    press(field, "ArrowUp");
    type(field, "two!");
    // The recalled text typed by hand is the user's own: Down has no draft to
    // return to.
    type(field, "two");
    expect(press(field, "ArrowDown")).toBe(false);
    expect(field.value).toBe("two");

    press(field, "ArrowUp");
    press(field, "Enter");
    expect(field.value).toBe("");
    type(field, "two");
    expect(press(field, "ArrowDown")).toBe(false);

    press(field, "ArrowUp");
    press(field, "ArrowUp");
    expect(field.value).toBe("one");
    await view.render({ draftStorageKey: DRAFTS[1] });
    expect(view.field().value).toBe("");
    await view.render();
    expect(view.field().value).toBe("two");
  });

  it("sends an escaped slash prompt again as text, not as its command", async () => {
    const runSlashCommand = vi.fn();
    const actions = { runSlashCommand } as unknown as ComposerProps["actions"];
    const first = compose({ actions });
    await first.render();
    type(first.field(), "//commit");
    press(first.field(), "Enter");
    expect(first.onSend).toHaveBeenCalledWith("/commit", []);
    act(() => root?.unmount());

    const sent: DisplayMessage = {
      id: "u1",
      role: "user",
      blocks: [{ kind: "text", text: "/commit" }],
    };
    const view = compose({
      actions,
      promptHistory: history(...promptHistoryOf([sent])),
    });
    await view.render();
    press(view.field(), "ArrowUp");
    expect(view.field().value).toBe("//commit");
    press(view.field(), "Enter");
    expect(view.onSend).toHaveBeenCalledWith("/commit", []);
    expect(runSlashCommand).not.toHaveBeenCalled();
  });

  it("walks past a recalled slash command, whose menu stays shut", async () => {
    const view = compose({ promptHistory: history("one", "/commit") });
    await view.render();
    const field = view.field();
    press(field, "ArrowUp");
    expect(field.value).toBe("/commit");
    press(field, "ArrowUp");
    expect(field.value).toBe("one");
  });

  it("asks for older transcript on reaching the oldest loaded prompt", async () => {
    const source = history("one", "two");
    const view = compose({ promptHistory: source });
    await view.render();
    press(view.field(), "ArrowUp");
    expect(source.loadOlder).not.toHaveBeenCalled();
    press(view.field(), "ArrowUp");
    expect(source.loadOlder).toHaveBeenCalledTimes(1);
  });
});

describe("prompt suggestion", () => {
  const target = { sessionId: "a", replyId: "r1" };

  it("shows in the empty field, and Tab inserts it without sending", async () => {
    const view = compose({ suggestionTarget: target });
    await view.render();
    const field = view.field();
    expect(field.placeholder).toBe("yes, push it");
    const hint = document.getElementById(
      field.getAttribute("aria-describedby")!,
    );
    expect(hint?.textContent).toContain("Suggested prompt: yes, push it");
    expect(press(field, "Tab")).toBe(true);
    expect(field.value).toBe("yes, push it");
    expect(view.onSend).not.toHaveBeenCalled();
    // Typed text now: Tab moves focus again.
    expect(press(field, "Tab")).toBe(false);
  });

  it("offers a button for touch and mouse", async () => {
    const view = compose({ suggestionTarget: target });
    await view.render();
    const button = [...view.container.querySelectorAll("button")].find((b) =>
      b.title.startsWith("Put the suggested prompt"),
    )!;
    act(() => button.click());
    expect(view.field().value).toBe("yes, push it");
  });

  it("leaves Tab alone without one, with Shift, and after Escape", async () => {
    const view = compose();
    await view.render();
    expect(press(view.field(), "Tab")).toBe(false);
    await view.render({ suggestionTarget: target });
    expect(press(view.field(), "Tab", { shiftKey: true })).toBe(false);
    expect(press(view.field(), "Escape")).toBe(true);
    expect(view.field().placeholder).toBe(PLACEHOLDER);
    expect(press(view.field(), "Tab")).toBe(false);
    expect(view.field().value).toBe("");
  });

  it("asks nothing while there is typed text, and never replaces it", async () => {
    const view = compose({ suggestionTarget: null });
    await view.render();
    type(view.field(), "my own words");
    await view.render({ suggestionTarget: target });
    expect(suggestPrompt).not.toHaveBeenCalled();
    expect(press(view.field(), "Tab")).toBe(false);
    expect(view.field().value).toBe("my own words");
  });

  it("drops a late answer after a session switch, and clears on a new turn", async () => {
    let answer: (text: string) => void = () => {};
    suggestPrompt.mockReturnValueOnce(
      new Promise<string>((resolve) => (answer = resolve)),
    );
    const view = compose({ suggestionTarget: target });
    await view.render();
    suggestPrompt.mockResolvedValueOnce(null);
    const other = { sessionId: "b", replyId: "r9" };
    await view.render({
      suggestionTarget: other,
      draftStorageKey: DRAFTS[1],
    });
    await act(async () => answer("for session a"));
    expect(view.field().placeholder).toBe(PLACEHOLDER);

    await view.render({ suggestionTarget: { ...target, replyId: "r2" } });
    expect(view.field().placeholder).toBe("yes, push it");
    await view.render({ suggestionTarget: null, streaming: true });
    expect(view.field().placeholder).not.toBe("yes, push it");
  });

  it("stays quiet when the helper fails", async () => {
    suggestPrompt.mockRejectedValueOnce(new Error("no account"));
    const view = compose({ suggestionTarget: target });
    await view.render();
    expect(view.field().placeholder).toBe(PLACEHOLDER);
    expect(view.container.textContent).not.toContain("no account");
  });
});
