/**
 * The OpenAI-compatible `GET <baseUrl>/models` answer, mapped to models, for
 * Pandeck's own discovery (local and relay Tests) and the gateway edge's
 * page discovery (Task-1617). Import-free, not even a type, so the gateway
 * may load it (`workerBoundary.test.ts`).
 */

/** One mapped model: the fields of `OpenAiCompatibleModelInfo`. */
export interface OpenAiCompatibleApiModel {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** A positive finite number, floored; undefined otherwise. */
export function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function inputModalities(value: unknown): Array<"text" | "image"> {
  if (!Array.isArray(value)) return ["text"];
  const mapped = value
    .map((item) => (typeof item === "string" ? item.toLowerCase() : ""))
    .filter(
      (item): item is "text" | "image" => item === "text" || item === "image",
    );
  return mapped.length > 0 ? [...new Set(mapped)] : ["text"];
}

/**
 * One `/models` entry. Only `id` is standard; the rest are optional server
 * extensions read when present: llama.cpp's `meta` (context size, parameter
 * count, file size) and `status`, and `architecture.input_modalities` as
 * OpenRouter-style servers report it.
 */
function modelFromApi(raw: unknown): OpenAiCompatibleApiModel | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim())
    return undefined;
  const architecture = isRecord(raw.architecture)
    ? raw.architecture
    : undefined;
  const meta = isRecord(raw.meta) ? raw.meta : undefined;
  const status =
    isRecord(raw.status) && typeof raw.status.value === "string"
      ? raw.status.value
      : undefined;
  const input = inputModalities(architecture?.input_modalities);
  const contextWindow =
    positiveInteger(meta?.n_ctx) ??
    positiveInteger(meta?.n_ctx_train) ??
    128_000;
  const id = raw.id.trim();
  return {
    id,
    name: id,
    input,
    contextWindow,
    maxTokens: Math.min(contextWindow, 16_384),
    // Recomputed from the thinking format on normalization.
    reasoning: false,
    ...(typeof raw.owned_by === "string" && raw.owned_by
      ? { ownedBy: raw.owned_by }
      : {}),
    ...(status ? { status } : {}),
    ...(positiveInteger(meta?.n_params)
      ? { parameterCount: positiveInteger(meta?.n_params)! }
      : {}),
    ...(positiveInteger(meta?.size)
      ? { sizeBytes: positiveInteger(meta?.size)! }
      : {}),
  };
}

/**
 * A parsed `/models` answer's models: a non-object answer or one without a
 * `data` array maps to none, and an entry without a non-empty string `id`
 * is dropped.
 */
export function modelsFromApiAnswer(
  parsed: unknown,
): OpenAiCompatibleApiModel[] {
  const data =
    isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
  return data
    .map(modelFromApi)
    .filter((model): model is OpenAiCompatibleApiModel => Boolean(model));
}
