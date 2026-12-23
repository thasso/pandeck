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
 *
 * PR3 adds, on the same queue:
 *
 * - **Announcements of the projection** (AC3). A reconcile whose effects
 *   announced nothing, yet changed what the `settings` message adds
 *   (`sharedSettingsProjection`: state, `receivedAt`, sources, gateway
 *   values), sends every client a fresh `settings` with `sections: []` and
 *   runs no effect.
 * - **Automatic initialization** (AC6). An *identity* is the installation,
 *   the mirror's generation, and the copy's namespace and user. A copy that
 *   is current, of the connected user, against a supported edge, and lacks
 *   `@profile` queues one attempt per identity, once first run is past
 *   `pending`. The attempt runs only if the
 *   copy is still that identity; it sends the seed (`gatewaySettingsSeed.ts`)
 *   as `initialize`, fenced to the identity. Only a confirmed echo under the
 *   same identity, with `@profile` held, allows the one follow-up: the leaves
 *   a local save changed meanwhile, as a plain write fenced to the identity.
 *   Nothing is retried or replayed under the same identity; a lost race, a
 *   refusal, an unreadable source and a transport failure are only logged.
 * - **Overrides** (AC4) and **Replace** (AC8), each followed by the effects
 *   of what changed and an announcement.
 */
import type { AppSettings } from "@assistant/shared";
import {
  SETTINGS_REGISTRY,
  settingDescriptor,
  settingOverrideUnit,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import {
  readStoredAppSettings,
  writeStoredAppSettings,
} from "./appSettingsFile.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { errorText } from "./errors.ts";
import {
  GatewaySettingsWriteError,
  INTEGRATION_SECTIONS,
  OVERRIDE_INACTIVE_TEXT,
  PROFILE_ID,
  REPLACE_OFFLINE_TEXT,
  REPLACE_REFUSED_TEXT,
  REPLACE_UNREADABLE_TEXT,
  SHARED_APP_PATHS,
  SHARED_INTEGRATION_FIELDS,
  SettingsActionError,
  boxOverridesPath,
  installSettingsResolutionPort,
  integrationSettingsFiles,
  overlayIntegrationFields,
  overlayStoredAppSettings,
  rewriteBoxOverrides,
  settingsResolutionActive,
  sharedSettingsProjection,
  sharedSettingsStatus,
  validSharedValue,
  withRawSharedAppLeaves,
  writeBoxOverrides,
  writeGatewaySettings,
  type GatewaySettingsFence,
  type GatewaySettingsPort,
  type IntegrationSection,
} from "./gatewaySettingsResolution.ts";
import {
  canonical,
  localSharedSeed,
  seedChanges,
} from "./gatewaySettingsSeed.ts";
import { invalidateKnowledgeBaseSettingsCache } from "./knowledgeBaseSettings.ts";
import { onboardingState } from "./onboarding.ts";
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
let installedPort: GatewaySettingsPort | undefined;
let tail: Promise<unknown> = Promise.resolve();
let reconcilePending = false;
/** The projection clients last heard, as canonical JSON. */
let announced: string | undefined;
/** Identities an initialize was queued for, this installation. */
const attempted = new Set<string>();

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
  // The effects announce: what clients hear includes the projection now.
  announced = projectionKey();
  return runSettingsEffects([...sections], rotate);
}

const projectionKey = (): string => canonical(sharedSettingsProjection());

/**
 * Tells every client when the projection changed with no effect to say so
 * (AC3): sections `[]`, which no effect acts on.
 */
async function announceProjection(): Promise<void> {
  const key = projectionKey();
  if (key === announced) return;
  announced = key;
  const { announceSettingsState } = await import("./settingsService.ts");
  announceSettingsState();
}

/**
 * One reconcile: what changed since `B`, across any activation change, then
 * the projection if nothing announced it.
 */
async function reconcile(): Promise<void> {
  await reconcileValues();
  await announceProjection();
}

async function reconcileValues(): Promise<void> {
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
  installedPort = port;
  reconcilePending = false;
  attempted.clear();
  const uninstall = installSettingsResolutionPort(port, () => {
    requestReconcile(owner);
    requestInitialize(owner);
  });
  invalidateUserProfileCache();
  invalidateKnowledgeBaseSettingsCache();
  wasActive = settingsResolutionActive();
  baseline = wasActive ? activePair() : undefined;
  announced = projectionKey();
  requestInitialize(owner);
  return () => {
    uninstall();
    if (installation !== owner) return;
    installation = undefined;
    installedPort = undefined;
    wasActive = false;
    baseline = undefined;
    announced = undefined;
    attempted.clear();
    invalidateUserProfileCache();
    invalidateKnowledgeBaseSettingsCache();
  };
}

// ---------------------------------------------------------------------------
// Automatic initialization (PR3 AC6).

/** The copy a write is planned for, under one installation. */
interface Identity extends GatewaySettingsFence {
  installation: object;
}

const identityKey = (identity: Identity): string =>
  JSON.stringify([identity.generation, identity.namespace, identity.userId]);

const sameIdentity = (a: Identity, b: Identity): boolean =>
  a.installation === b.installation &&
  a.generation === b.generation &&
  a.namespace === b.namespace &&
  a.userId === b.userId;

const fenceOf = ({ generation, namespace, userId }: Identity) => ({
  generation,
  namespace,
  userId,
});

/** The copy's identity under `owner`, whatever its state. */
function identityNow(owner: object): Identity | undefined {
  if (installation !== owner || !installedPort) return undefined;
  const view = installedPort.view();
  if (view.namespace === undefined || view.userId === undefined)
    return undefined;
  return {
    installation: owner,
    generation: view.generation,
    namespace: view.namespace,
    userId: view.userId,
  };
}

/**
 * The identity to initialize: a current copy of the connected user, against
 * a supported edge, without `@profile`. None while first run is `pending`: a
 * seed taken before the box has an account would fix the profile without the
 * model, name and switches first run is about to choose.
 */
function uninitializedIdentity(owner: object): Identity | undefined {
  if (onboardingState() === "pending") return undefined;
  const identity = identityNow(owner);
  if (!identity) return undefined;
  const view = installedPort!.view();
  return view.capability === "supported" &&
    view.state === "current" &&
    view.connectedUserId === view.userId &&
    !view.entries.has(PROFILE_ID)
    ? identity
    : undefined;
}

const writeFailure = (err: unknown): string =>
  err instanceof GatewaySettingsWriteError
    ? (err.unanswered ?? err.kind)
    : "error";

/** Queues one attempt for an identity that has not had one. */
function requestInitialize(owner: object): void {
  const identity = uninitializedIdentity(owner);
  if (!identity) return;
  const key = identityKey(identity);
  if (attempted.has(key)) return;
  attempted.add(key);
  void enqueue(() => initialize(identity)).catch((err: unknown) =>
    log(`initializing the settings profile failed: ${errorText(err)}`),
  );
}

/** First run has saved its choices: seeds the profile that waited for them. */
export function initializeAfterFirstRun(): void {
  if (installation) requestInitialize(installation);
}

async function initialize(identity: Identity): Promise<void> {
  const planned = uninitializedIdentity(identity.installation);
  if (!planned || !sameIdentity(planned, identity)) {
    log("initialize abandoned: the settings copy changed");
    return;
  }
  const seed = localSharedSeed();
  if (seed.kind === "unreadable") {
    log(`not initializing the settings profile: ${seed.reason}`);
    return;
  }
  const port = installedPort!;
  let applied: boolean;
  try {
    ({ applied } = await port.write(seed.upserts, {
      mode: "initialize",
      fence: fenceOf(identity),
    }));
  } catch (err) {
    log(`initializing the settings profile failed (${writeFailure(err)})`);
    return;
  }
  log(`initialized the settings profile with ${seed.upserts.length} values`);
  // A follow-up only into the profile this initialize is confirmed in.
  const now = identityNow(identity.installation);
  if (
    !applied ||
    !now ||
    !sameIdentity(now, identity) ||
    !port.view().entries.has(PROFILE_ID)
  )
    return;
  const after = localSharedSeed();
  if (after.kind !== "ok") return;
  const changes = seedChanges(seed, after);
  if (changes.length === 0) return;
  try {
    await port.write(changes, { fence: fenceOf(identity) });
    log(`sent ${changes.length} values saved while initializing`);
  } catch (err) {
    log(`the initialize follow-up failed (${writeFailure(err)})`);
  }
}

// ---------------------------------------------------------------------------
// Overrides (PR3 AC4) and Replace (PR3 AC8).

/**
 * After an override or Replace changed what the box resolves: the effects of
 * what changed since `B`, then the projection. Answers what failed.
 */
async function settleActive(): Promise<string[]> {
  const before = baseline!;
  const after = activePair();
  baseline = after;
  const failures = await runEffects(
    changedSections(before.shared, after.shared),
    await rotates(before, after),
  );
  await announceProjection();
  return failures;
}

/** {@link settleActive} for an override: a failed effect fails the action. */
async function settleActiveChange(): Promise<void> {
  const failures = await settleActive();
  if (failures.length > 0)
    throw new Error(`Settings saved, but ${failures.join("; ")}`);
}

/** `paths` with every model slot leaf widened to its slot's four. */
function overrideUnits(paths: readonly string[]): string[] {
  return [...new Set(paths.flatMap(settingOverrideUnit))];
}

/** Each shared path's value as this box resolves it now, for an override. */
function effectiveValues(paths: readonly string[]): Map<string, unknown> {
  const values = new Map<string, unknown>();
  const app = paths.some((path) => SHARED_APP_PATHS.includes(path))
    ? appSectionsFromStored(
        overlayStoredAppSettings(readStoredAppSettings()),
        false,
      )
    : undefined;
  for (const path of paths) {
    const section = sectionOf(path) as string;
    let value: unknown;
    if ((INTEGRATION_SECTIONS as readonly string[]).includes(section)) {
      const hooks = integrationSettingsFiles().get(
        section as IntegrationSection,
      );
      if (!hooks) throw new Error(`${section} settings are not registered`);
      value = hooks.sharedOf(
        overlayIntegrationFields(section as IntegrationSection, undefined),
      )[path.slice(section.length + 1)];
    } else value = valueAtPath(app, path);
    // An absent optional leaf is stored as the registry's clearing value.
    if (value === undefined && settingDescriptor(path)?.optional) value = "";
    // Internal: the connection shows a failed save, never this text.
    if (!validSharedValue(path, value))
      throw new Error(`no valid value to keep for ${path}`);
    values.set(path, structuredClone(value));
  }
  return values;
}

/**
 * "Only on this box" (AC4): each path (a model slot as its four leaves)
 * keeps the value the box uses now. Refused (C7) unless resolution is
 * active; works offline. Agents have no path here (B5).
 */
export function setSettingOverrides(paths: readonly string[]): Promise<void> {
  return enqueue(async () => {
    if (!activeNow()) throw new SettingsActionError(OVERRIDE_INACTIVE_TEXT);
    writeBoxOverrides({ set: effectiveValues(overrideUnits(paths)) });
    await settleActiveChange();
  });
}

/** "Use gateway value" (AC4): the paths (slots whole) follow the gateway. */
export function clearSettingOverrides(paths: readonly string[]): Promise<void> {
  return enqueue(async () => {
    if (!activeNow()) throw new SettingsActionError(OVERRIDE_INACTIVE_TEXT);
    writeBoxOverrides({ remove: overrideUnits(paths) });
    await settleActiveChange();
  });
}

/**
 * About's Replace (AC8): the gateway profile becomes this box's raw shared
 * values (`replace` keeps `@profile` and drops every other path), fenced to
 * the copy it was planned for. Every box's overrides stay. C2 while not
 * live or when the write was not sent; C5 when a source cannot be read; C4
 * when the sent write gets no accepted answer (a refusal, an unreadable
 * answer, none by the request bound or before the connection ends). An
 * accepted replace succeeds even while its echo is unconfirmed; its effects
 * then wait for the applied state.
 */
export function replaceGatewaySettings(): Promise<void> {
  return enqueue(async () => {
    const owner = installation;
    const port = installedPort;
    if (!owner || !port) throw new SettingsActionError(REPLACE_OFFLINE_TEXT);
    const identity = identityNow(owner);
    if (sharedSettingsStatus()?.state !== "live" || !identity)
      throw new SettingsActionError(REPLACE_OFFLINE_TEXT);
    const seed = localSharedSeed();
    if (seed.kind === "unreadable") {
      log(`not replacing the settings profile: ${seed.reason}`);
      throw new SettingsActionError(REPLACE_UNREADABLE_TEXT);
    }
    let applied: boolean;
    try {
      ({ applied } = await port.write(seed.upserts, {
        mode: "replace",
        fence: fenceOf(identity),
      }));
    } catch (err) {
      // C2 only when the write was never sent (offline, or the copy changed
      // first). Once sent, anything but an accepted answer is C4: a refusal
      // (the serving cap's included), an unreadable answer, or none before
      // the request bound or the connection's end.
      const kind = writeFailure(err);
      log(`replacing the settings profile failed (${kind})`);
      throw new SettingsActionError(
        kind === "offline" ? REPLACE_OFFLINE_TEXT : REPLACE_REFUSED_TEXT,
      );
    }
    log(`replaced the settings profile with ${seed.upserts.length} values`);
    // Otherwise the reconcile its echo queued runs the effects.
    const now = identityNow(owner);
    if (applied && activeNow() && now && sameIdentity(now, identity)) {
      // Accepted is success (F020): a local effect that fails does not undo
      // the replacement, so it is logged, as a count, and nothing else.
      const failures = await settleActive();
      if (failures.length > 0)
        log(
          `replaced the settings profile, but ${failures.length} local effects failed`,
        );
    }
  });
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
 * Exactly one of `patches` and `plain` runs, when the task starts, so a save
 * decides what to write from the settings as they are then (Task-1656).
 * `patches` answers the patch, or `undefined` when there is nothing to save:
 * the task then writes nothing, leaves the baseline and every effect to the
 * reconcile of whatever changed meanwhile, and resolves `undefined`. `plain`
 * is the local save, for a task that finds resolution inactive. A throw from
 * either rejects this save only, with nothing written.
 */
export function saveActive(
  patches: () =>
    | {
        appPatch: Partial<AppSettings>;
        integrationPatches: [IntegrationSection, Record<string, unknown>][];
      }
    | undefined,
  writers: Record<IntegrationSection, (patch: unknown) => unknown>,
  plain: () => Promise<AppSettings | undefined>,
): Promise<AppSettings | undefined> {
  return enqueue(async () => {
    if (!activeNow()) return plain();
    const evaluated = patches();
    if (!evaluated) return undefined;
    const { appPatch, integrationPatches } = evaluated;
    const upserts: { id: string; value: unknown }[] = [];
    const overrides = new Map<string, unknown>();
    // A unit's leaves this box does not override yet, kept at the values it
    // uses now (as "Only on this box" would) before the edit applies.
    const missing = new Set<string>();
    // By unit (F008): an edit to any leaf of a unit the box overrides even in
    // part goes to the box, never to the gateway.
    const route = (path: string, value: unknown): void => {
      const unit = settingOverrideUnit(path);
      const kept = unit.filter(boxOverridesPath);
      if (kept.length === 0) {
        upserts.push({ id: path, value });
        return;
      }
      for (const leaf of unit) if (!kept.includes(leaf)) missing.add(leaf);
      overrides.set(path, value);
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

    // Read before anything is written: the values the box uses now.
    const captured = effectiveValues([...missing]);

    // The gateway first: a refusal writes nothing and leaves `B` alone.
    if (upserts.length > 0) await writeGatewaySettings(upserts);

    const forced = new Set<Section>();
    let writeError: unknown;
    let writeFailed = false;
    try {
      rewriteBoxOverrides(overrides, captured);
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
