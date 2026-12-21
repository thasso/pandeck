// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { mount } from "../test/mount.tsx";
import { TaskPlanningSection } from "./TaskPlanningSection.tsx";

const chunk = vi.hoisted(() => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  let imported!: () => void;
  const ready = new Promise<void>((resolve) => (imported = resolve));
  return { pending, release, ready, imported, requested: vi.fn() };
});
vi.mock("./ui/calendar.tsx", async (load) => {
  chunk.requested();
  await chunk.pending;
  return load().finally(chunk.imported);
});

const popup = () =>
  document.querySelector<HTMLElement>('[data-slot="popover-content"]');

async function focusFrame(): Promise<void> {
  // Base UI queues initial and return focus for the next animation frame.
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
}

function escape(element: HTMLElement): void {
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
}

it("keeps date actions and dismissal live on a cold open, then focuses the grid for an unset deadline", async () => {
  const patch = vi.fn();
  const { container } = mount(
    <TaskPlanningSection
      task={{
        id: "1",
        title: "A task",
        status: "todo",
        createdAt: 0,
        updatedAt: 0,
        source: { createdBy: "user" },
      }}
      onPatch={patch}
    />,
  );
  await vi.dynamicImportSettled();
  expect(chunk.requested).not.toHaveBeenCalled();
  const planned = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Planned for"]',
  )!;
  const due = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Due"]',
  )!;
  const open = async (trigger: HTMLButtonElement) => {
    // The native button's keyboard-generated click has detail=0, as in jsdom.
    act(() => {
      trigger.focus();
      trigger.click();
    });
    await focusFrame();
  };

  await open(planned);
  expect(popup()?.textContent).toContain("Loading calendar");
  const today = [...popup()!.querySelectorAll("button")].find(
    (button) => button.textContent === "Today",
  )!;
  expect(document.activeElement).toBe(today);
  act(() => today.click());
  expect(patch).toHaveBeenCalledExactlyOnceWith({
    scheduledFor: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  });
  await focusFrame();
  expect(document.activeElement).toBe(planned);

  await open(due);
  expect(document.activeElement).toBe(popup());
  escape(popup()!);
  await focusFrame();
  expect(popup()).toBeNull();
  expect(document.activeElement).toBe(due);

  await open(due);
  expect(document.activeElement).toBe(popup());
  const coldPopup = popup();
  await act(async () => {
    chunk.release();
    await chunk.ready;
    await vi.dynamicImportSettled();
  });
  expect(chunk.requested).toHaveBeenCalledOnce();
  expect(popup()).toBe(coldPopup);
  expect(popup()?.textContent).not.toContain("Loading calendar");
  const calendar = popup()!.querySelector('[data-slot="calendar"]')!;
  const previous = calendar.querySelector<HTMLButtonElement>(
    'button[aria-label="Go to the Previous Month"]',
  )!;
  expect(previous).not.toBeNull();
  expect(document.activeElement).toBe(previous);
  escape(previous);
  await focusFrame();
  expect(popup()).toBeNull();
  expect(document.activeElement).toBe(due);
}, 15_000);
