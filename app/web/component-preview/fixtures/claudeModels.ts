import type { ModelOption } from "@assistant/shared";

const claude = (
  id: string,
  name: string,
  extra: Partial<ModelOption> = {},
): ModelOption => ({
  provider: "claude-sdk",
  id,
  name,
  reasoning: true,
  supportedThinkingLevels: ["low", "medium", "high", "xhigh"],
  contextWindow: 1_000_000,
  ...extra,
});

/** Aliases first, as the picker lists them, then the exact versions. */
export const claudeVersionModels: ModelOption[] = [
  claude("opus", "Opus", {
    follows: { id: "claude-opus-5-6", name: "Opus-5.6", latest: true },
  }),
  claude("sonnet", "Sonnet", {
    follows: { id: "claude-sonnet-5-5", name: "Sonnet-5.5", latest: false },
  }),
  claude("haiku", "Haiku", {
    follows: { id: "claude-haiku-5-5", name: "Haiku-5.5", latest: true },
  }),
  claude("fable", "Fable", {
    follows: { id: "claude-fable-5-2", name: "Fable-5.2", latest: true },
  }),
  claude("claude-opus-5-6", "Opus-5.6", { versionOf: "opus" }),
  claude("claude-opus-5-5", "Opus-5.5", { versionOf: "opus" }),
  claude("claude-sonnet-5-6", "Sonnet-5.6", { versionOf: "sonnet" }),
  claude("claude-sonnet-5-5", "Sonnet-5.5", { versionOf: "sonnet" }),
  claude("claude-haiku-5-5", "Haiku-5.5", { versionOf: "haiku" }),
  claude("claude-fable-5-2", "Fable-5.2", { versionOf: "fable" }),
  claude("claude-fable-5-1", "Fable-5.1", { versionOf: "fable" }),
  {
    provider: "openai-codex",
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    reasoning: true,
    contextWindow: 400_000,
  },
];
