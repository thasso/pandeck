import { expect, test } from "vitest";
import {
  normalizeOpenAiCompatibleBaseUrl,
  openAiCompatibleBaseUrlError,
} from "./openAiCompatibleValidation.ts";

for (const suffix of ["/", "/ /", "/ / /", "/\t/\n/", " // "])
  test(`endpoint normalization reaches a fixed point for ${JSON.stringify(suffix)}`, () => {
    const normalized = normalizeOpenAiCompatibleBaseUrl(
      `https://a.test/v1${suffix}`,
    );
    expect(normalized).toBe("https://a.test/v1");
    expect(normalizeOpenAiCompatibleBaseUrl(normalized)).toBe(normalized);
    expect(openAiCompatibleBaseUrlError(normalized)).toBeUndefined();
  });
