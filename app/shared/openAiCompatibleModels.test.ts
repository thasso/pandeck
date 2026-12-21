/**
 * S-T1 (Task-1617 PR2): the shared `/models` mapper keeps the behaviour it
 * had inside `openAiCompatibleAccounts.ts`, for Pandeck's local and relay
 * Tests and the gateway page's discovery alike.
 */
import { describe, expect, test } from "vitest";
import {
  modelsFromApiAnswer,
  positiveInteger,
} from "./openAiCompatibleModels.ts";

describe("modelsFromApiAnswer", () => {
  test("a plain entry: the trimmed id is the name, with the defaults", () => {
    expect(modelsFromApiAnswer({ data: [{ id: "  qwen  " }] })).toEqual([
      {
        id: "qwen",
        name: "qwen",
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 16_384,
        reasoning: false,
      },
    ]);
  });

  test("llama.cpp meta and status, OpenRouter modalities, owned_by", () => {
    expect(
      modelsFromApiAnswer({
        data: [
          {
            id: "m",
            owned_by: "llamacpp",
            status: { value: "loaded" },
            meta: { n_ctx: 8192.9, n_params: 7.5e9, size: 4e9 },
            architecture: { input_modalities: ["TEXT", "image", "audio"] },
          },
        ],
      }),
    ).toEqual([
      {
        id: "m",
        name: "m",
        input: ["text", "image"],
        contextWindow: 8192,
        maxTokens: 8192,
        reasoning: false,
        ownedBy: "llamacpp",
        status: "loaded",
        parameterCount: 7.5e9,
        sizeBytes: 4e9,
      },
    ]);
  });

  test("n_ctx_train is the fallback; maxTokens is at most 16,384", () => {
    const [model] = modelsFromApiAnswer({
      data: [{ id: "m", meta: { n_ctx: 0, n_ctx_train: 65_536 } }],
    });
    expect(model).toMatchObject({ contextWindow: 65_536, maxTokens: 16_384 });
  });

  test("non-positive and non-finite counts are dropped; unknown modalities default to text", () => {
    const [model] = modelsFromApiAnswer({
      data: [
        {
          id: "m",
          owned_by: "",
          status: { value: 3 },
          meta: { n_ctx: -1, n_params: 0, size: Number.POSITIVE_INFINITY },
          architecture: { input_modalities: ["audio"] },
        },
      ],
    });
    expect(model).toEqual({
      id: "m",
      name: "m",
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 16_384,
      reasoning: false,
    });
  });

  test("a non-object answer or no data array maps to none; entries without an id are dropped", () => {
    for (const answer of [null, "x", 1, [], {}, { data: "x" }, { data: {} }])
      expect(modelsFromApiAnswer(answer), JSON.stringify(answer)).toEqual([]);
    expect(
      modelsFromApiAnswer({
        data: [null, "m", { id: "" }, { id: "  " }, { id: 3 }, { id: "ok" }],
      }).map((model) => model.id),
    ).toEqual(["ok"]);
  });
});

test("positiveInteger floors positive finite numbers only", () => {
  expect(positiveInteger(4096.5)).toBe(4096);
  expect(positiveInteger(2 ** 53)).toBe(2 ** 53);
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null])
    expect(positiveInteger(value)).toBeUndefined();
});
