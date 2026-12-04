// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { SpeechToTextStatus } from "@assistant/shared";
import type { DictationPhase } from "../hooks/useDictation.ts";
import { mount } from "../test/mount.tsx";
import { stubMatchMedia } from "../test/matchMedia.ts";
import { PeakRing } from "../lib/waveform.ts";
import { Composer } from "./Composer.tsx";

const recorder = vi.hoisted(() => ({ phase: "idle" as DictationPhase }));
vi.mock("../hooks/useDictation.ts", () => ({
  useDictation: () => ({
    phase: recorder.phase,
    busyElsewhere: false,
    elapsedSeconds: 2,
    peaks: new PeakRing(8),
    uploading: false,
    unavailableReason: undefined,
    toggle: vi.fn(),
    cancel: vi.fn(),
  }),
}));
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

const UNCONFIGURED: SpeechToTextStatus = {
  configured: false,
  reason: "No speech model is deployed.",
  availableModelIds: [],
  maxUtteranceSeconds: 120,
};

function props(): ComponentProps<typeof Composer> {
  return {
    onSend: vi.fn(),
    onAbort: vi.fn(),
    streaming: false,
    disabled: false,
    contextInfo: null,
    session: { sessionId: "a", canSteer: true } as ComponentProps<
      typeof Composer
    >["session"],
    models: [],
    slashCommands: [],
    actions: {} as never,
    dictation: { enabled: true, status: UNCONFIGURED },
  };
}

beforeEach(() => {
  recorder.phase = "idle";
});

const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

it("hides the idle mic when the server cannot dictate", () => {
  const { container } = mount(<Composer {...props()} />);
  expect(button(container, "Start dictation")).toBeNull();
});

it("keeps Stop and discard on a recording whose host lost its model", () => {
  recorder.phase = "recording";
  const { container } = mount(<Composer {...props()} />);
  const stop = button(container, "Stop recording and transcribe");
  expect(stop).not.toBeNull();
  expect(stop!.disabled).toBe(false);
  expect(button(container, "Discard recording")).not.toBeNull();
});
