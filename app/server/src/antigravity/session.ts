import { Buffer } from "node:buffer";
import type { PipedChild } from "../pipedChild.ts";
import { addAbortListener } from "node:events";
import { duration, malformed, opaqueId, record } from "./protocol.ts";
import { AcpStdio, frameLimitError, MAX_FRAME } from "./stdio.ts";

type ResumeHandle = Readonly<{ profileKey: string; sessionId: string }>;

type OpenOptions = {
  cwd: string;
  model: string;
  effort: string;
  resume?: ResumeHandle;
  signal?: AbortSignal;
  /** Private in-process pilot guard. Never serialized or used to gate cleanup. */
  checkAdmission?: () => void;
  deadlines?: {
    setupMs?: number;
    turnMs?: number;
    controlMs?: number;
    graceMs?: number;
  };
};

const STOP_REASONS = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
] as const;
const TOKEN_COUNTS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
] as const;
const TOOL_STATES = ["pending", "in_progress", "completed", "failed"] as const;

type TurnResult = {
  stopReason: (typeof STOP_REASONS)[number];
  usage?: Partial<Record<(typeof TOKEN_COUNTS)[number], number>>;
};
type Event =
  | { kind: "text"; text: string; messageId?: string }
  | {
      kind: "tool_call" | "tool_call_update";
      toolCallId: string;
      status?: (typeof TOOL_STATES)[number];
    }
  | {
      kind: "permission_denied";
      toolCallId: string;
      outcome: "rejected" | "cancelled";
    };

type Turn = {
  onEvent: (event: Event) => void;
  stopping: boolean;
  timer?: NodeJS.Timeout;
  result?: Promise<TurnResult>;
};

type Select = { current: string; values: Set<string> };
type Settings = Map<string, Select>;

function settings(value: unknown): Settings {
  if (!Array.isArray(value)) throw malformed();
  const parsed: Settings = new Map();
  for (const raw of value) {
    const option = record(raw);
    if (!option || !opaqueId(option.id)) throw malformed();
    if (
      option.id !== "model" &&
      option.id !== "thought_level" &&
      option.id !== "mode"
    )
      continue;
    if (
      parsed.has(option.id) ||
      option.type !== "select" ||
      !opaqueId(option.currentValue) ||
      !Array.isArray(option.options)
    )
      throw malformed();
    const values = new Set<string>();
    for (const row of option.options) {
      const entry = record(row);
      if (!entry) throw malformed();
      if (Array.isArray(entry.options)) {
        for (const member of entry.options) {
          const choice = record(member)?.value;
          if (!opaqueId(choice) || values.has(choice)) throw malformed();
          values.add(choice);
        }
      } else {
        if (!opaqueId(entry.value) || values.has(entry.value))
          throw malformed();
        values.add(entry.value);
      }
    }
    parsed.set(option.id, { current: option.currentValue, values });
  }
  return parsed;
}

function isChoice(state: Settings, id: string, value: string): boolean {
  const selected = state.get(id);
  return selected?.current === value && selected.values.has(value);
}

function exactSettingsError(): Error {
  return new Error(
    "Antigravity session does not match the requested model, effort and default mode.",
  );
}

function turnResult(result: Record<string, unknown>): TurnResult {
  const stopReason = STOP_REASONS.find(
    (reason) => reason === result.stopReason,
  );
  if (!stopReason) throw malformed();
  const counters = record(result.usage);
  const usage: NonNullable<TurnResult["usage"]> = {};
  for (const key of TOKEN_COUNTS) {
    const count = counters?.[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
      usage[key] = count;
  }
  return Object.keys(usage).length ? { stopReason, usage } : { stopReason };
}

function abortError(): Error {
  return new Error("Antigravity ACP open was aborted.");
}

export function acpDeadlines(deadlines: OpenOptions["deadlines"]) {
  return {
    setupMs: duration(deadlines?.setupMs, 30_000),
    turnMs: duration(deadlines?.turnMs, 120_000),
    controlMs: duration(deadlines?.controlMs, 5_000),
    graceMs: duration(deadlines?.graceMs, 2_000),
  };
}

export async function openAcpSession(
  profileKey: string,
  options: OpenOptions,
  launch: (cwd: string) => PipedChild,
) {
  const { cwd, model, effort, resume, signal, deadlines, checkAdmission } =
    options;
  const resumeId = resume?.sessionId;
  if (resume && (resume.profileKey !== profileKey || !opaqueId(resumeId))) {
    throw new Error("Invalid Antigravity resume binding.");
  }
  if (!opaqueId(model) || !opaqueId(effort)) throw exactSettingsError();
  const { setupMs, turnMs, controlMs, graceMs } = acpDeadlines(deadlines);
  if (signal?.aborted) throw abortError();

  let sessionId: string | undefined;
  let closeSupported = false;
  let config: Settings = new Map();
  let verified = false;
  let drifted = false;
  let active: Turn | undefined;
  let disposing: Promise<void> | undefined;
  // The trusted launcher returns fresh piped streams with Node child semantics.
  const child = launch(cwd);
  let stdio: AcpStdio;
  try {
    stdio = new AcpStdio(child, controlMs, graceMs, incoming);
  } catch {
    // Do not surface exceptions from host-provided streams.
    throw new Error("Antigravity ACP transport failed.");
  }
  const abort = () => stdio.retire(abortError());
  const abortListener = signal ? addAbortListener(signal, abort) : undefined;
  if (signal?.aborted) abort();

  function exact(): boolean {
    return (
      isChoice(config, "mode", "default") &&
      isChoice(config, "model", model) &&
      isChoice(config, "thought_level", effort)
    );
  }

  function emit(turn: Turn, event: Event): void {
    try {
      turn.onEvent(event);
    } catch {
      stdio.retire(new Error("Antigravity turn event handler failed."));
    }
  }

  function incoming(
    method: string,
    params: unknown,
    id: string | number | undefined,
  ): void {
    const p = record(params);
    if (id !== undefined) {
      if (method !== "session/request_permission") {
        stdio.reply(id, {
          error: { code: -32601, message: "Method not found" },
        });
        return;
      }
      const turn = p?.sessionId === sessionId ? active : undefined;
      const toolCallId = record(p?.toolCall)?.toolCallId;
      const options: unknown[] = Array.isArray(p?.options) ? p.options : [];
      const choice =
        turn && !turn.stopping && !disposing && opaqueId(toolCallId)
          ? options.find((raw) => {
              const option = record(raw);
              return (
                option?.kind === "reject_once" && opaqueId(option.optionId)
              );
            })
          : undefined;
      const optionId = record(choice)?.optionId;
      // An ambiguous ID is not a rejection, even if one of its rows says so.
      const reject =
        opaqueId(optionId) &&
        options.filter((raw) => record(raw)?.optionId === optionId).length ===
          1;
      const outcome = reject
        ? { outcome: "selected", optionId }
        : { outcome: "cancelled" };
      stdio.reply(id, { result: { outcome } });
      if (turn && opaqueId(toolCallId) && !stdio.error) {
        emit(turn, {
          kind: "permission_denied",
          toolCallId,
          outcome: reject ? "rejected" : "cancelled",
        });
      }
      return;
    }
    if (method !== "session/update") return;
    const update = record(p?.update);
    if (
      !opaqueId(p?.sessionId) ||
      !update ||
      typeof update.sessionUpdate !== "string"
    )
      throw malformed();
    if (p?.sessionId !== sessionId) return;
    if (update.sessionUpdate === "config_option_update") {
      config = settings(update.configOptions);
      if (verified && !exact()) drifted = true;
      return;
    }
    if (update.sessionUpdate === "current_mode_update") {
      if (!opaqueId(update.currentModeId)) throw malformed();
      if (update.currentModeId !== "default") drifted = true;
      return;
    }
    const turn = active;
    if (!turn) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = record(update.content);
      const messageId = update.messageId;
      if (
        !content ||
        typeof content.type !== "string" ||
        (messageId != null && !opaqueId(messageId))
      )
        throw malformed();
      if (content.type !== "text") return;
      if (typeof content.text !== "string") throw malformed();
      emit(turn, {
        kind: "text",
        text: content.text,
        ...(messageId == null ? {} : { messageId }),
      });
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const { toolCallId } = update;
      const status = TOOL_STATES.find((state) => state === update.status);
      if (!opaqueId(toolCallId) || (update.status != null && !status))
        throw malformed();
      emit(turn, {
        kind: update.sessionUpdate,
        toolCallId,
        ...(status ? { status } : {}),
      });
    }
  }

  function finish(turn: Turn): void {
    clearTimeout(turn.timer);
    if (active === turn) active = undefined;
  }

  function stop(turn: Turn): void {
    if (active !== turn || turn.stopping || stdio.error) return;
    turn.stopping = true;
    turn.timer = setTimeout(
      () => stdio.retire(new Error("Antigravity ACP cancellation timed out.")),
      controlMs,
    );
    stdio.notify("session/cancel", { sessionId });
  }

  function prompt(text: string, onEvent: Turn["onEvent"] = () => undefined) {
    if (disposing) throw new Error("Antigravity session is disposed.");
    if (stdio.error) throw stdio.error;
    if (active)
      throw new Error("Antigravity session already has an active turn.");
    if (drifted || !exact()) throw exactSettingsError();
    if (typeof text !== "string")
      throw new Error("Antigravity requires a text prompt.");
    if (Buffer.byteLength(text) > MAX_FRAME) throw frameLimitError();
    checkAdmission?.();
    const turn: Turn = { onEvent, stopping: false };
    active = turn;
    try {
      const result = stdio
        .request(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text }] },
          turnMs,
          (reply) => {
            const result = turnResult(reply);
            finish(turn);
            return result;
          },
          (error) => {
            finish(turn);
            stdio.retire(error);
          },
        )
        .catch(async (error: unknown) => {
          await stdio.shutdown(false);
          throw error;
        });
      turn.result = result;
      return Object.freeze({ result, stop: () => stop(turn) });
    } catch (error) {
      finish(turn);
      throw error;
    }
  }

  async function close(): Promise<void> {
    if (closeSupported && sessionId && !stdio.error) {
      try {
        await stdio.request(
          "session/close",
          { sessionId },
          controlMs,
          () => undefined,
        );
      } catch {
        // Closing the native session is best effort. Process exit is not.
      }
    }
    await stdio.shutdown(!stdio.error);
  }

  function dispose(): Promise<void> {
    disposing ??= Promise.resolve().then(async () => {
      const turn = active;
      if (turn) {
        stop(turn);
        await turn.result?.catch(() => undefined);
      }
      await close();
    });
    return disposing;
  }

  async function select(configId: string, value: string): Promise<void> {
    if (isChoice(config, configId, value)) return;
    if (!config.get(configId)?.values.has(value)) throw exactSettingsError();
    checkAdmission?.();
    await stdio.request(
      "session/set_config_option",
      { sessionId, configId, value },
      setupMs,
      (reply) => {
        config = settings(reply.configOptions);
      },
    );
    if (!isChoice(config, configId, value)) throw exactSettingsError();
  }

  try {
    const resumeSupported = await stdio.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: {} },
      setupMs,
      (reply) => {
        if (reply.protocolVersion !== 1) throw malformed();
        const agent = record(reply.agentCapabilities);
        const caps = record(agent?.sessionCapabilities);
        if (
          (reply.agentCapabilities != null && !agent) ||
          (agent?.sessionCapabilities != null && !caps) ||
          (caps?.resume != null && !record(caps.resume)) ||
          (caps?.close != null && !record(caps.close))
        )
          throw malformed();
        closeSupported = record(caps?.close) !== undefined;
        return record(caps?.resume) !== undefined;
      },
    );
    if (resumeId && !resumeSupported)
      throw new Error("Antigravity CLI does not support session resume.");
    checkAdmission?.();
    await stdio.request(
      resumeId ? "session/resume" : "session/new",
      {
        cwd,
        mcpServers: [],
        _meta: { antigravity: { turnUsage: true } },
        ...(resumeId ? { sessionId: resumeId } : {}),
      },
      setupMs,
      (reply) => {
        const id =
          resumeId && reply.sessionId === undefined
            ? resumeId
            : reply.sessionId;
        if (!opaqueId(id) || (resumeId && id !== resumeId)) throw malformed();
        sessionId = id;
        config = settings(reply.configOptions);
      },
    );
    if (!isChoice(config, "mode", "default")) throw exactSettingsError();
    await select("model", model);
    await select("thought_level", effort);
    if (stdio.error) throw stdio.error;
    if (drifted || !exact()) throw exactSettingsError();
    verified = true;
    if (!sessionId) throw malformed();
    const handle: ResumeHandle = Object.freeze({ profileKey, sessionId });
    return Object.freeze({ handle, prompt, dispose });
  } catch (error) {
    await close();
    throw error;
  } finally {
    abortListener?.[Symbol.dispose]();
  }
}
