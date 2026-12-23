import { Buffer } from "node:buffer";
import { opaqueId, record } from "./protocol.ts";

export const ANTIGRAVITY = "antigravity";
const TEXT_BYTES = 4 * 1024 * 1024;

export type ResumeHandle = Readonly<{ profileKey: string; sessionId: string }>;
export type OpenSpec = Readonly<{
  profileKey: string;
  model: string;
  effort: string;
  resume?: ResumeHandle;
}>;

/** The harness-private JSON contract, not authority to choose a host or account. */
export function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | undefined {
  const fields = record(value);
  if (
    fields &&
    required.every((key) => Object.hasOwn(fields, key)) &&
    Reflect.ownKeys(fields).every(
      (key) =>
        typeof key === "string" &&
        (required.includes(key) || optional.includes(key)),
    )
  )
    return fields;
  return undefined;
}

export function decodeOpenSpec(value: unknown): OpenSpec | undefined {
  const spec = shape(value, ["profileKey", "model", "effort"], ["resume"]);
  if (!spec) return;
  const { profileKey, model, effort } = spec;
  if (!opaqueId(profileKey) || !opaqueId(model) || !opaqueId(effort)) return;
  if (!Object.hasOwn(spec, "resume")) return { profileKey, model, effort };
  const resume = shape(spec.resume, ["profileKey", "sessionId"]);
  const sessionId = resume?.sessionId;
  if (resume?.profileKey !== profileKey || !opaqueId(sessionId)) return;
  return { profileKey, model, effort, resume: { profileKey, sessionId } };
}

export function commandNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function promptText(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= TEXT_BYTES;
}

/** Bound the Worker's unacknowledged queue and the remote's text accumulation. */
export class TurnBudget {
  private items = 0;
  private bytes = 0;

  accept(text?: string): boolean {
    this.items++;
    if (text !== undefined) this.bytes += Buffer.byteLength(text);
    return this.items <= 4096 && this.bytes <= TEXT_BYTES;
  }
}

const OUTCOMES = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
] as const;
const COUNTERS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
] as const;

type Terminal = {
  promptId: number;
  stopReason: (typeof OUTCOMES)[number];
  usage?: Partial<Record<(typeof COUNTERS)[number], number>>;
};

export function decodeTerminal(
  value: unknown,
  id: number,
): Terminal | undefined {
  const result = shape(value, ["promptId", "stopReason"], ["usage"]);
  if (!result || result.promptId !== id) return;
  const stopReason = OUTCOMES.find((reason) => reason === result.stopReason);
  if (!stopReason) return;
  if (!Object.hasOwn(result, "usage")) return { promptId: id, stopReason };
  const fields = shape(result.usage, [], COUNTERS);
  if (!fields) return;
  const usage: NonNullable<Terminal["usage"]> = {};
  for (const key of COUNTERS) {
    if (!Object.hasOwn(fields, key)) continue;
    const count = fields[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      return;
    usage[key] = count;
  }
  return { promptId: id, stopReason, usage };
}
