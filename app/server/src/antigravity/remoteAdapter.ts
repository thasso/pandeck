import { randomUUID } from "node:crypto";
import type { AgentStopReason, AgentUsage } from "@assistant/shared/session";
import type {
  AdapterEvent,
  AdapterTeardown,
  AgentRunResult,
  PromptableAdapter,
} from "../session/adapters/contract.ts";
import type { WorkerConnection } from "../workerProtocol/connection.ts";
import type { EngineItem } from "../workerProtocol/engineMethods.ts";
import {
  openEngineChannel,
  type EngineChannel,
} from "../workers/engineClient.ts";
import { opaqueId } from "./protocol.ts";
import {
  ANTIGRAVITY,
  decodeOpenSpec,
  decodeTerminal,
  promptText,
  shape,
  TurnBudget,
  type OpenSpec,
  type ResumeHandle,
} from "./workerContract.ts";

const OPEN_FAILED = "Antigravity engine could not open.";
const TURN_FAILED = "Antigravity turn failed.";
const INVALID_DATA = "Invalid Antigravity engine data.";
const LOST = "Antigravity Worker connection was lost.";
const NOT_RELEASED = "Antigravity cleanup was not confirmed.";

async function closeEngine(channel: EngineChannel, commandId: number) {
  try {
    try {
      if ((await channel.command(commandId, "close", {})) !== null)
        throw new Error(NOT_RELEASED);
    } finally {
      // Generic removal, on its own, does not confirm native cleanup.
      await channel.dispose();
    }
  } catch {
    throw new Error(NOT_RELEASED);
  }
}

/** The caller supplies the placement and expected generation. No lease or redial. */
export async function openAntigravityAdapter(
  connection: WorkerConnection,
  selection: OpenSpec,
  sharedOpenId?: string,
  checkAdmission?: () => void,
): Promise<{
  adapter: PromptableAdapter;
  resume: ResumeHandle;
}> {
  const spec = decodeOpenSpec(selection);
  if (!spec) throw new Error("Invalid Antigravity engine open.");
  let sink: ReturnType<typeof remoteAdapter>["sink"] | undefined;
  let unexpectedItems = false;
  let lost = false;
  const opened = await openEngineChannel(
    connection,
    ANTIGRAVITY,
    sharedOpenId === undefined
      ? spec
      : { openId: sharedOpenId, selection: spec },
    ({ info, snapshot }, channel) => {
      // Attach must not throw: the channel is not live yet. This engine has no
      // history or events before its first command, and its snapshot is idle.
      const data = shape(info, ["profileKey", "sessionId", "model", "effort"]);
      const sessionId = data?.sessionId;
      const resume =
        data?.profileKey === spec.profileKey &&
        data.model === spec.model &&
        data.effort === spec.effort &&
        opaqueId(sessionId) &&
        (!spec.resume || spec.resume.sessionId === sessionId) &&
        shape(snapshot, ["idle"])?.idle === true
          ? Object.freeze({ profileKey: spec.profileKey, sessionId })
          : undefined;
      return {
        value: { channel, resume },
        sink: {
          apply(item) {
            if (sink) sink.apply(item);
            else unexpectedItems = true;
          },
          onLost() {
            lost = true;
            sink?.onLost();
          },
        },
      };
    },
  ).catch(() => {
    throw new Error(OPEN_FAILED);
  });
  const { channel, resume } = opened.value;
  if (!resume || unexpectedItems || lost || connection.isEnded) {
    if (!lost && !connection.isEnded)
      await closeEngine(channel, 1).catch(() => undefined);
    throw new Error(OPEN_FAILED);
  }
  const remote = remoteAdapter(
    channel,
    resume.sessionId,
    spec.model,
    checkAdmission,
  );
  sink = remote.sink;
  return { adapter: remote.adapter, resume };
}

type Turn = {
  run: number;
  streamId: string;
  promptId: number;
  budget: TurnBudget;
  chunks: string[];
  stopped: boolean;
  result?: AgentRunResult;
  completion?: AdapterTeardown;
};

function projectUsage(
  usage: NonNullable<ReturnType<typeof decodeTerminal>>["usage"],
): AgentUsage | undefined {
  if (!usage) return;
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } =
    usage;
  const result: AgentUsage = {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedReadTokens === undefined
      ? {}
      : { cacheReadTokens: cachedReadTokens }),
    ...(cachedWriteTokens === undefined
      ? {}
      : { cacheCreationTokens: cachedWriteTokens }),
  };
  return Object.keys(result).length ? result : undefined;
}

function remoteAdapter(
  channel: EngineChannel,
  nativeId: string,
  model: string,
  checkAdmission?: () => void,
) {
  const listeners = new Set<(event: AdapterEvent) => void>();
  let commandId = 0;
  let run = 0;
  let active: Turn | undefined;
  let publishing: Turn | undefined;
  let transcriptClosed = false;
  let lost = false;
  let retired: string | undefined;
  let disposal: Promise<void> | undefined;

  function emit(event: AdapterEvent) {
    for (const listener of [...listeners]) {
      if (transcriptClosed) break;
      if (!listeners.has(listener)) continue;
      try {
        listener(event);
      } catch {
        /* An observer cannot stall delivery. */
      }
    }
  }

  function dispose() {
    retired ??= "Antigravity engine was closed.";
    return (disposal ??= (
      lost
        ? Promise.reject(new Error(NOT_RELEASED))
        : closeEngine(channel, ++commandId)
    ).finally(() => {
      if (!active) listeners.clear();
    }));
  }

  function invalidate(reason: string) {
    retired ??= reason;
    if (!lost) void dispose().catch(() => undefined);
  }

  const sink = {
    apply(item: EngineItem) {
      if (retired) return;
      const turn = active;
      const text = item.kind === "text" ? item.text : undefined;
      const valid =
        item.kind === "text"
          ? typeof text === "string" &&
            shape(item, ["seq", "kind", "promptId", "text"])
          : item.kind === "activity" &&
            shape(item, ["seq", "kind", "promptId"]);
      if (
        !turn ||
        turn.result ||
        item.promptId !== turn.promptId ||
        !valid ||
        !turn.budget.accept(typeof text === "string" ? text : undefined)
      ) {
        invalidate(INVALID_DATA);
        return;
      }
      if (typeof text !== "string") {
        emit({ type: "providerActivity", kind: "lifecycle", run: turn.run });
      } else if (text.length > 0) {
        const first = turn.chunks.length === 0;
        turn.chunks.push(text);
        if (first)
          emit({
            type: "messageStarted",
            streamId: turn.streamId,
            run: turn.run,
          });
        emit({
          type: "messageDelta",
          streamId: turn.streamId,
          run: turn.run,
          delta: { kind: "text", text },
        });
      }
    },
    onLost() {
      lost = true;
      retired ??= LOST;
      if (!active) listeners.clear();
    },
  };

  const adapter: PromptableAdapter = {
    provider: ANTIGRAVITY,
    capabilities: Object.freeze({
      fork: "none",
      compact: false,
      attachments: false,
      steer: false,
    }),
    getBinding: () => ({ provider: ANTIGRAVITY, nativeId }),
    subscribe(listener) {
      if (!retired) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(text, options) {
      if (retired || active)
        return {
          stopReason: "error",
          errorMessage: retired ?? "Antigravity already has an active turn.",
        };
      if (
        !promptText(text) ||
        (options !== undefined &&
          (!shape(
            options,
            [],
            [
              "clientRequestId",
              "hidden",
              "titleText",
              "attachments",
              "steer",
              "steerOnly",
              "continuation",
            ],
          ) ||
            options.steer ||
            options.steerOnly ||
            options.continuation ||
            (options.attachments !== undefined &&
              (!Array.isArray(options.attachments) ||
                options.attachments.length > 0))))
      ) {
        return {
          stopReason: "error",
          errorMessage: "Antigravity requires an ordinary text prompt.",
        };
      }
      try {
        checkAdmission?.();
      } catch {
        const reason = "Antigravity session authority is unavailable.";
        retired = reason;
        try {
          await dispose();
        } catch {
          return { stopReason: "error", errorMessage: NOT_RELEASED };
        }
        return { stopReason: "error", errorMessage: reason };
      }
      const turn: Turn = {
        run: ++run,
        streamId: randomUUID(),
        promptId: ++commandId,
        budget: new TurnBudget(),
        chunks: [],
        stopped: false,
      };
      active = turn;
      let terminal;
      try {
        const reply = await channel.command(turn.promptId, "prompt", { text });
        if (turn.result) return turn.result;
        terminal = decodeTerminal(reply, turn.promptId);
        if (!terminal) invalidate(INVALID_DATA);
      } catch {
        if (!retired) invalidate(TURN_FAILED);
      }
      return turn.result ?? finish(turn, terminal);
    },
    async abort() {
      const turn = active;
      if (retired || !turn || turn.result || turn.stopped) return;
      turn.stopped = true;
      try {
        if (
          (await channel.command(++commandId, "stop", {
            promptId: turn.promptId,
          })) !== null
        )
          throw new Error(INVALID_DATA);
      } catch {
        if (active === turn && !turn.result && !retired)
          invalidate(TURN_FAILED);
      }
    },
    prepareForTeardown() {
      if (transcriptClosed) return;
      transcriptClosed = true;
      retired ??= "Antigravity engine was closed.";
      const turn = active ?? publishing;
      active = undefined;
      if (!turn) return;
      if (turn.completion) return turn.completion;
      // Freeze accepted text and the eventual prompt answer now. This does not
      // stop the child or confirm quiet; normal awaited disposal still must run.
      turn.result = { stopReason: "aborted" };
      const text = turn.chunks.join("");
      turn.chunks = [];
      if (!text) return;
      return {
        assistant: {
          type: "messageCompleted",
          streamId: turn.streamId,
          run: turn.run,
          model,
          content: [{ type: "text", text }],
          stopReason: "aborted",
        },
      };
    },
    setModel() {
      throw new Error("Antigravity model selection is fixed.");
    },
    setReasoning() {
      throw new Error("Antigravity effort selection is fixed.");
    },
    dispose,
  };

  function finish(
    turn: Turn,
    terminal: ReturnType<typeof decodeTerminal>,
  ): AgentRunResult {
    // Seal the outcome before messageCompleted listeners can call Stop. Keep
    // the turn reserved until its transcript is complete, then free it before
    // runCompleted, whose idle listeners may start the next prompt synchronously.
    const text = turn.chunks.join("");
    turn.chunks = [];
    const observed = retired ? undefined : terminal;
    const usage = projectUsage(observed?.usage);
    let result: AgentRunResult;
    if (turn.stopped || observed?.stopReason === "cancelled") {
      result = { stopReason: "aborted" };
    } else if (observed?.stopReason === "end_turn" && text) {
      result = { stopReason: "end" };
    } else {
      const errorMessage = !observed
        ? (retired ?? TURN_FAILED)
        : observed.stopReason === "end_turn"
          ? "Antigravity returned no reply text."
          : "Antigravity did not complete the reply.";
      result = { stopReason: "error", errorMessage };
    }
    const stopReason: AgentStopReason =
      result.stopReason === "error" && observed?.stopReason === "max_tokens"
        ? "maxTokens"
        : result.stopReason;
    const assistant: AdapterTeardown["assistant"] =
      text || usage
        ? {
            type: "messageCompleted",
            streamId: turn.streamId,
            run: turn.run,
            model,
            content: text ? [{ type: "text", text }] : [],
            stopReason,
            ...(usage ? { usage } : {}),
            ...(result.errorMessage ? { error: result.errorMessage } : {}),
          }
        : undefined;
    const completion: NonNullable<AdapterTeardown["terminal"]> = {
      type: "runCompleted",
      run: turn.run,
      stopReason: result.stopReason,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(turn.stopped ? { abortRequested: true } : {}),
    };
    turn.result = result;
    turn.completion = {
      terminal: completion,
      ...(assistant ? { assistant } : {}),
    };
    publishing = turn;
    if (assistant) {
      if (!text)
        emit({
          type: "messageStarted",
          streamId: turn.streamId,
          run: turn.run,
        });
      emit(assistant);
    }
    if (active === turn) active = undefined;
    emit(completion);
    publishing = undefined;
    if (retired && !active) listeners.clear();
    return result;
  }

  return { adapter, sink };
}
