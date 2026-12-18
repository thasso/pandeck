import type {
  AppSettings,
  BraveSettingsPatch,
  ConfluenceSettingsPatch,
  Context7SettingsPatch,
  ForgejoSettingsPatch,
  GithubSettingsPatch,
  GoogleSettingsPatch,
  JiraSettingsPatch,
  SettingsWrite,
  SlackSettingsPatch,
  TempoSettingsPatch,
} from "@assistant/shared";
import {
  applySettingsWrite,
  settingDescriptor,
  settingValueError,
  type SettingsSectionId,
} from "@assistant/shared/settingsRegistry";
import { testBraveSettings, updateBraveSettings } from "./braveSettings.ts";
import {
  testConfluenceSettings,
  updateConfluenceSettings,
} from "./confluenceSettings.ts";
import {
  testContext7Settings,
  updateContext7Settings,
} from "./context7Settings.ts";
import { errorText } from "./errors.ts";
import { settingsResolutionActive } from "./gatewaySettingsResolution.ts";
import { announceActive, saveActive } from "./gatewaySettingsSync.ts";
import { redactSecretsWith, storedSecretForms } from "./secretRedaction.ts";
import {
  testForgejoSettings,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { testGithubSettings, updateGithubSettings } from "./githubSettings.ts";
import { testGoogleSettings, updateGoogleSettings } from "./googleSettings.ts";
import { notifyIntegrationToolsChanged } from "./integrationToolChanges.ts";
import { onboardingState } from "./onboarding.ts";
import { testJiraSettings, updateJiraSettings } from "./jiraSettings.ts";
import {
  getAppSections,
  getSettings,
  updateSettings,
  type AppSections,
} from "./settings.ts";
import { testSlackSettings, updateSlackSettings } from "./slackSettings.ts";
import { testTempoSettings, updateTempoSettings } from "./tempoSettings.ts";
import { appSettingsPatchError } from "./validateClientMessage.ts";

/**
 * The one write path for settings ([Task-729](pa://task/729)). The Settings
 * page's socket messages and the Personal Assistant's tools both land here, so
 * a write made either way runs the same side effects and reaches every open
 * client. `@assistant/shared/settingsRegistry` describes what may be written.
 */

/** Integration sections with private storage and their own write-only patch shape. */
interface IntegrationPatches {
  jira: JiraSettingsPatch;
  confluence: ConfluenceSettingsPatch;
  tempo: TempoSettingsPatch;
  google: GoogleSettingsPatch;
  slack: SlackSettingsPatch;
  brave: BraveSettingsPatch;
  context7: Context7SettingsPatch;
  github: GithubSettingsPatch;
  forgejo: ForgejoSettingsPatch;
}
type IntegrationKey = keyof IntegrationPatches;

/** Every `AppSettings` section; integration sections take their patch shape. */
export type SettingsPatch = {
  [K in keyof AppSettings]?: K extends IntegrationKey
    ? IntegrationPatches[K]
    : AppSettings[K];
};

/** Each writer is awaited before the next section is written. */
const INTEGRATION_WRITERS: {
  [K in IntegrationKey]: (patch: IntegrationPatches[K]) => unknown;
} = {
  jira: updateJiraSettings,
  confluence: updateConfluenceSettings,
  tempo: updateTempoSettings,
  google: updateGoogleSettings,
  slack: updateSlackSettings,
  brave: updateBraveSettings,
  context7: updateContext7Settings,
  github: updateGithubSettings,
  forgejo: updateForgejoSettings,
};

/**
 * Every field of every integration patch. Listing them here makes a new patch
 * field a type error until it is added, and the registry coverage test then
 * requires a descriptor for it.
 */
export const INTEGRATION_PATCH_FIELDS: {
  [K in IntegrationKey]: Record<keyof Required<IntegrationPatches[K]>, true>;
} = {
  jira: {
    enabled: true,
    atlassianEmail: true,
    atlassianToken: true,
    clearAtlassianToken: true,
  },
  confluence: { enabled: true },
  tempo: { enabled: true, apiBaseUrl: true, clearTokens: true },
  google: { enabled: true, clearTokens: true },
  slack: {
    enabled: true,
    disconnect: true,
    userToken: true,
    botToken: true,
    clearUserToken: true,
    clearBotToken: true,
  },
  brave: { enabled: true, apiKey: true, clearApiKey: true },
  context7: { enabled: true, apiKey: true, clearApiKey: true },
  github: {
    enabled: true,
    token: true,
    clearToken: true,
    defaultOwner: true,
    packageProxyEnabled: true,
  },
  forgejo: {
    enabled: true,
    baseUrl: true,
    token: true,
    clearToken: true,
    defaultOwner: true,
  },
};

function isIntegrationKey(key: string): key is IntegrationKey {
  return Object.hasOwn(INTEGRATION_WRITERS, key);
}

export interface SettingsChange {
  /** The sections that were written. */
  sections: (keyof AppSettings)[];
}

type SettingsChangeListener = (change: SettingsChange) => void;
const listeners = new Set<SettingsChangeListener>();

/** Hear about every settings write; the hub pushes fresh settings to each client. */
export function onSettingsChanged(
  listener: SettingsChangeListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The profile fields whose change starts the Personal Assistant afresh. */
const ASSISTANT_PROFILE_FIELDS = [
  "name",
  "provider",
  "modelId",
  "thinkingLevel",
  "additionalInstructions",
  "workingDirectory",
] as const;

/**
 * Whether a profile change starts the Personal Assistant afresh: any change to
 * {@link ASSISTANT_PROFILE_FIELDS}, except a rename during first-run guided
 * setup, which asks for the name first and must not wipe its own live
 * conversation (`docs/onboarding.md`).
 */
export function assistantChangeRotates(
  before: AppSettings["permanentAssistant"],
  after: AppSettings["permanentAssistant"],
): boolean {
  const changed = ASSISTANT_PROFILE_FIELDS.filter(
    (field) => before[field] !== after[field],
  );
  if (changed.length === 0) return false;
  return !(
    onboardingState() === "setup" && changed.every((field) => field === "name")
  );
}

/**
 * Persist `patch`, run what each written section needs, then tell every
 * listener. Sections written before a failing write still run their effects
 * and are announced, so clients never show stale values; the write's own error
 * is what then throws. When every write lands but an effect fails, the throw
 * says the settings were saved and names what failed.
 *
 * In gateway client mode with resolution active, each changed leaf goes where
 * its value comes from: a shared leaf to the gateway or this box's existing
 * override, a box leaf to `app.json` (`gatewaySettingsSync.ts`). Otherwise
 * this is the local save, persisting app sections before its first `await`.
 */
export function saveSettings(patch: SettingsPatch): Promise<AppSettings> {
  // A queued save runs later than its patch was built. Path-addressed writes
  // are applied again to the settings as they are then, so the rest of a
  // section copied at build time never reverts a save queued ahead (F005),
  // with the same options, so a Settings UI write keeps its authority, and
  // an entry write its key (Task-1657). Only app sections are copied, so no
  // integration file is read for it.
  const intent = PATH_WRITES.get(patch);
  return saveEvaluated(
    intent
      ? () =>
          settingsPatchForWrites(
            intent.writes,
            getAppSections(),
            intent.options,
          )
      : () => patch,
  );
}

/** What a {@link saveSettingsUpdate} updater writes, and what the save answers. */
export interface SettingsUpdateResult<T> {
  writes: readonly SettingsWrite[];
  result: T;
}

/**
 * Save what `update` decides from the app sections as they are when the save
 * runs ([Task-1656](pa://task/1656)): in gateway client mode inside the
 * settings queue, when this save's turn comes, so a change another box made
 * while it waited is what it decides against; otherwise synchronously in this
 * call. `update` runs exactly once and its writes land through
 * {@link saveSettings}'s routing, applied to that same `current`. No writes:
 * nothing is saved or announced. A throw from `update`, or a write
 * {@link settingsPatchForWrites} refuses, rejects with nothing written.
 * Resolves with `update`'s `result` once saved and announced.
 */
export async function saveSettingsUpdate<T>(
  update: (current: AppSections) => SettingsUpdateResult<T>,
): Promise<T> {
  let result!: T;
  await saveEvaluated(() => {
    const current = getAppSections();
    const outcome = update(current);
    result = outcome.result;
    return outcome.writes.length > 0
      ? settingsPatchForWrites(outcome.writes, current)
      : undefined;
  });
  return result;
}

/**
 * The one save of {@link saveSettings} and {@link saveSettingsUpdate}:
 * `evaluate` answers the patch, or `undefined` for nothing to save, and runs
 * exactly once, where the save decides (a local save at the call, before its
 * first `await`; a queued save when its task starts). Its throw rejects.
 */
function saveEvaluated(evaluate: () => SettingsPatch): Promise<AppSettings>;
function saveEvaluated(
  evaluate: () => SettingsPatch | undefined,
): Promise<AppSettings | undefined>;
function saveEvaluated(
  evaluate: () => SettingsPatch | undefined,
): Promise<AppSettings | undefined> {
  const local = (): Promise<AppSettings | undefined> => {
    const patch = evaluate();
    return patch ? saveSettingsLocally(patch) : Promise.resolve(undefined);
  };
  if (!settingsResolutionActive()) {
    try {
      return local();
    } catch (err) {
      return Promise.reject(err);
    }
  }
  return saveActive(
    () => {
      const now = evaluate();
      if (!now) return undefined;
      const appPatch: Partial<AppSettings> = {};
      const integrationPatches: [IntegrationKey, Record<string, unknown>][] =
        [];
      for (const key of Object.keys(now) as (keyof AppSettings)[]) {
        if (now[key] === undefined) continue;
        if (isIntegrationKey(key))
          integrationPatches.push([key, now[key] as Record<string, unknown>]);
        else Object.assign(appPatch, { [key]: now[key] });
      }
      return { appPatch, integrationPatches };
    },
    INTEGRATION_WRITERS as Record<IntegrationKey, (patch: unknown) => unknown>,
    local,
  );
}

async function saveSettingsLocally(patch: SettingsPatch): Promise<AppSettings> {
  const appPatch: Partial<AppSettings> = {};
  const integrationKeys: IntegrationKey[] = [];
  for (const key of Object.keys(patch) as (keyof AppSettings)[]) {
    if (patch[key] === undefined) continue;
    if (isIntegrationKey(key)) integrationKeys.push(key);
    else Object.assign(appPatch, { [key]: patch[key] });
  }
  // Read only when needed: a full read touches every integration's file, and
  // one unreadable file must not block saving an unrelated section.
  const assistantBefore = appPatch.permanentAssistant
    ? getSettings().permanentAssistant
    : undefined;
  // A section counts once its writer has run, even if it then threw: a writer
  // may persist before it fails (`updateSettings` re-reads everything after
  // writing), and announcing an unchanged section costs only a fresh copy.
  const written: (keyof AppSettings)[] = [];
  let writeFailed = false;
  let writeError: unknown;
  try {
    if (Object.keys(appPatch).length > 0) {
      written.push(...(Object.keys(appPatch) as (keyof AppSettings)[]));
      updateSettings(appPatch);
    }
    for (const key of integrationKeys) {
      written.push(key);
      const write = INTEGRATION_WRITERS[key] as (patch: unknown) => unknown;
      // A gateway-backed writer (Jira in client mode) settles remotely.
      await write(patch[key]);
    }
  } catch (err) {
    writeFailed = true;
    writeError = err;
  }
  const effectFailures =
    written.length > 0 ? await settingsWritten(written, assistantBefore) : [];
  if (writeFailed) throw writeError;
  if (effectFailures.length > 0)
    throw new Error(`Settings saved, but ${effectFailures.join("; ")}`);
  return getSettings();
}

/**
 * Run the effects of, and announce, sections a module persisted on its own: a
 * connection test that stores discovered models, an OAuth callback that stores
 * tokens. Throws, after announcing, when an effect fails.
 */
export async function announceSettingsWritten(
  sections: (keyof AppSettings)[],
): Promise<void> {
  const failures = settingsResolutionActive()
    ? await announceActive(sections, () => settingsWritten(sections))
    : await settingsWritten(sections);
  if (failures.length > 0) throw new Error(failures.join("; "));
}

/**
 * Each effect runs on its own, so one failure never skips the rest or the
 * announcement. Returns what failed. Listener failures are logged: they belong
 * to the client being told, not to the caller that wrote.
 */
async function settingsWritten(
  sections: (keyof AppSettings)[],
  assistantBefore?: AppSettings["permanentAssistant"] | boolean,
): Promise<string[]> {
  const failures: string[] = [];
  const effect = async (name: string, run: () => unknown): Promise<void> => {
    try {
      await run();
    } catch (err) {
      failures.push(`${name} failed: ${errorText(err)}`);
    }
  };
  const wrote = (key: keyof AppSettings) => sections.includes(key);
  if (assistantBefore && wrote("permanentAssistant"))
    await effect("restarting the Personal Assistant", async () => {
      // `true`: the caller decided from values it captured (gateway mode).
      if (
        assistantBefore !== true &&
        !assistantChangeRotates(
          assistantBefore,
          getSettings().permanentAssistant,
        )
      )
        return;
      const { rotatePermanentAssistantSession } =
        await import("./permanentAssistant.ts");
      await rotatePermanentAssistantSession();
    });
  if (wrote("slack"))
    await effect("reconnecting Slack", async () => {
      const { slackSocketMode } = await import("./slackSocketMode.ts");
      slackSocketMode.reconcile();
    });
  if (wrote("github"))
    await effect("reconciling the package proxy", async () => {
      const { reconcilePackageProxy } =
        await import("./packageProxy/packageProxy.ts");
      await reconcilePackageProxy();
    });
  // The Knowledge Base and browser tools are app sections, but they gate tool
  // groups too (`currentIntegrationToolGates`).
  if (
    sections.some(
      (key) =>
        isIntegrationKey(key) ||
        key === "knowledgeBase" ||
        key === "browserTools",
    )
  )
    await effect("updating session tools", notifyIntegrationToolsChanged);
  for (const listener of listeners) {
    try {
      listener({ sections });
    } catch (err) {
      console.warn("[settings] change listener failed:", errorText(err));
    }
  }
  return failures;
}

/**
 * Tells every client that what the `settings` message adds in gateway client
 * mode changed while no value did (Task-1652 PR3 AC3): `sections: []`, so no
 * listener runs an effect, and every connection sends a fresh `settings`.
 */
export function announceSettingsState(): void {
  for (const listener of listeners) {
    try {
      listener({ sections: [] });
    } catch (err) {
      console.warn("[settings] change listener failed:", errorText(err));
    }
  }
}

/**
 * The effects and announcement of a gateway-mode settings change, with the
 * Personal Assistant restart decided by the caller (`gatewaySettingsSync.ts`).
 */
export function runSettingsEffects(
  sections: (keyof AppSettings)[],
  rotate: boolean,
): Promise<string[]> {
  return settingsWritten(sections, rotate);
}

/** Who a {@link settingsPatchForWrites} patch writes for. */
export interface SettingsWriteOptions {
  /**
   * The Settings UI's own save (`writeSettings`), which may change `uiOnly`
   * settings, and whose app values get only the wire-kind and `json` checks
   * `appSettingsPatchError` makes: bounds and vocabularies are clamped by the
   * normalizers, as for any app section, not refused (Task-1661 D2). Absent
   * for agents, onboarding, secret input and schedules, which stay strict.
   */
  settingsUi?: boolean;
}

/** What a save built by {@link settingsPatchForWrites} intends, kept for a re-run. */
interface PathWriteIntent {
  writes: readonly SettingsWrite[];
  options: SettingsWriteOptions;
}

/** The intent behind each {@link settingsPatchForWrites} patch. */
const PATH_WRITES = new WeakMap<SettingsPatch, PathWriteIntent>();

/**
 * Turn path-addressed writes into a {@link SettingsPatch}, checking each
 * against its registry descriptor. App sections are replaced whole by
 * `updateSettings`, so a leaf write carries the rest of its current section
 * and an entry or row write the rest of its map or roster; `saveSettings` remembers the writes
 * and `options`, so a save that waits in the gateway mode queue re-applies
 * them to the settings it then finds. A `uiOnly` setting is written only with
 * `options.settingsUi`. An app value write is checked strictly against its
 * descriptor (`settingValueError`: bounds, integers, enum members) unless
 * `options.settingsUi`, whose values only need their wire kind and leave
 * clamping to the normalizers; integration writes are always strict. Throws
 * on the first write that cannot be made.
 */
export function settingsPatchForWrites(
  writes: readonly SettingsWrite[],
  current: Partial<AppSettings> = getSettings(),
  options: SettingsWriteOptions = {},
): SettingsPatch {
  const patch: Record<string, unknown> = {};
  for (const write of writes) {
    const { path, value } = write;
    const descriptor = settingDescriptor(path);
    if (!descriptor) throw new Error(`Unknown setting: ${path}`);
    const [section = "", ...rest] = path.split(".");
    if (descriptor.uiOnly && !options.settingsUi)
      throw new Error(`${path} can only be changed in the Settings UI.`);
    if (descriptor.access === "readonly")
      throw new Error(
        `${path} is read-only${descriptor.hint ? `: ${descriptor.hint}` : "."}`,
      );
    if (descriptor.access === "oauth" && value !== null)
      throw new Error(
        `${path} is connected through the browser; only null (disconnect) can be written.`,
      );
    if (isIntegrationKey(section)) {
      if ("key" in write)
        throw new Error(`${path} has no entries to write one of.`);
      const target = (patch[section] ??= {}) as Record<string, unknown>;
      if (value === null && descriptor.clearWith) {
        target[descriptor.clearWith] = true;
        continue;
      }
      const reason = settingValueError(descriptor, value);
      if (reason) throw new Error(`${path} ${reason}`);
      target[rest.join(".")] = value;
      continue;
    }
    // An entry or row write's value is one map entry or roster row, checked
    // with its whole map or roster below.
    // A Settings UI value gets the kind checks below and the normalizers'
    // clamping, as an app section patch does (Task-1661 D2).
    if (!("key" in write) && !options.settingsUi) {
      const reason = settingValueError(descriptor, value);
      if (reason) throw new Error(`${path} ${reason}`);
    }
    applySettingsWrite(patch, current, write);
  }
  const appPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !isIntegrationKey(key)),
  );
  const reason = appSettingsPatchError(appPatch);
  if (reason) throw new Error(reason);
  PATH_WRITES.set(patch as SettingsPatch, {
    writes: writes.map((write) => structuredClone(write)),
    options: { ...options },
  });
  return patch as SettingsPatch;
}

/** The outcome of an integration's connection test, as the Settings page shows it. */
export interface SettingsSectionTest {
  ok: boolean;
  message: string;
}

/**
 * The Settings page sections with a connection test, and the test each runs.
 * Tests that make their HTTP calls directly stop them when `signal` aborts;
 * the rest (Confluence, Google, Slack) only read, so an abandoned one ends at
 * its own request timeouts and changes nothing.
 */
const SECTION_TESTS: Partial<
  Record<
    SettingsSectionId,
    (signal: AbortSignal) => Promise<SettingsSectionTest>
  >
> = {
  jira: testJiraSettings,
  confluence: () => testConfluenceSettings(),
  tempo: testTempoSettings,
  google: () => testGoogleSettings(),
  slack: () => testSlackSettings(),
  "web-search": testBraveSettings,
  context7: testContext7Settings,
  github: testGithubSettings,
  forgejo: testForgejoSettings,
};

export const TESTABLE_SETTINGS_SECTIONS = Object.keys(
  SECTION_TESTS,
) as SettingsSectionId[];

/** Longest a connection test may run; each makes at most a few HTTP calls. */
const SECTION_TEST_DEADLINE_MS = 45_000;

/**
 * Run a section's connection test for an agent.
 *
 * A failure is reported in words the server writes: the section, the HTTP
 * status when there was one, and where the details are. The tests' own
 * failure text was written for the Settings page and quotes what the endpoint
 * sent back, which may echo the credential it received; no scrubbing of that
 * text can be complete. A success message, built from what the service says
 * about the account, is scrubbed of every credential stored before the test
 * started, of any length, and of every one stored after it.
 *
 * Throws for a section without a test, when `signal` aborts, or past the
 * deadline.
 */
export async function testSettingsSection(
  section: SettingsSectionId,
  signal?: AbortSignal,
): Promise<SettingsSectionTest> {
  const test = SECTION_TESTS[section];
  if (!test) throw new Error(`${section} has no connection test`);
  const details = `The Settings page shows the details: /settings/${section}.`;
  const stop = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(SECTION_TEST_DEADLINE_MS),
  ]);
  const credentials = storedSecretForms(1);
  const stopped = () =>
    new Error(
      signal?.aborted
        ? `The ${section} connection test was cancelled.`
        : `The ${section} connection test took longer than ${SECTION_TEST_DEADLINE_MS / 1000}s.`,
    );
  if (stop.aborted) throw stopped();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(stopped());
    stop.addEventListener("abort", onAbort, { once: true });
  });
  let result: SettingsSectionTest;
  try {
    result = await Promise.race([test(stop), aborted]);
  } catch {
    if (stop.aborted) throw stopped();
    throw new Error(`The ${section} connection test could not run. ${details}`);
  } finally {
    stop.removeEventListener("abort", onAbort);
  }
  // A test that caught its own aborted request reports it as a failure.
  if (stop.aborted) throw stopped();
  if (!result.ok) {
    const status = /\bHTTP (\d{3})\b/.exec(result.message)?.[1];
    return {
      ok: false,
      message: `The ${section} connection test failed${status ? ` with HTTP ${status}` : ""}. ${details}`,
    };
  }
  const forms = [...new Set([...credentials, ...storedSecretForms(1)])].sort(
    (a, b) => b.length - a.length,
  );
  return { ok: true, message: redactSecretsWith(result.message, forms) };
}
