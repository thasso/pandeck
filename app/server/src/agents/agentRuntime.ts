/**
 * Whether an agent definition can RUN right now (`docs/agent-definitions.md`
 * "Model and effort", "Tools"): its models resolve against the connected
 * accounts, its effort fits each of them, the tools it denies exist for its
 * persona, and the skills it mounts are valid library skills.
 *
 * None of this is the manifest's content rule — it depends on accounts,
 * Settings and the skills library, which change without the file changing —
 * so it is checked when a definition is written and again when one is
 * spawned, never by the scanner.
 */
import {
  clampThinkingLevelForModel,
  estimateSpawnCompactionWindow,
  type CompactionWindowEstimate,
  isCodingAgentType,
  type ModelOption,
  type ThinkingLevel,
} from "@assistant/shared";
import { listCredentialProfiles } from "../credentialProfiles.ts";
import { modelsForAccount, pinnedModelIdsFor } from "../harnesses/models.ts";
import { EntryValidationError } from "../library/entryManifest.ts";
import { scanSkillLibrary, skillLibraryStore } from "../skills/skillLibrary.ts";
import {
  AGENT_DEFAULT_EFFORT,
  AGENT_NATIVE_TOOLS,
  type AgentManifest,
  type AgentPersona,
} from "./agentLibrary.ts";

/** What a definition runs as, once resolved. */
export interface AgentRuntime {
  model: ModelOption;
  /**
   * The concrete version the definition pinned, when it named one rather than
   * the alias (`claude-opus-5-5` for `opus`): what the session must run, even
   * after the alias moves on.
   */
  pinnedModel?: string;
  /**
   * The effort it runs at: the definition's, or the default when it names
   * none, fitted to the levels the model supports. The one value a card shows,
   * an approval checks and a spawn freezes.
   */
  thinkingLevel: ThinkingLevel;
  compactionWindow?: CompactionWindowEstimate & { estimated?: true };
}

/** One listed model as it resolves now, or why it cannot run. */
export type AgentModelChoice =
  | { spec: string; runtime: AgentRuntime; problem?: undefined }
  | { spec: string; problem: string; runtime?: undefined };

/** `provider/id`, plus the version a pin holds an alias to. */
export function agentRuntimeLabel(runtime: AgentRuntime): string {
  return `${runtime.model.provider}/${runtime.model.id}${
    runtime.pinnedModel ? ` (${runtime.pinnedModel})` : ""
  }`;
}

/** The outside state a runtime check reads; injectable for tests. */
export interface AgentRuntimeSources {
  models(includeDisabled?: boolean): Promise<readonly AgentModelOption[]>;
  skillNames(): Promise<readonly string[]>;
  toolNames(persona: AgentPersona): Promise<readonly string[]>;
}

/**
 * A model as a definition may name it: its id, and for an alias model the
 * concrete versions a connected account can run under it, newest first
 * (`fable` → `claude-fable-5-2`, `claude-fable-5-1`).
 */
export type AgentModelOption = ModelOption & { pinnedIds?: readonly string[] };

/** How many candidate ids a resolution failure names. */
const MAX_LISTED_MODELS = 12;

/** Known models, enabled-only except when resolving a spawn's fallback candidates. */
async function connectedModels(
  includeDisabled = false,
): Promise<AgentModelOption[]> {
  const byKey = new Map<string, AgentModelOption>();
  const profiles = listCredentialProfiles().filter(
    (profile) => profile.enabled || includeDisabled,
  );
  for (const profile of profiles) {
    const models = await modelsForAccount(profile).catch(() => []);
    for (const model of models) {
      // A definition pins an exact Claude version through its alias's
      // `pinnedIds`, so the version rows would only make a spec ambiguous.
      if (model.versionOf) continue;
      const key = `${model.provider}:${model.id}`;
      if (!profile.enabled && byKey.has(key)) continue;
      byKey.set(key, model);
    }
  }
  // Each alias's pins over every account in scope, in candidate order, so
  // the catalog never depends on the accounts' order.
  const pins = pinnedModelIdsFor(profiles);
  return [...byKey.entries()].map(([key, model]) => {
    const pinnedIds = pins.get(key);
    return pinnedIds ? { ...model, pinnedIds } : model;
  });
}

const liveSources: AgentRuntimeSources = {
  models: connectedModels,
  async skillNames() {
    await skillLibraryStore.ensureInitialized();
    const scan = await scanSkillLibrary(skillLibraryStore.root);
    return scan.entries.map((entry) => entry.name);
  },
  async toolNames(persona) {
    // Imported here, not at the top: the catalog composes the agent tools,
    // which reach this module, so a static import would close a cycle.
    const { agentToolsFor } = await import("../tools/catalog.ts");
    return agentToolsFor(persona).map((tool) => tool.name);
  },
};

let activeSources = liveSources;

/** Test-only seam: run runtime checks against fixed accounts, skills and tools. */
export function setAgentRuntimeSourcesForTests(
  sources: AgentRuntimeSources | null,
): void {
  activeSources = sources ?? liveSources;
}

/**
 * The pinned version `spec` names on `model` (`claude-fable-5-1`, or
 * `claude-sdk/claude-fable-5-1`), if any.
 */
function pinnedIdNamed(
  spec: string,
  model: AgentModelOption,
): string | undefined {
  const wanted = spec.toLowerCase();
  return model.pinnedIds?.find((id) =>
    [id, `${model.provider}/${id}`].some(
      (form) => form.toLowerCase() === wanted,
    ),
  );
}

/**
 * Resolve a definition's `model` to exactly one model a connected account
 * offers. An exact id wins — a model's own id, or a concrete version an alias
 * model can run on a connected account (`claude-fable-5-1` resolves to
 * `fable` only while some account can run exactly that version, so a pin
 * never silently follows the alias to another one). Otherwise the spec must
 * equal one hyphen-separated token of exactly one id (`sol` → `gpt-6.1-sol`).
 * `provider/id` names one row when two providers offer the same id, pins
 * included (`claude-sdk/claude-opus-5-5`). Never a guess: none, or more than
 * one, is a refusal that names the candidates.
 */
export function resolveAgentModel(
  spec: string,
  models: readonly AgentModelOption[],
): AgentModelOption {
  const wanted = spec.toLowerCase();
  const exact = models.filter(
    (model) =>
      model.id.toLowerCase() === wanted ||
      // `provider/id` names one row even when two providers offer the id.
      `${model.provider}/${model.id}`.toLowerCase() === wanted ||
      pinnedIdNamed(spec, model) !== undefined,
  );
  if (exact.length === 1) return exact[0]!;
  const matches =
    exact.length > 1
      ? exact
      : models.filter((model) =>
          model.id.toLowerCase().split("-").includes(wanted),
        );
  if (matches.length === 1) return matches[0]!;
  const named = (list: readonly AgentModelOption[]) =>
    list
      .slice(0, MAX_LISTED_MODELS)
      .map((model) => `${model.provider}/${model.id}`)
      .join(", ");
  if (matches.length > 1)
    throw new EntryValidationError(
      `Model "${spec}" matches more than one connected model (${named(matches)}); name one of them exactly, as provider/id.`,
    );
  throw new EntryValidationError(
    models.length === 0
      ? `Model "${spec}" cannot resolve: no enabled account offers any model.`
      : `No enabled account offers a model "${spec}". Use an alias such as opus or an exact id: ${named(models)}.`,
  );
}

/** A file's list of names, quoted a few at a time: it holds up to 64. */
function quoteFew(names: readonly string[]): string {
  const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
  return `${names.slice(0, 5).join(", ")}${more}`;
}

/** Tools a definition may not deny: every spawn depends on them. */
const AGENT_REQUIRED_TOOLS = ["session_send_prompt"] as const;

/** Resolve one listed model and fit the definition's effort to it. */
function agentRuntimeFor(
  spec: string,
  effort: ThinkingLevel | undefined,
  models: readonly AgentModelOption[],
  compactionWindow?: number,
): AgentRuntime {
  const model = resolveAgentModel(spec, models);
  const { pinnedIds: _pinnedIds, ...option } = model;
  const pinned = pinnedIdNamed(spec, model);
  const window =
    compactionWindow !== undefined
      ? estimateSpawnCompactionWindow(option, {
          tokens: compactionWindow,
          source: "definition",
          rowAbove: "refuse",
        })
      : undefined;
  return {
    ...(window && !("refused" in window) ? { compactionWindow: window } : {}),
    model: option,
    ...(pinned !== undefined ? { pinnedModel: pinned } : {}),
    thinkingLevel: clampThinkingLevelForModel(
      option,
      effort ?? AGENT_DEFAULT_EFFORT,
    ),
  };
}

/**
 * Check everything about a definition that its file alone cannot prove, and
 * throw ONE refusal naming every problem. It answers every listed model in
 * order. `checkModel: false` skips the models (an edit that leaves models and
 * effort alone must not fail because an account was disconnected since the
 * definition was approved). `"each"` reports a model that cannot run on its
 * own row rather than refusing: a spawn needs only the one it runs on.
 */
export async function checkAgentRuntime(
  manifest: Pick<
    AgentManifest,
    | "persona"
    | "models"
    | "effort"
    | "denyTools"
    | "skills"
    | "compactionWindow"
  >,
  options: {
    checkModel?: boolean | "each";
    includeDisabledModels?: boolean;
    sources?: AgentRuntimeSources;
  } = {},
): Promise<AgentModelChoice[] | undefined> {
  const sources = options.sources ?? activeSources;
  const problems: string[] = [];
  let choices: AgentModelChoice[] | undefined;
  if (options.checkModel !== false) {
    const models = await sources.models();
    const knownModels = options.includeDisabledModels
      ? await sources.models(true)
      : models;
    choices = manifest.models.map((spec) => {
      try {
        let candidates = models;
        if (options.includeDisabledModels) {
          // Disabled models must not make a healthy alias ambiguous or
          // change its resolved version. Consult them only after refusal.
          try {
            resolveAgentModel(spec, models);
          } catch {
            candidates = knownModels;
          }
        }
        return {
          spec,
          runtime: agentRuntimeFor(
            spec,
            manifest.effort,
            candidates,
            manifest.compactionWindow,
          ),
        };
      } catch (error) {
        return { spec, problem: (error as Error).message };
      }
    });
    if (options.checkModel !== "each") {
      const seen = new Map<string, string>();
      for (const choice of choices) {
        if (choice.problem !== undefined) {
          problems.push(choice.problem);
          continue;
        }
        // Two specs for one model would offer a caller a choice that is none.
        const label = agentRuntimeLabel(choice.runtime);
        const earlier = seen.get(label);
        if (earlier !== undefined)
          problems.push(
            `Models "${earlier}" and "${choice.spec}" both resolve to ${label}; list it once.`,
          );
        else seen.set(label, choice.spec);
      }
    }
  }
  if (manifest.denyTools.length > 0) {
    // Only the coding persona has native tools to deny.
    const coding = isCodingAgentType(manifest.persona);
    const known = new Set<string>([
      ...(coding ? AGENT_NATIVE_TOOLS : []),
      ...(await sources.toolNames(manifest.persona)),
    ]);
    const unknown = manifest.denyTools.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      problems.push(
        `tools.deny names ${quoteFew(unknown)}, which the ${manifest.persona} persona does not have; deny only its own tools (unprefixed, e.g. worktree_push)${coding ? ` or ${AGENT_NATIVE_TOOLS.join(", ")}` : ""}.`,
      );
    }
    // A spawned agent reports back with it; denied, its coordinator — which
    // has no watchdog — would wait on silence.
    for (const name of AGENT_REQUIRED_TOOLS)
      if (manifest.denyTools.includes(name))
        problems.push(
          `tools.deny names ${name}, which a spawned agent needs to report back to the session that started it.`,
        );
  }
  if (manifest.skills.length > 0) {
    const valid = new Set(await sources.skillNames());
    const missing = manifest.skills.filter((name) => !valid.has(name));
    if (missing.length > 0)
      problems.push(
        `skills names ${quoteFew(missing)}, which the skills library does not declare as valid.`,
      );
  }
  if (problems.length > 0) throw new EntryValidationError(problems.join(" "));
  return choices;
}
