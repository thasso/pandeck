/**
 * An edge-owned OpenAI-compatible account's endpoint metadata (Task-1610,
 * `docs/workers.md` "Credentials"): its base URL, whether a key is set, its
 * thinking format, its discovered models and a revision every accepted save
 * bumps. It lives on the account's profile in `profiles.json` and travels on
 * gateway client 1.8's account list; it never holds the key, which only the
 * vault's `openai-compatible` record does (`compatAccounts.ts`).
 *
 * Every field is checked and bounded here, wherever it comes from: the wire,
 * the state file or a save. Only the model fields Pandeck reads are kept; the
 * client normalizes them again on read.
 */
import {
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_THINKING_FORMATS,
  type OpenAiCompatibleThinkingFormat,
} from "../../../shared/openAiCompatibleValidation.ts";

/** At most this many compatible accounts per user. */
export const MAX_COMPAT_ACCOUNTS_PER_USER = 16;
/** At most this many models per account. */
export const MAX_COMPAT_MODELS = 1000;
/** A model id is 1 to this many characters. */
const MAX_COMPAT_MODEL_ID = 512;
/**
 * One account's models as JSON, at most: sixteen accounts' lists still fit
 * one 2 MiB client-protocol message with room to spare.
 */
const MAX_COMPAT_MODELS_BYTES = 96 * 1024;
const MAX_MODEL_TEXT = 256;
const MAX_BASE_URL_CHARS = 2048;

/** One discovered model, as the edge keeps it. */
export interface CompatModel {
  id: string;
  name: string;
  input: Array<"text" | "image">;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  ownedBy?: string;
  status?: string;
  parameterCount?: number;
  sizeBytes?: number;
}

/** The endpoint metadata on an edge-owned compatible profile. */
export interface CompatEndpoint {
  /** Normalized; empty until one is saved. */
  baseUrl: string;
  apiKeyConfigured: boolean;
  thinkingFormat: OpenAiCompatibleThinkingFormat;
  models: CompatModel[];
  /** Bumped by every accepted save; discovery saves name the one they read. */
  revision: number;
}

export const EMPTY_COMPAT_ENDPOINT: CompatEndpoint = Object.freeze({
  baseUrl: "",
  apiKeyConfigured: false,
  thinkingFormat: "none",
  models: Object.freeze([]) as unknown as CompatModel[],
  revision: 0,
});

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isThinkingFormat(
  value: unknown,
): value is OpenAiCompatibleThinkingFormat {
  return OPENAI_COMPATIBLE_THINKING_FORMATS.some((format) => format === value);
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_MODEL_TEXT;

/** One model, or undefined when any kept field is malformed. */
function parseModel(value: unknown): CompatModel | undefined {
  const m = record(value);
  if (
    !m ||
    typeof m.id !== "string" ||
    m.id.length < 1 ||
    m.id.length > MAX_COMPAT_MODEL_ID ||
    typeof m.name !== "string" ||
    m.name.length > MAX_COMPAT_MODEL_ID ||
    !Array.isArray(m.input) ||
    m.input.length > 2 ||
    !m.input.every((v) => v === "text" || v === "image") ||
    !count(m.contextWindow) ||
    !count(m.maxTokens) ||
    typeof m.reasoning !== "boolean" ||
    (m.ownedBy !== undefined && !text(m.ownedBy)) ||
    (m.status !== undefined && !text(m.status)) ||
    (m.parameterCount !== undefined && !count(m.parameterCount)) ||
    (m.sizeBytes !== undefined && !count(m.sizeBytes))
  )
    return undefined;
  return {
    id: m.id,
    name: m.name,
    input: [...(m.input as Array<"text" | "image">)],
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    reasoning: m.reasoning,
    ...(m.ownedBy !== undefined ? { ownedBy: m.ownedBy as string } : {}),
    ...(m.status !== undefined ? { status: m.status as string } : {}),
    ...(m.parameterCount !== undefined
      ? { parameterCount: m.parameterCount as number }
      : {}),
    ...(m.sizeBytes !== undefined ? { sizeBytes: m.sizeBytes as number } : {}),
  };
}

/**
 * A model list within every bound, each model reduced to its known fields;
 * undefined when the list, any model or the total size is out of bounds.
 */
export function parseCompatModels(value: unknown): CompatModel[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_COMPAT_MODELS)
    return undefined;
  const models: CompatModel[] = [];
  for (const entry of value) {
    const model = parseModel(entry);
    if (!model) return undefined;
    models.push(model);
  }
  return Buffer.byteLength(JSON.stringify(models)) <= MAX_COMPAT_MODELS_BYTES
    ? models
    : undefined;
}

/** The endpoint metadata, or undefined when any field is malformed. */
export function parseCompatEndpoint(
  value: unknown,
): CompatEndpoint | undefined {
  const e = record(value);
  if (
    !e ||
    typeof e.baseUrl !== "string" ||
    e.baseUrl.length > MAX_BASE_URL_CHARS ||
    e.baseUrl !== normalizeOpenAiCompatibleBaseUrl(e.baseUrl) ||
    typeof e.apiKeyConfigured !== "boolean" ||
    !isThinkingFormat(e.thinkingFormat) ||
    typeof e.revision !== "number" ||
    !Number.isSafeInteger(e.revision) ||
    e.revision < 0
  )
    return undefined;
  const models = parseCompatModels(e.models);
  if (!models) return undefined;
  return {
    baseUrl: e.baseUrl,
    apiKeyConfigured: e.apiKeyConfigured,
    thinkingFormat: e.thinkingFormat,
    models,
    revision: e.revision,
  };
}
