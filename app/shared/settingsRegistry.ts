/**
 * The settings registry: one descriptor for every setting the Settings page
 * shows, so the page and the Personal Assistant read and change the same
 * things through the same path ([Task-729](pa://task/729)).
 *
 * A descriptor names a dotted path into `AppSettings` (integration secrets and
 * OAuth connections name the patch field that writes them), the page section
 * it appears in, and how it may be touched:
 *
 * - `value`: read and written as is.
 * - `readonly`: deployment config or derived status; shown, never written.
 * - `secret`: write-only. Reads report only its `configuredBy` flag, and the
 *   value never reaches an agent.
 * - `oauth`: connected by a browser flow; may be disconnected (`clearWith`).
 *
 * Server coverage tests fail when `getSettings()` grows a leaf, or an
 * integration patch grows a field, that no descriptor covers. A page section
 * with no descriptors must say why in {@link SETTINGS_OUTSIDE_REGISTRY}.
 */
import { PI_COMPACTION_SUMMARY_TOKEN_CAP_LIMITS } from "./compactionWindow.ts";
import { MEMORY_LEARNING_MODES, MEMORY_SETTINGS_LIMITS } from "./memory.ts";
import {
  MAX_PEER_SPAWN_RUNTIMES,
  MAX_SESSION_PEER_PROMPT_MAX_HOPS,
  MAX_SESSION_PEER_PROMPT_REMINDER_LIMIT,
  MIN_SESSION_PEER_PROMPT_MAX_HOPS,
  MIN_SESSION_PEER_PROMPT_REMINDER_LIMIT,
} from "./peerRuntimes.ts";
import {
  BACKGROUND_WORK_SETTINGS_RANGES,
  MAX_WORKTREE_REMOTE_FETCH_MINUTES,
  NOTIFICATION_BACKGROUND_HOLD_MINUTES,
  SPEECH_TO_TEXT_LIMITS,
  SPEECH_CONVERSATION_LIMITS,
  type SettingsWrite,
} from "./protocol.ts";
import { SCHEDULE_SETTINGS_RANGES } from "./schedules.ts";
import { SESSION_HANDOFF_TOKEN_CAP_LIMITS } from "./sessionRuntime.ts";
import { THINKING_LEVELS } from "./thinkingLevels.ts";
import { USAGE_REFRESH_AFTER_RUN_LIMITS } from "./usage.ts";
import {
  KOKORO_ENGLISH_VOICES,
  SPEECH_SYNTHESIS_LIMITS,
} from "./speechSynthesis.ts";

/** Every Settings page section, in navigation order. Routes are `/settings/<id>`. */
export const SETTINGS_SECTION_IDS = [
  "appearance",
  "profile",
  "about",
  "models",
  "claude-sdk",
  "openai",
  "openai-compatible",
  "personal-assistant",
  "memory",
  "knowledge-base",
  "naming",
  "session-status",
  "refinement",
  "voice",
  "notifications",
  "worktrees",
  "skills",
  "agents",
  "peer-runtimes",
  "background-processes",
  "port-forwarding",
  "commit",
  "pull-request",
  "task-intake",
  "pdf-conversion",
  "schedules",
  "browserTools",
  "google",
  "slack",
  "jira",
  "confluence",
  "tempo",
  "github",
  "forgejo",
  "web-search",
  "context7",
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export type SettingValueSpec =
  | { kind: "boolean" }
  | { kind: "string"; multiline?: boolean }
  | { kind: "integer"; min: number; max: number }
  | { kind: "number"; min: number; max: number }
  | { kind: "enum"; values: readonly string[] }
  /** A structured value written whole; `shape` describes it for a writer. */
  | { kind: "json"; shape: string };

export type SettingAccess = "value" | "readonly" | "secret" | "oauth";

/**
 * Where a setting lives in gateway client mode (Task-1652, `docs/settings.md`
 * "Gateway client mode: shared settings"): `shared` is the gateway-held
 * profile every box of the user follows unless it overrides the path, `box`
 * is this machine only (paths, installed models, machine size, every derived
 * read-only value), and `secret` is a credential or a setting bound to one,
 * handled as before. Only `access: "value"` settings can be shared.
 */
export type SettingScope = "shared" | "box" | "secret";

/**
 * The classic GitHub token scopes Pandeck's GitHub features use, each with what
 * it is for (`docs/github.md`). One list for the setup tool, the token card and
 * the Settings page, so they never name different scopes.
 */
export const GITHUB_CLASSIC_PAT_SCOPES = [
  {
    scope: "repo",
    purpose:
      "repositories, issues, pull requests, code search and CI, private ones included; broad read and write access",
  },
  {
    scope: "workflow",
    purpose:
      "adding or updating .github/workflows files, as merging a pull request that changes them may need; not needed to read or re-run Actions",
  },
  {
    scope: "read:packages",
    purpose: "pulling private container images and packages from GitHub",
  },
  { scope: "notifications", purpose: "reading your GitHub notifications" },
] as const;

/**
 * GitHub's new classic token form with those scopes preselected. A classic
 * token belongs to whichever account is signed in to GitHub in the browser:
 * the form takes no account, and the URL carries no token or username.
 */
export const GITHUB_CLASSIC_PAT_URL = `https://github.com/settings/tokens/new?description=Pandeck&scopes=${encodeURIComponent(GITHUB_CLASSIC_PAT_SCOPES.map((s) => s.scope).join(","))}`;

export interface SettingDescriptor {
  path: string;
  section: SettingsSectionId;
  label: string;
  access: SettingAccess;
  scope: SettingScope;
  /**
   * What a write must look like (`value` and `secret` access). A `readonly`
   * setting a client echoes back declares the kind it reads as.
   */
  value?: SettingValueSpec;
  /** Writing `""` removes the field, e.g. an account pin back to automatic. */
  optional?: boolean;
  /** `secret`/`oauth`: the readable flag that says whether it is set. */
  configuredBy?: string;
  /** `secret`/`oauth`: the integration patch flag that clears it. */
  clearWith?: string;
  /** `oauth`: the server route that starts the browser flow. */
  connectPath?: string;
  /**
   * `secret`: where the user creates the credential. The card asking for it
   * shows this trusted link above its private field, whatever the agent wrote.
   */
  setupLink?: { url: string; label: string; hint: string };
  /** Refused by agent settings tools; the Settings UI may write it. Not a shell boundary. */
  uiOnly?: boolean;
  /** Units, or what an empty value means. */
  hint?: string;
}

/**
 * What a page section shows that the registry does not hold, and where it
 * lives instead. A section with no descriptors at all must appear here.
 */
export const SETTINGS_OUTSIDE_REGISTRY: Partial<
  Record<SettingsSectionId, string>
> = {
  about: "Build and server information; nothing to set.",
  "claude-sdk":
    "Claude accounts are credential profiles: list and manage them with accounts_read and accounts_update, sign them in with accounts_sign_in.",
  openai:
    "OpenAI accounts are credential profiles: list and manage them with accounts_read and accounts_update, sign them in with accounts_sign_in.",
  "openai-compatible":
    "OpenAI-compatible accounts are credential profiles, each with its own endpoint; the user sets and tests an endpoint on its account, never in settings.",
  memory:
    "Memory cards themselves are managed with the memory tools, not settings.",
  agents:
    "Agent definitions are a library, not settings: read them with session_spawn operation agents and the agent_* tools.",
  notifications:
    "Push subscriptions belong to each browser or app install, not the server.",
  "port-forwarding":
    "Forwards run in the macOS app on the user's machine, not the server.",
  "background-processes":
    "The list of running background work is live state, not settings.",
};

const BOOLEAN: SettingValueSpec = { kind: "boolean" };
const STRING: SettingValueSpec = { kind: "string" };
const TEXT: SettingValueSpec = { kind: "string", multiline: true };

function integer(min: number, max: number): SettingValueSpec {
  return { kind: "integer", min, max };
}

function oneOf(values: readonly string[]): SettingValueSpec {
  return { kind: "enum", values };
}

function setting(
  path: string,
  section: SettingsSectionId,
  label: string,
  value: SettingValueSpec,
  scope: SettingScope,
  extra: Pick<SettingDescriptor, "optional" | "hint" | "uiOnly"> = {},
): SettingDescriptor {
  return { path, section, label, access: "value", scope, value, ...extra };
}

function readonly(
  path: string,
  section: SettingsSectionId,
  label: string,
  hint?: string,
): SettingDescriptor {
  return {
    path,
    section,
    label,
    access: "readonly",
    scope: "box",
    ...(hint ? { hint } : {}),
  };
}

function secret(
  path: string,
  section: SettingsSectionId,
  label: string,
  configuredBy: string,
  clearWith: string,
  setupLink?: SettingDescriptor["setupLink"],
): SettingDescriptor {
  return {
    path,
    section,
    label,
    access: "secret",
    scope: "secret",
    value: STRING,
    configuredBy,
    clearWith,
    ...(setupLink ? { setupLink } : {}),
  };
}

function oauth(
  path: string,
  section: SettingsSectionId,
  label: string,
  configuredBy: string,
  clearWith: string,
  connectPath: string,
): SettingDescriptor {
  return {
    path,
    section,
    label,
    access: "oauth",
    scope: "secret",
    configuredBy,
    clearWith,
    connectPath,
  };
}

/** The four fields every configured model slot shares, all of one scope. */
function modelSlot(
  prefix: string,
  section: SettingsSectionId,
  what: string,
  scope: SettingScope,
): SettingDescriptor[] {
  return [
    setting(`${prefix}.provider`, section, `${what} provider`, STRING, scope),
    setting(`${prefix}.modelId`, section, `${what} model`, STRING, scope),
    setting(
      `${prefix}.thinkingLevel`,
      section,
      `${what} thinking level`,
      oneOf(THINKING_LEVELS),
      scope,
    ),
    setting(
      `${prefix}.credentialProfileId`,
      section,
      `${what} account`,
      STRING,
      scope,
      {
        optional: true,
        hint: "Credential profile id; empty means pick an account automatically.",
      },
    ),
  ];
}

const bg = BACKGROUND_WORK_SETTINGS_RANGES;
const mem = MEMORY_SETTINGS_LIMITS;
const stt = SPEECH_TO_TEXT_LIMITS;

export const SETTINGS_REGISTRY: readonly SettingDescriptor[] = [
  // General
  setting(
    "appearance.separatorBeforeFinalResponse",
    "appearance",
    "Rule before the final answer",
    BOOLEAN,
    "shared",
  ),
  setting(
    "appearance.separatorAtTurnEnd",
    "appearance",
    "Rule at the end of each turn",
    BOOLEAN,
    "shared",
  ),
  setting(
    "appearance.turnStatsRow",
    "appearance",
    "Token and cost row after each turn",
    BOOLEAN,
    "shared",
  ),
  setting(
    "appearance.turnStatsPerRequest",
    "appearance",
    "Per-request detail in the stats row",
    BOOLEAN,
    "shared",
  ),
  setting("profile.displayName", "profile", "Display name", STRING, "shared"),
  setting("profile.timeZone", "profile", "Time zone", STRING, "shared", {
    hint: "IANA zone such as Europe/Berlin; empty means the server's zone.",
  }),
  // The Settings page echoes this back in a profile patch, so it declares the
  // kind it reads as and a wrong-kind echo is refused.
  {
    path: "profile.effectiveTimeZone",
    section: "profile",
    label: "Time zone in effect",
    access: "readonly",
    scope: "box",
    value: STRING,
  },

  // Knowledge Base
  setting(
    "knowledgeBase.enabled",
    "knowledge-base",
    "Knowledge Base",
    BOOLEAN,
    "shared",
  ),
  setting("knowledgeBase.path", "knowledge-base", "Folder", STRING, "box", {
    hint: "Empty means <data folder>/knowledge; a relative path is under the data folder. Made a Git repository if it is not one; never pushed or pulled.",
  }),
  {
    path: "knowledgeBase.effectivePath",
    section: "knowledge-base",
    label: "Folder in effect",
    access: "readonly",
    scope: "box",
    value: STRING,
  },

  // Models & providers
  setting(
    "models.hidden",
    "models",
    "Models hidden from the picker",
    {
      kind: "json",
      shape: 'array of model keys ("provider:modelId")',
    },
    "shared",
  ),
  setting(
    "models.order",
    "models",
    "Model picker order",
    {
      kind: "json",
      shape: 'array of model keys ("provider:modelId"); unlisted models follow',
    },
    "shared",
  ),
  setting(
    "models.compactionWindows",
    "models",
    "Compaction window new sessions start with, per model",
    {
      kind: "json",
      shape:
        'object of model key ("provider:modelId") to tokens; an unlisted model uses the provider default',
    },
    "shared",
  ),
  setting(
    "models.compactionSummaryTokenCap",
    "models",
    "Compaction summary limit for pi sessions (tokens)",
    {
      kind: "integer",
      min: PI_COMPACTION_SUMMARY_TOKEN_CAP_LIMITS.min,
      max: PI_COMPACTION_SUMMARY_TOKEN_CAP_LIMITS.max,
    },
    "shared",
    {
      hint: "Most output tokens, reasoning included, one pi compaction summary may use. The summary aims for about a quarter of it. Live sessions use a change at their next compaction.",
    },
  ),
  setting(
    "accountRouting.fiveHourUsedThreshold",
    "models",
    "Automatic account 5-hour usage threshold",
    { kind: "number", min: 0, max: 100 },
    "shared",
    {
      hint: "Prefer accounts using less than this percentage of the 5-hour cap.",
    },
  ),
  setting(
    "accountRouting.weeklyUsedThreshold",
    "models",
    "Automatic account weekly usage threshold",
    { kind: "number", min: 0, max: 100 },
    "shared",
    {
      hint: "Prefer accounts using less than this percentage of the weekly cap.",
    },
  ),
  setting(
    "accountRouting.openAiResetAutoRedeemHours",
    "models",
    "Auto-redeem OpenAI reset credits (hours before expiry)",
    { kind: "number", min: 0, max: 168 },
    "shared",
    {
      hint: "An unspent reset credit is redeemed this many hours before it expires. 0 turns auto-redeem off.",
    },
  ),
  setting(
    "accountRouting.usageRefreshAfterRunMinutes",
    "models",
    "Refresh account usage after a run (minutes)",
    {
      kind: "integer",
      min: USAGE_REFRESH_AFTER_RUN_LIMITS.min,
      max: USAGE_REFRESH_AFTER_RUN_LIMITS.max,
    },
    "shared",
    {
      hint: "How long after a run finishes its account's usage is fetched again. Runs that end in the meantime share that one refresh.",
    },
  ),
  setting(
    "sessionSwitching.handoffTokenCap",
    "models",
    "Handoff size when a session changes harness",
    {
      kind: "integer",
      min: SESSION_HANDOFF_TOKEN_CAP_LIMITS.min,
      max: SESSION_HANDOFF_TOKEN_CAP_LIMITS.max,
    },
    "shared",
    {
      hint: "Most tokens of the earlier conversation the new model gets verbatim. Less when its context window is small.",
    },
  ),
  setting(
    "claudeSdk.enabled",
    "claude-sdk",
    "Claude SDK harness",
    BOOLEAN,
    "shared",
  ),
  setting(
    "claudeSdk.aliasVersions",
    "models",
    "Version each Claude alias runs",
    {
      kind: "json",
      shape:
        'object of alias ("opus") to one exact version of it ("claude-opus-5-5"); an unlisted alias runs its newest version',
    },
    "shared",
  ),

  // Assistant behavior
  setting(
    "permanentAssistant.name",
    "personal-assistant",
    "Assistant name",
    STRING,
    "shared",
  ),
  ...modelSlot(
    "permanentAssistant",
    "personal-assistant",
    "Assistant",
    "shared",
  ),
  setting(
    "permanentAssistant.workingDirectory",
    "personal-assistant",
    "Working directory",
    STRING,
    "box",
    {
      uiOnly: true,
      hint: "Empty uses the default directory. Agent settings tools refuse changes; use Settings.",
    },
  ),
  readonly(
    "permanentAssistant.defaultWorkingDirectory",
    "personal-assistant",
    "Default working directory",
  ),
  setting(
    "permanentAssistant.additionalInstructions",
    "personal-assistant",
    "Additional instructions",
    TEXT,
    "shared",
  ),
  setting(
    "memory.loadingEnabled",
    "memory",
    "Load memory into turns",
    BOOLEAN,
    "shared",
  ),
  setting(
    "memory.learningMode",
    "memory",
    "Learning mode",
    oneOf(MEMORY_LEARNING_MODES),
    "shared",
  ),
  setting(
    "memory.maintenanceEnabled",
    "memory",
    "Automatic maintenance",
    BOOLEAN,
    "shared",
  ),
  setting(
    "memory.maxCards",
    "memory",
    "Cards per turn",
    integer(mem.maxCards.min, mem.maxCards.max),
    "shared",
  ),
  setting(
    "memory.maxRenderedChars",
    "memory",
    "Characters per snapshot",
    integer(mem.maxRenderedChars.min, mem.maxRenderedChars.max),
    "shared",
  ),
  ...modelSlot("memory.processor", "memory", "Memory processor", "shared"),
  setting(
    "memory.maxCallsPerHour",
    "memory",
    "Processor calls per hour",
    integer(mem.maxCallsPerHour.min, mem.maxCallsPerHour.max),
    "shared",
  ),
  setting(
    "memory.maxCostPerDayUsd",
    "memory",
    "Processor cost per day",
    {
      kind: "number",
      min: mem.maxCostPerDayUsd.min,
      max: mem.maxCostPerDayUsd.max,
    },
    "shared",
    { hint: "US dollars." },
  ),
  setting(
    "sessionNaming.enabled",
    "naming",
    "Name new sessions",
    BOOLEAN,
    "shared",
  ),
  ...modelSlot("sessionNaming", "naming", "Session naming", "shared"),
  ...modelSlot("sessionStatus", "session-status", "Session status", "shared"),
  ...modelSlot("promptRefinement", "refinement", "Prompt refinement", "shared"),
  setting(
    "promptSuggestion.enabled",
    "refinement",
    "Suggest the next prompt",
    BOOLEAN,
    "shared",
  ),
  ...modelSlot("promptSuggestion", "refinement", "Prompt suggestion", "shared"),
  setting("speechToText.enabled", "voice", "Dictation", BOOLEAN, "shared"),
  setting("speechToText.modelId", "voice", "Recognition model", STRING, "box", {
    hint: "Installed model directory; empty means the first installed model.",
  }),
  setting(
    "speechToText.numThreads",
    "voice",
    "Recognizer threads",
    integer(stt.numThreads.min, stt.numThreads.max),
    "box",
  ),
  setting(
    "speechToText.idleShutdownSeconds",
    "voice",
    "Unload after idle",
    integer(stt.idleShutdownSeconds.min, stt.idleShutdownSeconds.max),
    "box",
    { hint: "Seconds; 0 keeps the recognizer loaded." },
  ),
  setting(
    "speechToText.maxUtteranceSeconds",
    "voice",
    "Longest utterance",
    integer(stt.maxUtteranceSeconds.min, stt.maxUtteranceSeconds.max),
    "shared",
    { hint: "Seconds." },
  ),
  setting(
    "speechToText.vocabulary",
    "voice",
    "Vocabulary corrections",
    {
      kind: "json",
      shape: `array of { from, to } replacements, at most ${stt.vocabularyEntries}`,
    },
    "shared",
  ),

  setting(
    "speechConversation.enabled",
    "voice",
    "Voice conversation",
    BOOLEAN,
    "shared",
  ),
  setting(
    "speechConversation.modelId",
    "voice",
    "Streaming recognition model",
    STRING,
    "box",
  ),
  setting(
    "speechConversation.numThreads",
    "voice",
    "Streaming recognizer threads",
    integer(
      SPEECH_CONVERSATION_LIMITS.numThreads.min,
      SPEECH_CONVERSATION_LIMITS.numThreads.max,
    ),
    "box",
  ),
  setting(
    "speechConversation.idleShutdownSeconds",
    "voice",
    "Unload streaming recognizer after idle",
    integer(
      SPEECH_CONVERSATION_LIMITS.idleShutdownSeconds.min,
      SPEECH_CONVERSATION_LIMITS.idleShutdownSeconds.max,
    ),
    "box",
  ),
  setting(
    "speechConversation.endpointSilenceSeconds",
    "voice",
    "Conversation trailing silence",
    { kind: "number", ...SPEECH_CONVERSATION_LIMITS.endpointSilenceSeconds },
    "shared",
    { hint: "Seconds of silence before sending a spoken turn." },
  ),

  setting(
    "speechSynthesis.enabled",
    "voice",
    "Spoken replies",
    BOOLEAN,
    "shared",
  ),
  setting(
    "speechSynthesis.voice",
    "voice",
    "Kokoro voice",
    oneOf(KOKORO_ENGLISH_VOICES.map((voice) => voice.name)),
    "shared",
  ),
  setting(
    "speechSynthesis.speed",
    "voice",
    "Speaking speed",
    {
      kind: "number",
      ...SPEECH_SYNTHESIS_LIMITS.speed,
    },
    "shared",
  ),
  setting(
    "speechSynthesis.numThreads",
    "voice",
    "Synthesis threads",
    integer(
      SPEECH_SYNTHESIS_LIMITS.numThreads.min,
      SPEECH_SYNTHESIS_LIMITS.numThreads.max,
    ),
    "box",
  ),
  setting(
    "speechSynthesis.idleShutdownSeconds",
    "voice",
    "Unload voice model after idle",
    integer(
      SPEECH_SYNTHESIS_LIMITS.idleShutdownSeconds.min,
      SPEECH_SYNTHESIS_LIMITS.idleShutdownSeconds.max,
    ),
    "box",
    { hint: "Seconds; 0 keeps Kokoro loaded." },
  ),
  setting(
    "notificationBackgroundHoldMinutes",
    "notifications",
    "Hold finished-turn alerts for background work",
    integer(
      NOTIFICATION_BACKGROUND_HOLD_MINUTES.min,
      NOTIFICATION_BACKGROUND_HOLD_MINUTES.max,
    ),
    "shared",
    {
      hint: "Minutes. A turn alert waits this long for awaited background work before going out as still waiting.",
    },
  ),

  // Developer workflow
  setting("worktrees.root", "worktrees", "Worktree folder", STRING, "box"),
  setting("projectsRoot", "worktrees", "Projects folder", STRING, "box", {
    hint: "New projects are cloned to <projects folder>/<project id>.",
  }),
  ...modelSlot(
    "worktrees.namingAgent",
    "worktrees",
    "Worktree naming",
    "shared",
  ),
  ...modelSlot("worktrees.mergeAgent", "worktrees", "Merge agent", "shared"),
  setting(
    "worktrees.defaultMergeStrategy",
    "worktrees",
    "Default merge strategy",
    oneOf(["squash", "merge", "rebase"]),
    "shared",
  ),
  setting(
    "worktrees.remoteFetchMinutes",
    "worktrees",
    "Remote fetch interval",
    integer(0, MAX_WORKTREE_REMOTE_FETCH_MINUTES),
    "shared",
    { hint: "Minutes; 0 turns automatic fetching off." },
  ),
  setting(
    "skills",
    "skills",
    "Skills turned on",
    {
      kind: "json",
      shape:
        'map of skill name to "on" or "off"; a name with no entry is off. Written whole.',
    },
    "box",
  ),
  setting(
    "peerSpawnRuntimes",
    "peer-runtimes",
    "Approved peer runtimes",
    {
      kind: "json",
      shape: `array of at most ${MAX_PEER_SPAWN_RUNTIMES} { id, name?, relativeCost, description?, credentialProfileId?, provider, modelId, thinkingLevel, enabled }. Missing or empty credentialProfileId means Automatic; explicit pins never fall back. Written whole.`,
    },
    "shared",
  ),
  setting(
    "sessionPeerPromptMaxHops",
    "peer-runtimes",
    "Agent-to-agent prompt chain limit",
    integer(MIN_SESSION_PEER_PROMPT_MAX_HOPS, MAX_SESSION_PEER_PROMPT_MAX_HOPS),
    "shared",
  ),
  setting(
    "sessionPeerPromptReminderLimit",
    "peer-runtimes",
    "Reminders per unanswered peer request",
    integer(
      MIN_SESSION_PEER_PROMPT_REMINDER_LIMIT,
      MAX_SESSION_PEER_PROMPT_REMINDER_LIMIT,
    ),
    "shared",
  ),
  setting(
    "backgroundWork.enabled",
    "background-processes",
    "Background work",
    BOOLEAN,
    "shared",
  ),
  setting(
    "backgroundWork.ownerSessionCap",
    "background-processes",
    "Sessions that may own background work",
    integer(bg.ownerSessionCap.min, bg.ownerSessionCap.max),
    "box",
  ),
  setting(
    "backgroundWork.taskLifetimeMinutes",
    "background-processes",
    "Background task lifetime",
    integer(bg.taskLifetimeMinutes.min, bg.taskLifetimeMinutes.max),
    "shared",
    { hint: "Minutes." },
  ),
  setting(
    "backgroundWork.claudeEmptyHostGraceSeconds",
    "background-processes",
    "Idle Claude host grace",
    integer(
      bg.claudeEmptyHostGraceSeconds.min,
      bg.claudeEmptyHostGraceSeconds.max,
    ),
    "box",
    { hint: "Seconds." },
  ),
  ...modelSlot("commitAgent", "commit", "Commit agent", "shared"),
  ...modelSlot("prAgent", "pull-request", "Pull request agent", "shared"),
  // Start review's saved defaults: the user's standing approval to start a
  // review session on their behalf, so agent settings tools may not widen it
  // (`uiOnly`), and a box's own (a gateway may not grant it either).
  setting(
    "pullRequestReview.defaultsSaved",
    "pull-request",
    "Start review runs without the draft",
    BOOLEAN,
    "box",
    { uiOnly: true },
  ),
  setting(
    "pullRequestReview.provider",
    "pull-request",
    "Review session provider",
    STRING,
    "box",
    { uiOnly: true },
  ),
  setting(
    "pullRequestReview.modelId",
    "pull-request",
    "Review session model",
    STRING,
    "box",
    { uiOnly: true },
  ),
  setting(
    "pullRequestReview.thinkingLevel",
    "pull-request",
    "Review session effort",
    oneOf(THINKING_LEVELS),
    "box",
    { uiOnly: true },
  ),
  setting(
    "pullRequestReview.credentialProfileId",
    "pull-request",
    "Review session account",
    STRING,
    "box",
    {
      uiOnly: true,
      optional: true,
      hint: "Credential profile id; empty means pick an account automatically.",
    },
  ),
  setting(
    "pullRequestReview.agentType",
    "pull-request",
    "Review session persona",
    oneOf(["developer", "workshop"]),
    "box",
    { uiOnly: true },
  ),
  setting(
    "pullRequestReview.agent",
    "pull-request",
    "Review agent definition",
    STRING,
    "box",
    { uiOnly: true, hint: "Agent definition name; empty for a plain session." },
  ),
  setting(
    "pullRequestReview.promptTemplate",
    "pull-request",
    "Review prompt template",
    TEXT,
    "box",
    {
      uiOnly: true,
      hint: "Placeholders: {number} {title} {repository} {base} {head} {url}. Empty uses the built-in prompt.",
    },
  ),

  // Tasks & automation
  ...modelSlot("taskIntakeAgent", "task-intake", "Task intake", "shared"),
  setting(
    "taskIntakeAgent.projectId",
    "task-intake",
    "Default project",
    STRING,
    "box",
    { hint: "Project id; empty means no default." },
  ),
  setting(
    "taskIntakeAgent.additionalInstructions",
    "task-intake",
    "Additional instructions",
    TEXT,
    "shared",
  ),
  setting(
    "pdfConversion.fallbackEnabled",
    "pdf-conversion",
    "Model fallback for hard PDFs",
    BOOLEAN,
    "shared",
  ),
  ...modelSlot("pdfConversion", "pdf-conversion", "PDF fallback", "shared"),
  setting(
    "pdfConversion.timeoutMs",
    "pdf-conversion",
    "Fallback timeout",
    integer(30_000, 600_000),
    "shared",
    { hint: "Milliseconds." },
  ),
  setting(
    "schedules.graceWindowMinutes",
    "schedules",
    "Grace window",
    integer(
      SCHEDULE_SETTINGS_RANGES.graceWindowMinutes.min,
      SCHEDULE_SETTINGS_RANGES.graceWindowMinutes.max,
    ),
    "shared",
    {
      hint: "Minutes. An occurrence found late after server downtime is still sent if it is no older than this; otherwise it is missed.",
    },
  ),
  setting(
    "schedules.cardlessLimit",
    "schedules",
    "Cardless Schedules per session",
    integer(
      SCHEDULE_SETTINGS_RANGES.cardlessLimit.min,
      SCHEDULE_SETTINGS_RANGES.cardlessLimit.max,
    ),
    "shared",
    {
      hint: "How many Schedules a session may control that it created without a card. Disabled ones count.",
    },
  ),
  setting(
    "schedules.paused",
    "schedules",
    "Pause all Schedules",
    BOOLEAN,
    "box",
    {
      hint: "Nothing new is sent while paused; due times pass as missed and do not catch up on resume. An occurrence already owed stays owed.",
    },
  ),

  // Integrations
  setting(
    "browserTools.headed",
    "browserTools",
    "Visible browser",
    BOOLEAN,
    "box",
  ),
  setting(
    "browserTools.rawMcpEnabled",
    "browserTools",
    "Raw Playwright MCP tool",
    BOOLEAN,
    "shared",
  ),
  setting("google.enabled", "google", "Google Workspace", BOOLEAN, "shared"),
  oauth(
    "google.connection",
    "google",
    "Google account connection",
    "google.refreshTokenConfigured",
    "clearTokens",
    "/api/google/oauth/start",
  ),
  readonly("google.redirectUri", "google", "OAuth redirect URI"),
  readonly("google.accountEmail", "google", "Connected account"),
  readonly("google.scopes", "google", "Requested scopes"),
  readonly(
    "google.oauthClientConfigured",
    "google",
    "OAuth client configured",
    "Set in the deployment environment.",
  ),
  readonly(
    "google.gmailArchiveAuthorized",
    "google",
    "Gmail archiving authorized",
  ),
  readonly(
    "google.driveUploadAuthorized",
    "google",
    "Drive uploads authorized",
  ),
  readonly(
    "google.credentialStore",
    "google",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("slack.enabled", "slack", "Slack", BOOLEAN, "shared"),
  secret(
    "slack.userToken",
    "slack",
    "User token",
    "slack.userTokenConfigured",
    "clearUserToken",
  ),
  secret(
    "slack.botToken",
    "slack",
    "Bot token",
    "slack.botTokenConfigured",
    "clearBotToken",
  ),
  oauth(
    "slack.connection",
    "slack",
    "Slack workspace connection",
    "slack.connected",
    "disconnect",
    "/api/slack/oauth/start",
  ),
  readonly(
    "slack.oauthClientConfigured",
    "slack",
    "OAuth client configured",
    "Set in the deployment environment.",
  ),
  readonly(
    "slack.credentialStore",
    "slack",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  readonly(
    "slack.socketMode",
    "slack",
    "Socket Mode",
    "Set in the deployment environment; off in client mode.",
  ),
  setting("jira.enabled", "jira", "Jira", BOOLEAN, "shared"),
  setting("jira.atlassianEmail", "jira", "Atlassian email", STRING, "secret"),
  secret(
    "jira.atlassianToken",
    "jira",
    "Atlassian API token",
    "jira.atlassianTokenConfigured",
    "clearAtlassianToken",
    {
      url: "https://id.atlassian.com/manage-profile/security/api-tokens",
      label: "Create an Atlassian API token",
      hint: "Sign in with the Atlassian account you use for Jira, create a token, then paste it below.",
    },
  ),
  readonly(
    "jira.jiraHost",
    "jira",
    "Atlassian site",
    "Set in the deployment config.",
  ),
  readonly(
    "jira.credentialStore",
    "jira",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("confluence.enabled", "confluence", "Confluence", BOOLEAN, "shared"),
  readonly(
    "confluence.confluenceHost",
    "confluence",
    "Confluence site",
    "Set in the deployment config.",
  ),
  readonly(
    "confluence.credentialsAvailable",
    "confluence",
    "Atlassian credentials available",
    "Confluence signs in with the Jira credentials.",
  ),
  readonly(
    "confluence.credentialStore",
    "confluence",
    "Credential store",
    "The credential gateway in client mode; absent otherwise.",
  ),
  setting("tempo.enabled", "tempo", "Tempo", BOOLEAN, "shared"),
  setting("tempo.apiBaseUrl", "tempo", "Tempo API base URL", STRING, "secret", {
    hint: "Moving to another host disconnects Tempo.",
  }),
  oauth(
    "tempo.connection",
    "tempo",
    "Tempo connection",
    "tempo.refreshTokenConfigured",
    "clearTokens",
    "/api/tempo/oauth/start",
  ),
  readonly("tempo.redirectUri", "tempo", "OAuth redirect URI"),
  readonly(
    "tempo.oauthClientConfigured",
    "tempo",
    "OAuth client configured",
    "Set in the deployment environment.",
  ),
  readonly("tempo.authorAccountId", "tempo", "Worklog author account"),
  readonly(
    "tempo.credentialStore",
    "tempo",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("github.enabled", "github", "GitHub", BOOLEAN, "shared"),
  secret(
    "github.token",
    "github",
    "Personal access token",
    "github.tokenConfigured",
    "clearToken",
    {
      url: GITHUB_CLASSIC_PAT_URL,
      label: "Create a GitHub classic token",
      hint: "GitHub opens with the access Pandeck uses already checked. Make sure it shows the account you mean, set an expiration, then paste the new token below.",
    },
  ),
  setting("github.defaultOwner", "github", "Default owner", STRING, "shared"),
  setting(
    "github.packageProxyEnabled",
    "github",
    "Package proxy for agent builds",
    BOOLEAN,
    "shared",
  ),
  readonly(
    "github.gatewayCoverage",
    "github",
    "Repositories through the credential gateway",
    "Client mode: the gateway's GitHub sign-in serves these repositories.",
  ),
  readonly(
    "github.credentialStore",
    "github",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("forgejo.enabled", "forgejo", "Forgejo", BOOLEAN, "shared"),
  setting("forgejo.baseUrl", "forgejo", "Instance URL", STRING, "secret", {
    hint: "Moving to another host clears the saved token.",
  }),
  readonly(
    "forgejo.baseUrlFrom",
    "forgejo",
    "Base URL source",
    "This server's setting, or the credential gateway's Forgejo instance in client mode.",
  ),
  secret(
    "forgejo.token",
    "forgejo",
    "Access token",
    "forgejo.tokenConfigured",
    "clearToken",
  ),
  setting("forgejo.defaultOwner", "forgejo", "Default owner", STRING, "shared"),
  readonly(
    "forgejo.credentialStore",
    "forgejo",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("brave.enabled", "web-search", "Web search", BOOLEAN, "shared"),
  secret(
    "brave.apiKey",
    "web-search",
    "Brave API key",
    "brave.apiKeyConfigured",
    "clearApiKey",
    {
      url: "https://brave.com/search/api/",
      label: "Get a Brave Search API key",
      hint: "Sign up for the Brave Search API, create a key in its dashboard, then paste it below.",
    },
  ),
  readonly(
    "brave.credentialStore",
    "web-search",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
  setting("context7.enabled", "context7", "Context7", BOOLEAN, "shared"),
  secret(
    "context7.apiKey",
    "context7",
    "Context7 API key",
    "context7.apiKeyConfigured",
    "clearApiKey",
  ),
  readonly(
    "context7.credentialStore",
    "context7",
    "Credential store",
    "This server, or the credential gateway in client mode.",
  ),
];

const BY_PATH = new Map(SETTINGS_REGISTRY.map((d) => [d.path, d]));

/**
 * The sections integrations own. Each is written through its own patch shape
 * and save flow (`update<Integration>Settings`), never as an app section.
 */
export const INTEGRATION_SETTINGS_SECTIONS: readonly string[] = [
  "jira",
  "confluence",
  "tempo",
  "google",
  "slack",
  "brave",
  "context7",
  "github",
  "forgejo",
];

/**
 * Add a write of `value` at an app-settings `path` to `patch`. App sections
 * are replaced whole when saved, so a leaf write carries the rest of its
 * section from `current` (or from what `patch` already holds for it). An
 * optional field written as `""` is removed. Shared by the server's agent
 * write path and the Settings page.
 */
export function writeAppSettingAt(
  patch: Record<string, unknown>,
  current: object,
  path: string,
  value: unknown,
): void {
  const [section = "", ...rest] = path.split(".");
  if (rest.length === 0) {
    patch[section] = value;
    return;
  }
  const sectionValue = (patch[section] ??= structuredClone(
    (current as Record<string, unknown>)[section] ?? {},
  )) as Record<string, unknown>;
  let node = sectionValue;
  for (const key of rest.slice(0, -1)) {
    const next = node[key];
    node = (
      next && typeof next === "object" ? next : (node[key] = {})
    ) as Record<string, unknown>;
  }
  const leaf = rest[rest.length - 1]!;
  if (settingDescriptor(path)?.optional && value === "") delete node[leaf];
  else node[leaf] = value;
}

/**
 * The map-valued settings a {@link SettingsWrite} may address one entry of
 * ([Task-1657](pa://task/1657), [Task-1661](pa://task/1661)): two windows
 * editing different models' compaction windows, or turning different skills
 * on or off, each change only their own entry.
 */
export const SETTING_MAP_PATHS: readonly string[] = [
  "models.compactionWindows",
  "claudeSdk.aliasVersions",
  "skills",
];

/**
 * The list settings whose rows carry a stable `id`, which a
 * {@link SettingsWrite} may address one row of by that id
 * ([Task-1661](pa://task/1661) D1): the approved peer runtimes.
 */
export const SETTING_ROW_PATHS: readonly string[] = ["peerSpawnRuntimes"];

/**
 * Add one {@link SettingsWrite} to `patch`, as {@link writeAppSettingAt} does
 * for a plain write. An entry or row write starts from the value `patch`
 * already holds (an earlier write of the same save touched its section) or
 * else `current`'s. On a map it sets its `key` in place (a new key goes last),
 * or removes it for `null`. On a row list `key` is a row's `id`: see
 * {@link rowsAfterWrite}. The server builds saves and the Settings page its
 * optimistic copy with this one function, so both agree. Throws for an entry
 * write on any other path, and for a row value the row form does not allow.
 */
export function applySettingsWrite(
  patch: Record<string, unknown>,
  current: object,
  write: SettingsWrite,
): void {
  if (!("key" in write)) {
    writeAppSettingAt(patch, current, write.path, write.value);
    return;
  }
  const { path, key, value } = write;
  const isRows = SETTING_ROW_PATHS.includes(path);
  if (!isRows && !SETTING_MAP_PATHS.includes(path))
    throw new Error(`${path} has no entries to write one of.`);
  const section = path.split(".")[0] ?? "";
  const held = valueAtPath(
    Object.prototype.hasOwnProperty.call(patch, section) ? patch : current,
    path,
  );
  if (isRows) {
    const reason = settingRowWriteError(key, value);
    if (reason) throw new Error(`${path} row ${key} ${reason}`);
    writeAppSettingAt(
      patch,
      current,
      path,
      rowsAfterWrite(Array.isArray(held) ? held : [], key, value),
    );
    return;
  }
  const before = Object.entries(
    held && typeof held === "object" && !Array.isArray(held) ? held : {},
  );
  const entries = before
    .filter(([name]) => name !== key || value !== null)
    .map(([name, old]): [string, unknown] => [
      name,
      name === key ? value : old,
    ]);
  if (value !== null && !before.some(([name]) => name === key))
    entries.push([key, value]);
  // Built from entries, never by assignment: a key such as `__proto__`
  // stays an own entry for validation to refuse.
  writeAppSettingAt(patch, current, path, Object.fromEntries(entries));
}

/**
 * Why `value` cannot be a row write for the row with id `key`, or null. A row
 * value is `null` (remove), a complete row whose `id` is `key` (upsert), or
 * fields without an `id` (update). Shared by the socket validator, so a bad
 * row write is refused before anything is queued.
 */
export function settingRowWriteError(
  key: string,
  value: unknown,
): string | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value))
    return "must be null or an object";
  if (Object.prototype.hasOwnProperty.call(value, "id")) {
    if ((value as { id: unknown }).id !== key) return "id must equal its key";
  }
  return null;
}

/**
 * A row list after one row write by id ([Task-1661](pa://task/1661) D1), as a
 * new array in the same order; `rows` is never changed. `null` removes the
 * row with id `key`. A complete row (`value.id === key`) replaces it in place
 * or, with no such row, goes last. Fields without an `id` are merged over that
 * row, and with no such row nothing changes, so an edit from a stale window
 * never brings back a row removed elsewhere.
 */
function rowsAfterWrite(
  rows: readonly unknown[],
  key: string,
  value: unknown,
): unknown[] {
  const isKey = (row: unknown) =>
    !!row && typeof row === "object" && (row as { id?: unknown }).id === key;
  if (value === null) return rows.filter((row) => !isKey(row));
  const complete = Object.prototype.hasOwnProperty.call(value, "id");
  const out = rows.map((row) =>
    !isKey(row)
      ? row
      : complete
        ? value
        : // Spread, never assignment: a field named `__proto__` stays an
          // own field, which the normalizer ignores.
          { ...(row as object), ...(value as object) },
  );
  if (complete && !rows.some(isKey)) out.push(value);
  return out;
}

/** The value at a dotted settings path, or undefined where the path ends. */
export function valueAtPath(root: unknown, path: string): unknown {
  let node = root;
  for (const key of path.split(".")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

export function settingDescriptor(path: string): SettingDescriptor | undefined {
  return BY_PATH.get(path);
}

const MODEL_SLOT_LEAVES = [
  "provider",
  "modelId",
  "thinkingLevel",
  "credentialProfileId",
] as const;

/** The model picker's list (Task-1652 PR3): hidden models and their order. */
const MODEL_LIST_UNIT = ["models.hidden", "models.order"] as const;

/**
 * The paths a per-box override of `path` covers (Task-1652): a model slot's
 * four leaves together, so a box never mixes its provider with the
 * gateway's model; `models.hidden` with `models.order`, the one model list;
 * any other path alone. Setting or clearing an override covers the whole
 * unit, and a save routes a unit with any overridden leaf to the box.
 */
export function settingOverrideUnit(path: string): string[] {
  if ((MODEL_LIST_UNIT as readonly string[]).includes(path))
    return [...MODEL_LIST_UNIT];
  const dot = path.lastIndexOf(".");
  const leaf = path.slice(dot + 1);
  if (dot < 0 || !(MODEL_SLOT_LEAVES as readonly string[]).includes(leaf))
    return [path];
  const slot = path.slice(0, dot);
  const scope = settingDescriptor(path)?.scope;
  const leaves = MODEL_SLOT_LEAVES.map((name) => `${slot}.${name}`);
  return leaves.every(
    (leafPath) => settingDescriptor(leafPath)?.scope === scope,
  )
    ? leaves
    : [path];
}

/** A numeric setting's bounds. Asking for any other setting is a coding error. */
export function settingBounds(path: string): { min: number; max: number } {
  const spec = settingDescriptor(path)?.value;
  if (spec?.kind !== "integer" && spec?.kind !== "number")
    throw new Error(`${path} is not a numeric setting`);
  return { min: spec.min, max: spec.max };
}

/**
 * Why `value` cannot be written to `descriptor`, or null when it can. Only the
 * kind and bounds are checked here; a `json` value is checked by the server's
 * settings validation, which knows each structure.
 */
export function settingValueError(
  descriptor: SettingDescriptor,
  value: unknown,
): string | null {
  const spec = descriptor.value;
  if (!spec) return `${descriptor.path} cannot be written`;
  switch (spec.kind) {
    case "boolean":
      return typeof value === "boolean" ? null : "must be true or false";
    case "string":
      return typeof value === "string" ? null : "must be a string";
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value))
        return "must be a number";
      if (spec.kind === "integer" && !Number.isInteger(value))
        return "must be a whole number";
      if (value < spec.min || value > spec.max)
        return `must be between ${spec.min} and ${spec.max}`;
      return null;
    }
    case "enum":
      return typeof value === "string" && spec.values.includes(value)
        ? null
        : `must be one of ${spec.values.join(", ")}`;
    case "json":
      return value === undefined || value === null
        ? `must be ${spec.shape}`
        : null;
  }
}
