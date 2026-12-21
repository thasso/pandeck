import { describe, expect, it } from "vitest";
import { leafWrites } from "./settingsWrites.ts";

describe("leafWrites", () => {
  it("writes each set field at its own path, skipping undefined ones", () => {
    expect(
      leafWrites("memory", {
        maxCards: 9,
        loadingEnabled: false,
        learningMode: undefined,
      }),
    ).toEqual([
      { path: "memory.maxCards", value: 9 },
      { path: "memory.loadingEnabled", value: false },
    ]);
  });

  it("keeps a list or empty string as one value", () => {
    expect(
      leafWrites("speechToText", {
        vocabulary: [{ from: "pan deck", to: "Pandeck" }],
        modelId: "",
      }),
    ).toEqual([
      {
        path: "speechToText.vocabulary",
        value: [{ from: "pan deck", to: "Pandeck" }],
      },
      { path: "speechToText.modelId", value: "" },
    ]);
  });
});
