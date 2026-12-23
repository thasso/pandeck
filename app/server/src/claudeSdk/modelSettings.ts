/**
 * The `claude-sdk` harness's model and thinking layer: the harness-wide
 * settings applied to EVERY run, the curated model list with its alias
 * normalization, and the mapping from a {@link ThinkingLevel} onto the SDK's
 * thinking shape.
 *
 * Split out of `./options.ts` because it is PERSONA-FREE. Helper runs
 * (`./oneShot.ts`) are reached from tool modules by contract
 * (`../tools/CLAUDE.md`), so their path must not drag in the persona registry —
 * which composes the tool catalog, which composes those very tool modules.
 */
import {
  CLAUDE_SDK_PROVIDER,
  claudeVersionName,
  isClaudeExactVersion,
  parseClaudeVersion,
  type ModelOption,
  type ThinkingLevel,
} from "@assistant/shared";
import type { ClaudeSdkOptions, ClaudeSdkSettings } from "./sdkSeam.ts";

/**
 * How long the CLI keeps a native transcript under `CLAUDE_CONFIG_DIR` before
 * its own sweep deletes it. The native `.jsonl` is the ONLY thing a fork can be
 * cut from (`forkSession` copies from it), so the vendor default of 30 days
 * silently expires forkability — and a session's own uuid anchors with it.
 * Retention of PA-owned session data is PA's decision, so hold the file for ten
 * years and let the app's own deletion path be the one that removes it.
 */
const NATIVE_TRANSCRIPT_RETENTION_DAYS = 3650;

/**
 * The GLOBAL, harness-wide settings layer applied to every `claude-sdk` run —
 * interactive sessions and headless one-shot runs alike. Two decisions live
 * here: Claude's own native "auto-memory" is off, and native transcript
 * retention is PA's, not the CLI's.
 *
 * This app has its own first-class Memory system (the `memory_*` tools + the
 * memory domain), which is authoritative. Claude's separate on-disk auto-memory
 * store (default `<CLAUDE_CONFIG_DIR>/projects/<cwd>/memory/`) would be redundant and
 * could diverge/conflict, so we disable both its reads/writes
 * (`autoMemoryEnabled`) and the background consolidation pass
 * (`autoDreamEnabled`). Applied as an inline flag-layer `settings` object — the
 * highest-priority user-controlled settings tier — so it holds regardless of
 * any on-disk settings in the account's config directory and independently of
 * `settingSources`.
 */
export const CLAUDE_SDK_HARNESS_SETTINGS = {
  autoMemoryEnabled: false,
  autoDreamEnabled: false,
  cleanupPeriodDays: NATIVE_TRANSCRIPT_RETENTION_DAYS,
} as const satisfies ClaudeSdkSettings;

/**
 * A curated Claude model: the alias the picker advertises and a session
 * persists, plus the concrete ids it can run. The in-process SDK takes a
 * concrete `--model` string, chosen per account (`./modelResolution.ts`).
 */
export type CuratedClaudeModel = ModelOption & {
  /**
   * The concrete ids this alias runs, newest first. An account runs the first
   * one its model listing names; the first is also the account-free default.
   * Empty only for a listed family no listing has named since boot.
   */
  sdkModelIds: readonly string[];
  /**
   * Whether an account whose listing is unknown (no successful read, gateway
   * off) may run this alias. False for an entitlement-gated model: it runs
   * only where a listing names one of its ids.
   */
  offeredWhenUnknown: boolean;
};

/**
 * Curated Claude SDK models. The picker advertises stable aliases (opus/sonnet/
 * haiku/fable/mythos); each run resolves the concrete id on its account.
 */
export const CLAUDE_SDK_MODELS: CuratedClaudeModel[] = [
  // Opus 5.6, else 5.5: same adaptive-thinking surface, 1M context, 128k
  // output and $4/$20 per MTok (pi 1.11.0's registry). Like the `fable` entry
  // below, `opus` is an ALIAS re-resolved on every run: an account runs 5.6
  // where it lists it and 5.5 where it does not yet, and existing opus sessions
  // move on their next turn — accepted on resume with history retained, but the
  // first turn re-reads the transcript uncached because the prompt cache is
  // per-model.
  //
  // Opus runs with a 1M window under the plain id: sessions report 1M, so the
  // compaction-window range reaches 1M before the first `result`. A session
  // that learns a different window reports it through `claudeSdkModelOption`.
  {
    provider: CLAUDE_SDK_PROVIDER,
    id: "opus",
    name: "Opus",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
    contextWindow: 1_000_000,
    sdkModelIds: ["claude-opus-5-6", "claude-opus-5-5"],
    offeredWhenUnknown: true,
  },
  // Sonnet (5.6, else 5.5) and Haiku 5.5 are aliases like Opus above: existing
  // sessions move on their next turn and re-read history uncached. Both reject
  // the API's `{type:"disabled"}` (Sonnet always, Haiku above `high`), but the
  // bundled CLI translates `--thinking=disabled` per model, so `off` stays.
  {
    provider: CLAUDE_SDK_PROVIDER,
    id: "sonnet",
    name: "Sonnet",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
    contextWindow: 200_000,
    sdkModelIds: ["claude-sonnet-5-6", "claude-sonnet-5-5"],
    offeredWhenUnknown: true,
  },
  {
    provider: CLAUDE_SDK_PROVIDER,
    id: "haiku",
    name: "Haiku",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high", "xhigh"],
    contextWindow: 200_000,
    sdkModelIds: ["claude-haiku-5-5"],
    offeredWhenUnknown: true,
  },
  // Fable's thinking is ALWAYS on (see reasoningToThinking): the API rejects a
  // disabled/fixed-budget thinking config, so `off` is intentionally omitted
  // from its levels. 1M context window, 128k output (measured `/v1/models`
  // objects of 5.1 and 5.2).
  //
  // The `fable` alias — not a concrete id — is what a session persists, and the
  // id is re-resolved on every run, resumes included: 5.2 where the account
  // lists it, else 5.1. So a session moves between versions on its next turn
  // when a newer one is listed or it changes account: sound (the wire id is
  // accepted on resume and history is retained) but it re-reads the whole
  // history uncached, because the prompt cache is per-model.
  {
    provider: CLAUDE_SDK_PROVIDER,
    id: "fable",
    name: "Fable",
    reasoning: true,
    supportedThinkingLevels: ["low", "medium", "high", "xhigh"],
    contextWindow: 1_000_000,
    sdkModelIds: ["claude-fable-5-2", "claude-fable-5-1"],
    offeredWhenUnknown: true,
  },
  // Mythos is entitlement-gated: only some subscriptions list it, so it runs
  // only on an account whose listing names a mythos id, never on an unknown
  // one. Its measured capabilities equal Fable's: adaptive thinking only (no
  // `off`), 1M context, 128k output.
  {
    provider: CLAUDE_SDK_PROVIDER,
    id: "mythos",
    name: "Mythos",
    reasoning: true,
    supportedThinkingLevels: ["low", "medium", "high", "xhigh"],
    contextWindow: 1_000_000,
    sdkModelIds: ["claude-mythos-5-2", "claude-mythos-5-1"],
    offeredWhenUnknown: false,
  },
];

/**
 * A Claude alias: a curated one (`opus`) or a family an account listed that
 * the curated list does not know yet (`claude-lyra-6` makes `lyra`).
 */
export type ClaudeSdkModelAlias = string;

/** Concrete ids newest first; anything that is not a version is dropped. */
export function newestClaudeVersionsFirst(ids: Iterable<string>): string[] {
  return [...ids]
    .map(parseClaudeVersion)
    .filter((version) => version !== undefined)
    .sort((a, b) => b.major - a.major || b.minor - a.minor)
    .map((version) => version.id);
}

/**
 * Every concrete id an account listing named, by family. Families the
 * curated list lacks become aliases from these ids; the curated ones are
 * judged by their own entries. Only grows: a family once seen stays known.
 */
const seenVersions = new Map<string, Set<string>>();

/** Record the concrete ids a Claude account listing named. */
export function noteClaudeModelIds(ids: Iterable<string>): void {
  for (const id of ids) {
    const version = parseClaudeVersion(id);
    if (!version) continue;
    const family = seenVersions.get(version.family) ?? new Set<string>();
    family.add(id);
    seenVersions.set(version.family, family);
  }
}

/** Tests only: forget every listed family. */
export function resetSeenClaudeVersionsForTests(): void {
  seenVersions.clear();
}

/** Thinking for a family nothing is known about: adaptive, never off. */
const UNKNOWN_FAMILY_THINKING: ThinkingLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

function isCuratedAlias(id: string): boolean {
  return CLAUDE_SDK_MODELS.some((model) => model.id === id);
}

/**
 * A family the curated list lacks. It runs only where a listing names one of
 * its ids, like an entitlement-gated alias, and its limits are the cautious
 * defaults until the curated list learns them. Until a listing names one of
 * its ids (a session restored before the first listing arrives) it has no
 * candidate and runs nowhere: it never stands in for Sonnet.
 */
function listedFamilyModel(family: string): CuratedClaudeModel {
  return {
    provider: CLAUDE_SDK_PROVIDER,
    id: family,
    name: claudeVersionName(family),
    reasoning: true,
    supportedThinkingLevels: UNKNOWN_FAMILY_THINKING,
    contextWindow: 200_000,
    sdkModelIds: newestClaudeVersionsFirst(seenVersions.get(family) ?? []),
    offeredWhenUnknown: false,
  };
}

/** A bare family name (`lyra`): what a session on a listed family stores. */
const FAMILY_ALIAS = /^[a-z]+$/;

/** Every alias: the curated ones, then the families only a listing named. */
export function claudeAliasModels(): CuratedClaudeModel[] {
  return [
    ...CLAUDE_SDK_MODELS,
    ...[...seenVersions.keys()]
      .filter((family) => !isCuratedAlias(family))
      .sort()
      .map(listedFamilyModel),
  ];
}

/** Normalize a recognized Claude model id to its alias. */
export function knownClaudeSdkModelAlias(
  id: string | undefined,
): ClaudeSdkModelAlias | undefined {
  if (!id) return undefined;
  const value = id.toLowerCase();
  // Mythos first: any id naming it is Mythos, whatever else it contains.
  if (value.includes("mythos")) return "mythos";
  if (value.includes("opus")) return "opus";
  if (value.includes("sonnet")) return "sonnet";
  if (value.includes("haiku")) return "haiku";
  if (value.includes("fable")) return "fable";
  const version = parseClaudeVersion(value);
  if (version) return version.family;
  return seenVersions.has(value) ? value : undefined;
}

/** Normalize arbitrary configuration input, defaulting unknown values to Sonnet. */
export function claudeSdkModelAlias(
  id: string | undefined,
): ClaudeSdkModelAlias {
  return knownClaudeSdkModelAlias(id) ?? "sonnet";
}

/**
 * The model id a Claude session stores: an exact version as given (the
 * session stays on it), anything else as its alias (the session follows it),
 * an unknown id as Sonnet.
 */
export function claudeSessionModelId(id: string | undefined): string {
  if (id && isClaudeExactVersion(id)) return id;
  // A family only a listing names stays itself, though no listing named it
  // since boot: it must never turn into Sonnet before the listing arrives.
  return (
    knownClaudeSdkModelAlias(id) ??
    (id && FAMILY_ALIAS.test(id) ? id : "sonnet")
  );
}

/**
 * The alias entry for what a session stores (`claudeSessionModelId`): a
 * curated alias, a listed family (an exact version is its family's), or
 * Sonnet for anything else.
 */
export function claudeSdkModel(id: string | undefined): CuratedClaudeModel {
  const alias = claudeSessionModelId(id);
  const family = parseClaudeVersion(alias)?.family ?? alias;
  return (
    CLAUDE_SDK_MODELS.find((m) => m.id === family) ?? listedFamilyModel(family)
  );
}

/**
 * The account-free concrete SDK `--model` string for an alias/id: an exact
 * version itself, an alias its first (newest) candidate. A run on an account
 * resolves per account instead (`./modelResolution.ts`).
 */
export function claudeSdkModelId(id: string | undefined): string {
  if (id && isClaudeExactVersion(id)) return id;
  const model = claudeSdkModel(id);
  return model.sdkModelIds[0] ?? model.id;
}

/**
 * A {@link ModelOption} for the picker, given an alias/id. An optional
 * `contextWindow` override lets the session report the real provider window
 * (e.g. 1M for Sonnet[1m]) once it's learned from a `result` message, instead of
 * the curated 200k default.
 */
export function claudeSdkModelOption(
  id: string | undefined,
  contextWindow?: number,
): ModelOption {
  const {
    sdkModelIds: _sdkModelIds,
    offeredWhenUnknown: _offeredWhenUnknown,
    ...alias
  } = claudeSdkModel(id);
  // An exact version is its alias's model under its own id and name.
  const option: ModelOption =
    id && isClaudeExactVersion(id)
      ? { ...alias, id, name: claudeVersionName(id), versionOf: alias.id }
      : alias;
  return contextWindow ? { ...option, contextWindow } : option;
}

/**
 * THINKING OPTION SHAPE — per-model, settled against the installed SDK types and
 * each model's actual API constraints (see the adaptive/extended-thinking docs).
 *
 * The installed `@anthropic-ai/claude-agent-sdk` v0.3.281 `Options` accepts a
 * `thinking: ThinkingConfig` ({type:"adaptive",display?} | {type:"enabled",budgetTokens,display?}
 * | {type:"disabled"}) plus a separate `effort: EffortLevel`, and forwards them
 * to the CLI as `--thinking` / `--thinking-display` / `--max-thinking-tokens` /
 * `--effort`.
 *
 * Policy: every curated model (Opus 5.5 / Sonnet 5.5 / Haiku 5.5 / Fable /
 * Mythos) uses ADAPTIVE thinking with `effort` and `display:"summarized"` so
 * summaries stream (mirrors the pi harness). They REJECT a fixed `budgetTokens`
 * (400), so we never send one. A model whose levels lack `off` (Fable, Mythos)
 * can't disable thinking (400) — its `off` becomes lowest-effort adaptive; the
 * others send `off` as {type:"disabled"}, which the CLI maps to each model's
 * lowest thinking setting.
 */
export function reasoningToThinking(
  level: ThinkingLevel,
  modelId?: string,
): Pick<ClaudeSdkOptions, "thinking" | "effort"> {
  // A model without an `off` level always thinks; the others honor `off` as
  // disabled.
  const levels = claudeSdkModel(modelId).supportedThinkingLevels;
  const alwaysThinks = levels !== undefined && !levels.includes("off");
  if (level === "off" && !alwaysThinks) {
    return { thinking: { type: "disabled" } };
  }
  const effortLevel = level === "off" ? "low" : level;
  return {
    thinking: { type: "adaptive", display: "summarized" },
    effort: thinkingLevelToEffort(effortLevel),
  };
}

function thinkingLevelToEffort(
  level: Exclude<ThinkingLevel, "off">,
): NonNullable<ClaudeSdkOptions["effort"]> {
  switch (level) {
    case "medium":
    case "high":
    case "xhigh":
      return level;
    case "max":
      return "xhigh";
    case "minimal":
    case "low":
    default:
      return "low";
  }
}
