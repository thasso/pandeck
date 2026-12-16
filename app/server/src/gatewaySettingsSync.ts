/**
 * Effects and the write path of gateway-resolved settings (Task-1652 PR2,
 * AC5-AC10; `docs/settings.md` "Gateway client mode: shared settings").
 *
 * While a port is installed, one FIFO queue runs every active-mode save,
 * every active-mode announcement and the reconcile a mirror notification
 * asks for (at most one pending). Each task compares snapshots: for every
 * shared path its effective value, captured together with the effective
 * Personal Assistant section as the baseline pair `B`. The mirror applies a
 * push before it notifies, so a capture at task start is only ever an
 * after-state: every restart decision takes its before-state from `B`, or
 * from the local files on an inactive → active transition, and never
 * re-reads inside an effect.
 *
 * Installation sets `B` and runs no effects: the previous process already
 * ran them on these values. While the gate is false, `saveSettings` and
 * `announceSettingsWritten` never come here.
 *
 * Documented race: a save that started inactive and is still running its
 * effects when an activation transition is reconciled may run its own
 * effects in addition to the transition's; both converge, and at worst the
 * Personal Assistant restarts twice.
 */
import type { AppSettings } from "@assistant/shared";
import {
  SETTINGS_REGISTRY,
  settingDescriptor,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import {
  readStoredAppSettings,
  writeStoredAppSettings,
} from "./appSettingsFile.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { errorText } from "./errors.ts";
import {
  INTEGRATION_SECTIONS,
  SHARED_APP_PATHS,
  SHARED_INTEGRATION_FIELDS,
  boxOverridesPath,
  installSettingsResolutionPort,
  integrationSettingsFiles,
  overlayIntegrationFields,
  overlayStoredAppSettings,
  rewriteBoxOverrides,
  settingsResolutionActive,
  withRawSharedAppLeaves,
  writeGatewaySettings,
  type GatewaySettingsPort,
  type IntegrationSection,
} from "./gatewaySettingsResolution.ts";
import { invalidateKnowledgeBaseSettingsCache } from "./knowledgeBaseSettings.ts";
import { normalizeScheduleSettings } from "@assistant/shared/schedules";
import {
  appSectionsFromStored,
  getSettings,
  settingsAfterPatch,
} from "./settings.ts";
import { invalidateUserProfileCache } from "./userProfile.ts";

type Section = keyof AppSettings;
type Assistant = AppSettings["permanentAssistant"];

/** A value that could not be read: it differs from everything, itself included. */
const UNKNOWN = Symbol("unknown");
type Captured = string | typeof UNKNOWN;
/** Shared path → canonical JSON of its effective value. */
type Snapshot = Map<string, Captured>;
interface Pair {
  shared: Snapshot;
  assistant: Assistant | typeof UNKNOWN;
}

const log = (line: string): void => console.warn(`[gateway-settings] ${line}`);

/** JSON with sorted object keys: equal values, equal text. */
function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}

const sectionOf = (path: string): Section => path.split(".")[0] as Section;

/** Shared app paths and the PA section from one stored shape. */
function appPart(stored: Partial<AppSettings> | undefined): {
  shared: [string, Captured][];
  assistant: Assistant | typeof UNKNOWN;
} {
  if (!stored)
    return {
      shared: SHARED_APP_PATHS.map((path) => [path, UNKNOWN]),
      assistant: UNKNOWN,
    };
  const sections = appSectionsFromStored(stored, false);
  return {
    shared: SHARED_APP_PATHS.map((path) => [
      path,
      canonical(valueAtPath(sections, path)),
    ]),
    assistant: sections.permanentAssistant,
  };
}

/** Every integration's shared fields from `parsedOf`; a throw makes them unknown. */
function integrationPart(
  parsedOf: (section: IntegrationSection, readParsed: () => unknown) => unknown,
): [string, Captured][] {
  const out: [string, Captured][] = [];
  const files = integrationSettingsFiles();
  for (const section of INTEGRATION_SECTIONS) {
    const fields = SHARED_INTEGRATION_FIELDS[section];
    const hooks = files.get(section);
    let values: Record<string, unknown> | undefined;
    try {
      if (hooks) values = hooks.sharedOf(parsedOf(section, hooks.readParsed));
    } catch {
      values = undefined;
    }
    for (const field of fields)
      out.push([
        `${section}.${field}`,
        values ? canonical(values[field]) : UNKNOWN,
      ]);
  }
  return out;
}

/**
 * The active pair: the resolved stored shape (overlay plus one `app.json`
 * read) and the overlay alone for integration fields, with no integration
 * file read. Never throws.
 */
function activePair(): Pair {
  let stored: Partial<AppSettings> | undefined;
  try {
    stored = overlayStoredAppSettings(readStoredAppSettings());
  } catch {
    stored = undefined;
  }
  const app = appPart(stored);
  return {
    shared: new Map([
      ...app.shared,
      ...integrationPart((section) =>
        overlayIntegrationFields(section, undefined),
      ),
    ]),
    assistant: app.assistant,
  };
}

/** The local pair, from the raw files (transitions only). Never throws. */
function localPair(): Pair {
  let stored: Partial<AppSettings> | undefined;
  try {
    stored = readStoredAppSettings();
  } catch {
    stored = undefined;
  }
  const app = appPart(stored);
  return {
    shared: new Map([
      ...app.shared,
      ...integrationPart((_section, readParsed) => readParsed()),
    ]),
    assistant: app.assistant,
  };
}

/** The sections of every path whose captured value differs. */
function changedSections(before: Snapshot, after: Snapshot): Set<Section> {
  const sections = new Set<Section>();
  for (const [path, value] of after) {
    const was = before.get(path);
    if (value === UNKNOWN || was === UNKNOWN || was !== value)
      sections.add(sectionOf(path));
  }
  return sections;
}

async function rotates(before: Pair, after: Pair): Promise<boolean> {
  if (before.assistant === UNKNOWN || after.assistant === UNKNOWN) return false;
  const { assistantChangeRotates } = await import("./settingsService.ts");
  return assistantChangeRotates(before.assistant, after.assistant);
}

let wasActive = false;
let baseline: Pair | undefined;
let installation: object | undefined;
let tail: Promise<unknown> = Promise.resolve();
let reconcilePending = false;

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = tail.then(task, task);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function runEffects(
  sections: Set<Section>,
  rotate: boolean,
): Promise<string[]> {
  if (rotate) sections.add("permanentAssistant");
  if (sections.size === 0) return [];
  const { runSettingsEffects } = await import("./settingsService.ts");
  return runSettingsEffects([...sections], rotate);
}

/** One reconcile: what changed since `B`, across any activation change. */
async function reconcile(): Promise<void> {
  const active = settingsResolutionActive();
  if (!active && !wasActive) return;
  let before: Pair;
  let after: Pair;
  if (active && wasActive) {
    before = baseline ?? activePair();
    after = activePair();
  } else if (active) {
    before = localPair();
    after = activePair();
  } else {
    after = localPair();
    before = baseline ?? after;
  }
  wasActive = active;
  baseline = active ? after : undefined;
  const failures = await runEffects(
    changedSections(before.shared, after.shared),
    await rotates(before, after),
  );
  if (failures.length > 0)
    log(`${failures.length} effects failed after a settings change`);
}

function requestReconcile(owner: object): void {
  if (reconcilePending || installation !== owner) return;
  reconcilePending = true;
  void enqueue(async () => {
    reconcilePending = false;
    if (installation !== owner) return;
    await reconcile();
  }).catch((err: unknown) => log(`reconcile failed: ${errorText(err)}`));
}

/**
 * Installs the client link's port (relay branch only). Sets the baseline
 * when resolution is active and runs no effects. Answers the uninstall.
 */
export function installGatewaySettings(port: GatewaySettingsPort): () => void {
  const owner = {};
  installation = owner;
  reconcilePending = false;
  const uninstall = installSettingsResolutionPort(port, () =>
    requestReconcile(owner),
  );
  invalidateUserProfileCache();
  invalidateKnowledgeBaseSettingsCache();
  wasActive = settingsResolutionActive();
  baseline = wasActive ? activePair() : undefined;
  return () => {
    uninstall();
    if (installation !== owner) return;
    installation = undefined;
    wasActive = false;
    baseline = undefined;
    invalidateUserProfileCache();
    invalidateKnowledgeBaseSettingsCache();
  };
}

/** Whether a queued task may take the active path: gate and baseline agree. */
const activeNow = (): boolean =>
  settingsResolutionActive() && wasActive && baseline !== undefined;

/**
 * An active-mode announcement (AC10): the caller's sections, always, plus
 * every section whose shared value changed since `B`.
 */
export function announceActive(
  sections: Section[],
  plain: () => Promise<string[]>,
): Promise<string[]> {
  return enqueue(async () => {
    if (!activeNow()) return plain();
    const before = baseline!;
    const after = activePair();
    baseline = after;
    const changed = changedSections(before.shared, after.shared);
    for (const section of sections) changed.add(section);
    return runEffects(changed, await rotates(before, after));
  });
}

/** Integration patch fields that are shared, routed like app leaves. */
function splitIntegrationPatch(
  section: IntegrationSection,
  patch: Record<string, unknown>,
): { shared: Map<string, unknown>; rest: Record<string, unknown> } {
  const shared = new Map<string, unknown>();
  const rest: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (SHARED_INTEGRATION_FIELDS[section].includes(field))
      // The module's own normalization of the shared string fields.
      shared.set(
        `${section}.${field}`,
        typeof value === "string" ? value.trim() : value,
      );
    else rest[field] = value;
  }
  return { shared, rest };
}

/** A changed optional leaf whose next value is absent is sent as `""`. */
function encoded(path: string, next: unknown): unknown {
  if (next !== undefined) return next;
  return settingDescriptor(path)?.optional ? "" : undefined;
}

/**
 * Whether `path` is a model slot's account pin whose slot `stated` names a
 * changed provider or model: the leaves the pin rules judge a pin against.
 */
function slotPinOf(path: string, stated: (path: string) => boolean): boolean {
  if (!path.endsWith(".credentialProfileId")) return false;
  const slot = path.slice(0, -".credentialProfileId".length);
  return stated(`${slot}.provider`) || stated(`${slot}.modelId`);
}

/** Value app leaves `saveSettings` diffs, schedules' Pause all aside. */
const APP_VALUE_PATHS = SETTINGS_REGISTRY.filter(
  (d) =>
    d.access === "value" &&
    d.path !== "schedules.paused" &&
    !(INTEGRATION_SECTIONS as readonly string[]).includes(sectionOf(d.path)),
);

/**
 * An active-mode save (AC5-AC9): each changed leaf to where it lives.
 * `patches` answers the patch when the task starts (path-addressed writes
 * are applied to the settings as they are then, F005); `plain` is today's
 * save, for a task that finds resolution inactive.
 */
export function saveActive(
  patches: () => {
    appPatch: Partial<AppSettings>;
    integrationPatches: [IntegrationSection, Record<string, unknown>][];
  },
  writers: Record<IntegrationSection, (patch: unknown) => unknown>,
  plain: () => Promise<AppSettings>,
): Promise<AppSettings> {
  return enqueue(async () => {
    if (!activeNow()) return plain();
    const { appPatch, integrationPatches } = patches();
    const upserts: { id: string; value: unknown }[] = [];
    const overrides = new Map<string, unknown>();
    const route = (path: string, value: unknown): void => {
      if (boxOverridesPath(path)) overrides.set(path, value);
      else upserts.push({ id: path, value });
    };

    // App sections: next effective values against the current resolved ones.
    const appKeys = Object.keys(appPatch) as Section[];
    let disk: Record<string, unknown> | undefined;
    let paused: boolean | undefined;
    if (appKeys.length > 0) {
      const raw = readStoredAppSettings();
      const resolved = overlayStoredAppSettings(raw);
      const current = appSectionsFromStored(resolved, false);
      const next = appSectionsFromStored(
        settingsAfterPatch(resolved, appPatch) as Partial<AppSettings>,
        false,
      );
      // What writing the current values back would make of them: the pin
      // rules' verdict on the settings as they stand, whatever this save
      // changes (a pin to an account the box does not list, as in the boot
      // window, is dropped either way).
      const unchanged = appSectionsFromStored(
        settingsAfterPatch(resolved, {}) as Partial<AppSettings>,
        false,
      );
      const stated = (path: string): boolean =>
        canonical(valueAtPath(appPatch, path)) !==
        canonical(valueAtPath(current, path));
      let boxChanged = false;
      for (const { path, scope } of APP_VALUE_PATHS) {
        if (!appKeys.includes(sectionOf(path))) continue;
        const now = valueAtPath(current, path);
        const then = valueAtPath(next, path);
        if (canonical(now) === canonical(then)) continue;
        if (scope === "shared") {
          // Only this save's changes travel (F006): a leaf the patch states
          // differently; a slot's pin when the save changes that slot's
          // provider or model, so the pin rules apply to it as on a local
          // save; or a leaf this save's change normalizes. A pin the rules
          // would drop anyway (an account the box does not list, as in the
          // boot window) stays as it is when its slot is untouched.
          if (
            !stated(path) &&
            !slotPinOf(path, stated) &&
            canonical(then) === canonical(valueAtPath(unchanged, path))
          )
            continue;
          const value = encoded(path, then);
          if (value !== undefined) route(path, value);
        } else boxChanged = true;
      }
      if (boxChanged)
        disk = withRawSharedAppLeaves(settingsAfterPatch(raw, appPatch), raw);
      if (
        typeof appPatch.schedules?.paused === "boolean" &&
        appPatch.schedules.paused !== scheduleStore.paused()
      )
        paused = appPatch.schedules.paused;
    }

    // Integration sections: shared fields routed, the rest to the writer.
    const writes: [IntegrationSection, Record<string, unknown>][] = [];
    for (const [section, patch] of integrationPatches) {
      const { shared, rest } = splitIntegrationPatch(section, patch);
      if (shared.size > 0) {
        const hooks = integrationSettingsFiles().get(section);
        const current =
          hooks?.sharedOf(overlayIntegrationFields(section, undefined)) ?? {};
        for (const [path, value] of shared)
          if (
            canonical(current[path.slice(section.length + 1)]) !==
            canonical(value)
          )
            route(path, value);
      }
      if (Object.keys(rest).length > 0) writes.push([section, rest]);
    }

    // The gateway first: a refusal writes nothing and leaves `B` alone.
    if (upserts.length > 0) await writeGatewaySettings(upserts);

    const forced = new Set<Section>();
    let writeError: unknown;
    let writeFailed = false;
    try {
      rewriteBoxOverrides(overrides);
      if (disk) {
        for (const key of appKeys) forced.add(key);
        writeStoredAppSettings(disk);
        invalidateUserProfileCache();
        invalidateKnowledgeBaseSettingsCache();
      }
      if (paused !== undefined) {
        forced.add("schedules");
        scheduleStore.setPaused(
          paused,
          Date.now(),
          normalizeScheduleSettings(appPatch.schedules).graceWindowMinutes *
            60_000,
        );
      }
      for (const [section, rest] of writes) {
        forced.add(section);
        await writers[section](rest);
      }
    } catch (err) {
      writeFailed = true;
      writeError = err;
    }
    const before = baseline!;
    const after = activePair();
    baseline = after;
    const changed = changedSections(before.shared, after.shared);
    for (const section of forced) changed.add(section);
    const failures = await runEffects(changed, await rotates(before, after));
    if (writeFailed) throw writeError;
    if (failures.length > 0)
      throw new Error(`Settings saved, but ${failures.join("; ")}`);
    return getSettings();
  });
}
