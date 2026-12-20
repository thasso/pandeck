// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { CollisionPadding } from "../lib/safeAreaCollisionPadding.ts";
import { useSafeAreaCollisionPadding } from "./useSafeAreaCollisionPadding.ts";

const insets = vi.hoisted(() => ({
  value: { top: 5, right: 5, bottom: 5, left: 5 } as CollisionPadding,
}));
vi.mock("../lib/safeAreaCollisionPadding.ts", () => ({
  readSafeAreaCollisionPadding: () => ({ ...insets.value }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const padding = useSafeAreaCollisionPadding();
  return <output>{`${padding.top} ${padding.right} ${padding.bottom}`}</output>;
}

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<Probe />));
  return {
    text: () => host.textContent,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it("re-reads the insets when a rotation resizes the window while mounted", () => {
  insets.value = { top: 52, right: 5, bottom: 39, left: 5 };
  const probe = mount();
  expect(probe.text()).toBe("52 5 39");

  insets.value = { top: 52, right: 52, bottom: 26, left: 52 };
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
  expect(probe.text()).toBe("52 52 26");
  probe.unmount();
});

it("does not reuse insets measured before every popup wrapper unmounted", () => {
  insets.value = { top: 52, right: 5, bottom: 39, left: 5 };
  mount().unmount();

  // Rotated with nothing listening for resize.
  insets.value = { top: 52, right: 52, bottom: 26, left: 52 };
  const probe = mount();
  expect(probe.text()).toBe("52 52 26");
  probe.unmount();
});
