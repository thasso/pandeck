import { useEffect, useRef } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { Composer } from "../../../src/components/Composer.tsx";
import {
  DictationDiscardButton,
  DictationTrace,
  DictationToggleButton,
} from "../../../src/components/DictationControls.tsx";
import {
  InputGroup,
  InputGroupAddon,
} from "../../../src/components/ui/input-group.tsx";
import { PeakRing } from "../../../src/lib/waveform.ts";
import {
  chatActions,
  chatCommands,
  chatModels,
  chatSession,
  noop,
} from "../../fixtures/chat.ts";

type State =
  | "empty"
  | "typed"
  | "attachments"
  | "slash"
  | "model"
  | "streaming"
  | "disabled"
  | "inert"
  | "dictation"
  | "runtimePending"
  | "runtimeEngineSwitch"
  | "runtimeArgument"
  | "suggestion";
const suggestionTarget = { sessionId: chatSession.sessionId, replyId: "reply" };
/** Answers the one request the suggestion story makes; there is no server. */
function stubSuggestion() {
  const original = window.fetch;
  window.fetch = async (input, init) =>
    String(input).endsWith("/api/prompt/suggest")
      ? Response.json({ suggestion: "yes, push it and open the PR" })
      : original(input, init);
  return () => {
    window.fetch = original;
  };
}
/** `/model`, as the server registers it (`slashCommands.ts`). */
const modelCommand = {
  name: "model",
  description: "Choose the model this session's next turn starts on",
  usage: "/model [model]",
  agentTypes: ["developer" as const],
  execution: "client" as const,
  runsWhileStreaming: true,
  argument: "model" as const,
};
const runtimeCommands = [...chatCommands, modelCommand];
/** What `/model` completes to: every model, this engine's first. */
const runtimeArguments = () =>
  chatModels.map((model) => ({ value: model.id, label: model.name }));
const runtimeChip = {
  label: "Claude Opus 4.6 · High · Work",
  onOpen: noop,
};
/** A pending model on another engine: the chip adds what it hands over. */
const engineSwitchChip = {
  label: "GPT-5.4 · Medium · Automatic",
  handoff: "Hands over ~12k tokens",
  onOpen: noop,
};
function ComposerPreview({
  state,
  frameWidth,
}: {
  state: State;
  frameWidth: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (state === "model")
        host.current
          ?.querySelector<HTMLButtonElement>('button[title="Model"]')
          ?.click();
      if (state === "attachments") {
        const input =
          host.current?.querySelector<HTMLInputElement>('input[type="file"]');
        if (!input) return;
        const transfer = new DataTransfer();
        transfer.items.add(
          new File(["Chat regression notes\n"], "notes.md", {
            type: "text/markdown",
          }),
        );
        transfer.items.add(
          new File(["export const stable = true;"], "composer-runtime.ts", {
            type: "text/typescript",
          }),
        );
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    return () => cancelAnimationFrame(id);
  }, [state]);
  const peaks = useRef(new PeakRing(80));
  useEffect(() => {
    peaks.current.push(
      Array.from(
        { length: 80 },
        (_, i) => 0.15 + Math.abs(Math.sin(i * 0.73)) * 0.6,
      ),
    );
  }, []);
  if (state === "dictation") {
    const dictation = {
      phase: "recording" as const,
      peaks: peaks.current,
      elapsedSeconds: 12,
      uploading: false,
      onToggle: noop,
      onCancel: noop,
    };
    return (
      <div style={{ width: frameWidth, maxWidth: "100%" }} className="p-4">
        <InputGroup>
          <InputGroupAddon align="block-end">
            <DictationTrace dictation={dictation} />
            <DictationDiscardButton onCancel={noop} />
            <DictationToggleButton dictation={dictation} />
          </InputGroupAddon>
        </InputGroup>
      </div>
    );
  }
  const text =
    state === "typed" || state === "attachments"
      ? "Keep transcript rows stable when another session broadcasts an update."
      : state === "slash"
        ? "/"
        : state === "runtimeArgument"
          ? "/model o"
          : "";
  const runtime =
    state === "runtimePending" ||
    state === "runtimeEngineSwitch" ||
    state === "runtimeArgument";
  return (
    <div
      ref={host}
      style={{ width: frameWidth, maxWidth: "100%", minHeight: 520 }}
      className="flex items-end bg-background"
    >
      <Composer
        key={state}
        onSend={noop}
        onAbort={noop}
        onQueue={noop}
        streaming={state === "streaming"}
        disabled={state === "disabled"}
        contextInfo={null}
        session={chatSession}
        models={chatModels}
        slashCommands={runtime ? runtimeCommands : chatCommands}
        {...(runtime ? { runtimeArguments } : {})}
        {...(state === "runtimePending" ? { runtimeChip } : {})}
        {...(state === "runtimeEngineSwitch"
          ? { runtimeChip: engineSwitchChip }
          : {})}
        actions={chatActions}
        draft={{ sessionId: chatSession.sessionId, token: 1, text }}
        draftAutoFocus={false}
        {...(state === "suggestion" ? { suggestionTarget } : {})}
        inertPlaceholder={
          state === "inert" ? "Connect an account to start chatting" : undefined
        }
      />
    </div>
  );
}
const meta = {
  title: "App/Chat/Composer",
  component: ComposerPreview,
  parameters: { layout: "fullscreen" },
  args: { frameWidth: 800, state: "empty" },
} satisfies Meta<typeof ComposerPreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Empty = {} satisfies Story;
export const Typed = { args: { state: "typed" } } satisfies Story;
export const Attachments = { args: { state: "attachments" } } satisfies Story;
export const SlashMenu = { args: { state: "slash" } } satisfies Story;
export const ModelPicker = { args: { state: "model" } } satisfies Story;
export const StreamingStop = { args: { state: "streaming" } } satisfies Story;
export const Disabled = { args: { state: "disabled" } } satisfies Story;
/** First run: shown, but takes no text until an account works. */
export const Inert = { args: { state: "inert" } } satisfies Story;
export const Dictation = { args: { state: "dictation" } } satisfies Story;
/** A change to the next turn's model, effort or account is pending. */
export const RuntimePending = {
  args: { state: "runtimePending" },
} satisfies Story;
export const RuntimePendingPhone = {
  args: { frameWidth: 390, state: "runtimePending" },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
/** A pending switch to another engine, with its handoff estimate. */
export const RuntimeEngineSwitch = {
  args: { state: "runtimeEngineSwitch" },
} satisfies Story;
export const RuntimeEngineSwitchPhone = {
  args: { frameWidth: 390, state: "runtimeEngineSwitch" },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
/** `/model` completing its argument from every model, this engine's first. */
export const RuntimeArgument = {
  args: { state: "runtimeArgument" },
} satisfies Story;
/** The next prompt offered after a reply. */
export const Suggestion = {
  args: { state: "suggestion" },
  beforeEach: stubSuggestion,
} satisfies Story;
export const SuggestionPhone = {
  args: { frameWidth: 390, state: "suggestion" },
  beforeEach: stubSuggestion,
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
export const Phone = {
  args: { frameWidth: 390, state: "typed" },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
