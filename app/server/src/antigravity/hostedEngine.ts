import type {
  HostedEngine,
  HostedEngineFactory,
  HostedEngineItem,
} from "../workerProtocol/engineMethods.ts";
import type { createAntigravityAccounts } from "./accounts.ts";
import {
  commandNumber,
  decodeOpenSpec,
  promptText,
  shape,
  TurnBudget,
} from "./workerContract.ts";

type ConnectedView = Awaited<
  ReturnType<ReturnType<typeof createAntigravityAccounts>["adopt"]>
>;
type NativeSession = Awaited<ReturnType<ConnectedView["open"]>>;
type HostedTurn = { id: number; stop?: () => void };

/** Bind a Worker connection to one locally verified account generation. */
export function createAntigravityHostedFactory({
  profileKey,
  open,
}: Pick<ConnectedView, "profileKey" | "open">): HostedEngineFactory {
  return async (input, host) => {
    const spec = decodeOpenSpec(input);
    if (host.gateway !== undefined || !spec || spec.profileKey !== profileKey) {
      throw new Error("Invalid Antigravity engine open.");
    }
    const { model, effort, resume } = spec;
    try {
      const native = await open({
        model,
        effort,
        ...(resume ? { resume } : {}),
      });
      return hosted(native, {
        profileKey,
        sessionId: native.handle.sessionId,
        model,
        effort,
      });
    } catch {
      throw new Error("Antigravity engine could not open.");
    }
  };
}

function hosted(
  native: NativeSession,
  info: {
    profileKey: string;
    sessionId: string;
    model: string;
    effort: string;
  },
): HostedEngine {
  let listener: ((item: HostedEngineItem) => void) | undefined;
  let disposing: Promise<void> | undefined;
  let active: HostedTurn | undefined;
  let lastPrompt = 0;

  function dispose() {
    return (disposing ??= Promise.resolve()
      .then(() => native.dispose())
      .catch(() => {
        throw new Error("Antigravity cleanup was not confirmed.");
      }));
  }

  async function prompt(text: string, id: number) {
    if (disposing || active || id <= lastPrompt) {
      throw new Error("Antigravity engine cannot start this turn.");
    }
    const turn: HostedTurn = { id };
    active = turn;
    lastPrompt = id;
    const budget = new TurnBudget();
    let exceeded = false;
    try {
      const running = native.prompt(text, (event) => {
        if (active !== turn || disposing) return;
        if (!budget.accept(event.kind === "text" ? event.text : undefined)) {
          exceeded = true;
          // Stop the native turn and clean up without waiting inside the ACP callback.
          void dispose().catch(() => undefined);
          return;
        }
        // A native chunk id is not a transcript anchor. Tool/permission events
        // only show that something happened, not that any app tool ran.
        listener?.(
          event.kind === "text"
            ? { kind: "text", promptId: id, text: event.text }
            : { kind: "activity", promptId: id },
        );
      });
      turn.stop = running.stop;
      const result = await running.result;
      if (!exceeded)
        return {
          promptId: id,
          stopReason: result.stopReason,
          ...(result.usage ? { usage: result.usage } : {}),
        };
    } catch {
      if (!exceeded) throw new Error("Antigravity turn failed.");
    } finally {
      if (active === turn) active = undefined;
      if (exceeded) await dispose();
    }
    throw new Error("Antigravity turn exceeded the output limit.");
  }

  return {
    info,
    snapshot: () => ({ idle: true }),
    onItem: (apply) => {
      listener = apply;
    },
    dispose,
    async command(name, args, commandId) {
      if (commandNumber(commandId)) {
        if (name === "prompt") {
          const text = shape(args, ["text"])?.text;
          if (promptText(text)) return prompt(text, commandId);
        } else if (name === "stop") {
          const id = shape(args, ["promptId"])?.promptId;
          if (commandNumber(id) && id < commandId) {
            if (active?.id === id && !disposing) {
              const stop = active.stop;
              delete active.stop;
              try {
                stop?.();
              } catch {
                throw new Error("Antigravity Stop failed.");
              }
            }
            return null;
          }
        } else if (name === "close" && shape(args, [])) {
          await dispose();
          return null;
        }
      }
      throw new Error("Invalid Antigravity engine command.");
    },
  };
}
