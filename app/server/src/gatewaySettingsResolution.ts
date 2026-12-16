/**
 * Shared settings resolved from the gateway profile, with per-box overrides
 * (Task-1652 PR2; `docs/settings.md` "Gateway client mode: shared settings").
 *
 * The low layer: it sits below `settings.ts` and the integration modules,
 * which read through it, and imports nothing from `gateway/`. The client
 * link installs a port onto `gatewaySettingsMirror.ts` (through
 * `gatewaySettingsSync.ts`, which owns effects and the write path).
 *
 * - **Gate.** Resolution is active only while a port is installed, the edge
 *   is not known to be older than 1.19, and the copy holds `@profile` for the
 *   connected user (before the first publication, the cached user stands:
 *   the boot window). Otherwise every read and write is today's.
 * - **Order.** A shared path resolves as box override ?? gateway value ??
 *   code default. A `json` value stays whole. On an `optional` leaf `""`
 *   resolves to absent, the registry's own spelling for clearing.
 * - **Validation.** A gateway or override value passes the registry's kind
 *   and bounds and, for `json`, `JSON_SETTING_VALIDATORS`; an invalid one
 *   counts as absent and is logged once per path and revision, never with
 *   its value.
 * - **Disk.** Shared fields of `app.json` and the integration files are
 *   never rewritten while active: writers restore each from the raw file.
 */
import { join } from "node:path";
import type {
  AppSettings,
  SettingValueSource,
  SharedSettingsStatus,
} from "@assistant/shared";
import {
  SETTINGS_REGISTRY,
  settingDescriptor,
  settingValueError,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import { APP_SETTINGS_PATH, readStoredAppSettings } from "./appSettingsFile.ts";
import { DATA_DIR } from "./config.ts";
import { errorText, fileReadErrorText } from "./errors.ts";
import { createPrivateJsonFile, readTextIfPresent } from "./privateJsonFile.ts";
import { JSON_SETTING_VALIDATORS } from "./validateClientMessage.ts";

/** S8: a shared write while the gateway is offline. */
export const SHARED_SETTING_OFFLINE_TEXT =
  "Your gateway is offline, so this shared setting can't be changed now. Try again later, or change it only on this box.";
/** G1: the gateway refused a shared write, or answered it unreadably. */
export const SHARED_SETTING_REFUSED_TEXT =
  "Your gateway couldn't save this shared setting. Try again later, or change it only on this box.";
/** C2: Replace while the gateway is offline. */
export const REPLACE_OFFLINE_TEXT =
  "Your gateway is offline, so its settings can't be replaced now. Try again when it's back.";
/** C4: Replace refused by the gateway, answered unreadably, or timed out. */
export const REPLACE_REFUSED_TEXT =
  "Your gateway couldn't replace its settings. Try again later.";
/** C5: Replace when this box's own settings files can't be read. */
export const REPLACE_UNREADABLE_TEXT =
  "This box's saved settings can't be read, so your gateway's settings were not replaced.";
/** C7: an override action while the box is not using gateway settings. */
export const OVERRIDE_INACTIVE_TEXT =
  "This box isn't using gateway settings right now.";
/** An override action while `box-overrides.json` does not read. */
const OVERRIDES_UNREADABLE_TEXT = "The box's setting overrides can't be read.";

/**
 * A settings action refused with fixed user-facing text: the connection
 * shows `message` as it is.
 */
export class SettingsActionError extends Error {}

/**
 * A gateway write that failed: `offline` for transport, a stale fence or no
 * current copy (S8), `refused` for an edge refusal, an undecodable answer or
 * a failed pre-check (G1). Callers that show S8 or G1 throw it on as it is.
 * `unanswered` marks an `offline` write that was sent and got no answer the
 * edge accepted: none by the request bound, the connection ending first, or
 * the edge's serving-cap refusal. Replace tells it apart from a write that
 * was never sent (C4, not C2); PR2's callers keep S8.
 */
export class GatewaySettingsWriteError extends Error {
  constructor(
    readonly kind: "offline" | "refused",
    readonly unanswered?: "timeout" | "ended" | "busy",
  ) {
    super(
      kind === "offline"
        ? SHARED_SETTING_OFFLINE_TEXT
        : SHARED_SETTING_REFUSED_TEXT,
    );
  }
}

/**
 * A failed save's user text: S8 and G1 exactly as they are (Task-1652 D7),
 * anything else after the caller's `prefix`.
 */
export function saveFailureText(prefix: string, err: unknown): string {
  return err instanceof GatewaySettingsWriteError
    ? err.message
    : `${prefix}: ${errorText(err)}`;
}

/** The integration sections with private storage, by registry path prefix. */
export const INTEGRATION_SECTIONS = [
  "jira",
  "confluence",
  "tempo",
  "google",
  "slack",
  "brave",
  "context7",
  "github",
  "forgejo",
] as const;
export type IntegrationSection = (typeof INTEGRATION_SECTIONS)[number];

const isIntegrationSection = (key: string): key is IntegrationSection =>
  (INTEGRATION_SECTIONS as readonly string[]).includes(key);

const sectionOf = (path: string): string => path.split(".")[0]!;

/** Shared `app.json` paths, in registry order. */
export const SHARED_APP_PATHS: readonly string[] = SETTINGS_REGISTRY.filter(
  (d) => d.scope === "shared" && !isIntegrationSection(sectionOf(d.path)),
).map((d) => d.path);

/** Each integration's shared fields (`enabled`, `defaultOwner`, …). */
export const SHARED_INTEGRATION_FIELDS: Readonly<
  Record<IntegrationSection, readonly string[]>
> = Object.fromEntries(
  INTEGRATION_SECTIONS.map((section) => [
    section,
    SETTINGS_REGISTRY.filter(
      (d) => d.scope === "shared" && sectionOf(d.path) === section,
    ).map((d) => d.path.slice(section.length + 1)),
  ]),
) as unknown as Record<IntegrationSection, readonly string[]>;

interface Entry {
  revision: number;
  value: unknown;
}

/** The mirror as resolution reads it. */
export interface GatewaySettingsView {
  capability: "unknown" | "supported" | "unsupported";
  state: "syncing" | "current" | "stale";
  namespace: string | undefined;
  userId: string | undefined;
  connectedUserId: string | undefined;
  entries: ReadonlyMap<string, Entry>;
  /** The generation serial a write fence taken now would name. */
  generation: number;
  /** When the last complete copy was taken, if one ever was. */
  receivedAt: string | undefined;
}

/** The copy a write is planned for: its echo counts only there. */
export interface GatewaySettingsFence {
  generation: number;
  namespace: string;
  userId: string;
}

/** What the client link provides; installed through `gatewaySettingsSync.ts`. */
export interface GatewaySettingsPort {
  view(): GatewaySettingsView;
  /** Called after every change of the view, in the step that made it. */
  subscribe(listener: () => void): () => void;
  /**
   * One `settings.write` of upserts: plain, or with `mode` (none required
   * then). With `fence`, sent only while the copy is still that one. Throws
   * a {@link GatewaySettingsWriteError}; resolves once the echo is in the
   * copy (`applied`) or the bounded wait gave up (`applied: false`).
   */
  write(
    upserts: { id: string; value: unknown }[],
    options?: { mode?: "initialize" | "replace"; fence?: GatewaySettingsFence },
  ): Promise<{ applied: boolean }>;
}

export const PROFILE_ID = "@profile";

let port: GatewaySettingsPort | undefined;
let installation: object | undefined;
let epoch = 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorCode = (err: unknown): string =>
  (err as NodeJS.ErrnoException | undefined)?.code ?? "error";

const log = (line: string): void => console.warn(`[gateway-settings] ${line}`);

/**
 * Installs the link's port; `changed` runs after every mirror notification,
 * once the resolution inputs are already the new ones. Answers the uninstall.
 */
export function installSettingsResolutionPort(
  next: GatewaySettingsPort,
  changed: () => void,
): () => void {
  const owner = {};
  installation = owner;
  port = next;
  epoch++;
  const unsubscribe = next.subscribe(() => {
    if (installation !== owner) return;
    epoch++;
    changed();
  });
  return () => {
    unsubscribe();
    if (installation !== owner) return;
    installation = undefined;
    port = undefined;
    epoch++;
  };
}

/**
 * Bumped whenever a resolution input changes (install, uninstall, every
 * mirror notification, every override write): caches of resolved values
 * fold it into their identity.
 */
export function resolutionEpoch(): number {
  return epoch;
}

const isProfileMetadata = (value: unknown): boolean =>
  isRecord(value) &&
  Object.keys(value).length === 1 &&
  value.initialized === true;

/** The activation gate (AC2). */
export function settingsResolutionActive(): boolean {
  if (!port) return false;
  const view = port.view();
  if (view.capability === "unsupported") return false;
  if (!isProfileMetadata(view.entries.get(PROFILE_ID)?.value)) return false;
  // Before the first publication the cached copy's user stands.
  return (
    view.connectedUserId === undefined || view.userId === view.connectedUserId
  );
}

/** A plain gateway write, through the installed port; S8 without one. */
export async function writeGatewaySettings(
  upserts: { id: string; value: unknown }[],
): Promise<void> {
  if (!port) throw new GatewaySettingsWriteError("offline");
  await port.write(upserts);
}

// ---------------------------------------------------------------------------
// The box's overrides: `DATA_DIR/settings/box-overrides.json`.

const OVERRIDES_PATH = join(DATA_DIR, "settings", "box-overrides.json");
const OVERRIDES_VERSION = 1;
const overridesFile = createPrivateJsonFile(
  OVERRIDES_PATH,
  "the box's setting overrides",
);
/** Logged once per kind of failure, until the file reads again. */
let overridesFailure: string | undefined;

function parseOverrides(text: string): Map<string, unknown> | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    !isRecord(stored) ||
    Object.keys(stored).length !== 2 ||
    stored.v !== OVERRIDES_VERSION ||
    !isRecord(stored.overrides)
  )
    return undefined;
  return new Map(Object.entries(stored.overrides));
}

/**
 * The overrides as stored, or `undefined` when the file is unreadable or
 * malformed (logged once, without content). A missing file is none.
 */
function readOverrides(): Map<string, unknown> | undefined {
  let text: string | undefined;
  try {
    text = readTextIfPresent(OVERRIDES_PATH);
  } catch (err) {
    const failure = `unreadable (${errorCode(err)})`;
    if (overridesFailure !== failure)
      log(`the box's setting overrides are ${failure}; using none`);
    overridesFailure = failure;
    return undefined;
  }
  if (text === undefined) {
    overridesFailure = undefined;
    return new Map();
  }
  const parsed = parseOverrides(text);
  if (!parsed) {
    if (overridesFailure !== "malformed")
      log("the box's setting overrides are malformed; using none");
    overridesFailure = "malformed";
    return undefined;
  }
  overridesFailure = undefined;
  return parsed;
}

/**
 * Rewrites the values of overrides that already exist; never removes one.
 * The only overrides it creates are `captured`: the leaves a save adds to a
 * unit the box already overrides in part (F008), each at the value the box
 * uses now, before `values` apply. A captured leaf replaces an entry that is
 * there but invalid, which resolution already ignores, so the whole unit ends
 * up valid on the box. A file that does not read is never rewritten.
 */
export function rewriteBoxOverrides(
  values: ReadonlyMap<string, unknown>,
  captured: ReadonlyMap<string, unknown> = new Map(),
): void {
  if (values.size === 0 && captured.size === 0) return;
  const stored = readOverrides();
  if (!stored) throw new Error(OVERRIDES_UNREADABLE_TEXT);
  for (const [path, value] of captured)
    if (!stored.has(path) || !validSharedValue(path, stored.get(path)))
      stored.set(path, value);
  for (const [path, value] of values) {
    if (!stored.has(path))
      throw new Error("Only an existing override can be rewritten.");
    stored.set(path, value);
  }
  overridesFile.write({
    v: OVERRIDES_VERSION,
    overrides: Object.fromEntries(stored),
  });
  epoch++;
}

const canonicalOverrides = (overrides: Map<string, unknown>): string =>
  JSON.stringify(
    [...overrides].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

/**
 * Creates the overrides in `set` and removes those in `remove` (Task-1652
 * PR3: the Settings page's "Only on this box" and "Use gateway value"). A
 * file that does not read is never rewritten: this refuses with its fixed
 * text instead.
 */
export function writeBoxOverrides(change: {
  set?: ReadonlyMap<string, unknown>;
  remove?: readonly string[];
}): void {
  const stored = readOverrides();
  if (!stored) throw new SettingsActionError(OVERRIDES_UNREADABLE_TEXT);
  const before = canonicalOverrides(stored);
  for (const [path, value] of change.set ?? []) stored.set(path, value);
  for (const path of change.remove ?? []) stored.delete(path);
  // Nothing to change: no file is created or rewritten.
  if (canonicalOverrides(stored) === before) return;
  overridesFile.write({
    v: OVERRIDES_VERSION,
    overrides: Object.fromEntries(stored),
  });
  epoch++;
}

/**
 * Whether this box overrides `path`: a shared path whose override entry is
 * valid. An invalid entry counts as absent here exactly as it does for
 * resolution, so a write goes where the value it changes comes from.
 */
export function boxOverridesPath(path: string): boolean {
  const overrides = readOverrides();
  return (
    isShared(path) &&
    overrides?.has(path) === true &&
    validSharedValue(path, overrides.get(path))
  );
}

// ---------------------------------------------------------------------------
// Layers.

type Source = "box" | "gateway";
interface Layer {
  source: Source;
  get(path: string): { value: unknown; revision?: number } | undefined;
}

const isShared = (path: string): boolean =>
  settingDescriptor(path)?.scope === "shared";

/** Invalid values already logged, by source, path and revision. */
const warnedInvalid = new Set<string>();

/**
 * Whether `value` may stand for shared `path`: the registry's kind and
 * bounds and, for `json`, its structure validator.
 */
export function validSharedValue(path: string, value: unknown): boolean {
  const descriptor = settingDescriptor(path);
  if (!descriptor || descriptor.scope !== "shared") return false;
  if (settingValueError(descriptor, value) !== null) return false;
  if (descriptor.value?.kind === "json") {
    const check = JSON_SETTING_VALIDATORS[path];
    if (!check || check(value) !== null) return false;
  }
  return true;
}

/**
 * The layers in resolution order. An org-defaults layer (Task-1652 D5)
 * would go between "gateway" and the code default, which is what an absent
 * value falls back to; nothing is built for it.
 */
function currentLayers(): Layer[] {
  const overrides = readOverrides() ?? new Map<string, unknown>();
  const entries = port?.view().entries ?? new Map<string, Entry>();
  return [
    {
      source: "box",
      get: (path) =>
        overrides.has(path) ? { value: overrides.get(path) } : undefined,
    },
    { source: "gateway", get: (path) => entries.get(path) },
  ];
}

/** The first valid layer value for `path`, `""` included. */
function layered(
  layers: Layer[],
  path: string,
): { value: unknown; source: Source } | undefined {
  for (const layer of layers) {
    const hit = layer.get(path);
    if (!hit) continue;
    if (validSharedValue(path, hit.value))
      return { value: hit.value, source: layer.source };
    const key = `${layer.source}:${path}:${hit.revision ?? "-"}`;
    if (!warnedInvalid.has(key)) {
      warnedInvalid.add(key);
      log(`ignoring an invalid ${layer.source} value for ${path}`);
    }
  }
  return undefined;
}

/** A layer value as the stored shape holds it: `""` on an optional leaf is absent. */
const storedForm = (path: string, value: unknown): unknown =>
  value === "" && settingDescriptor(path)?.optional
    ? undefined
    : structuredClone(value);

function deleteAt(root: Record<string, unknown>, path: string): void {
  const keys = path.split(".");
  let node: unknown = root;
  for (const key of keys.slice(0, -1)) {
    if (!isRecord(node)) return;
    node = node[key];
  }
  if (isRecord(node)) delete node[keys[keys.length - 1]!];
}

function setAt(root: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let node = root;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    node = isRecord(next) ? next : (node[key] = {});
  }
  node[keys[keys.length - 1]!] = value;
}

/**
 * `stored` with every shared app leaf taken from the layers: removed, then
 * set from override ?? gateway when one is present. Never mutates `stored`.
 */
export function overlayStoredAppSettings(
  stored: Partial<AppSettings>,
): Partial<AppSettings> {
  const out = structuredClone(stored) as Record<string, unknown>;
  const layers = currentLayers();
  for (const path of SHARED_APP_PATHS) {
    deleteAt(out, path);
    const hit = layered(layers, path);
    const value = hit && storedForm(path, hit.value);
    if (value !== undefined) setAt(out, path, value);
  }
  return out as Partial<AppSettings>;
}

/**
 * The stored app settings resolution reads: `app.json` itself while
 * inactive, the overlay while active. Throws as `readStoredAppSettings`.
 */
export function resolvedStoredAppSettings(): Partial<AppSettings> {
  const raw = readStoredAppSettings();
  return settingsResolutionActive() ? overlayStoredAppSettings(raw) : raw;
}

/**
 * An integration file's parsed content with its shared fields taken from the
 * layers (absent when none has a value), as a new object.
 */
export function overlayIntegrationFields(
  section: IntegrationSection,
  parsed: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = isRecord(parsed) ? { ...parsed } : {};
  const layers = currentLayers();
  for (const field of SHARED_INTEGRATION_FIELDS[section]) {
    const path = `${section}.${field}`;
    delete out[field];
    const hit = layered(layers, path);
    const value = hit && storedForm(path, hit.value);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/** What a module registers so snapshots can read its shared fields. */
interface IntegrationFileHooks {
  /** The raw parsed file, `undefined` when absent; throws when unreadable. */
  readParsed(): unknown;
  /** The module's normalized shared fields of a parsed file. */
  sharedOf(parsed: unknown): Record<string, unknown>;
}

const integrationFiles = new Map<IntegrationSection, IntegrationFileHooks>();

/** The registered integration files, for snapshots. */
export function integrationSettingsFiles(): ReadonlyMap<
  IntegrationSection,
  IntegrationFileHooks
> {
  return integrationFiles;
}

/**
 * An integration's private settings file (AC4, AC6). `read` serves
 * behaviour, with the shared fields resolved while active; writers use
 * `readRaw`. Every `write` while active restores each shared field from the
 * raw file (present: its raw value; absent: removed) on a separate document,
 * so the caller's object keeps its shape. A raw file that exists but does
 * not read as an object fails the write and is left as it is (F001).
 */
export function createIntegrationSettingsFile(
  section: IntegrationSection,
  path: string,
  label: string,
  sharedOf: (parsed: unknown) => Record<string, unknown>,
) {
  const file = createPrivateJsonFile(path, label);
  const readParsed = (): unknown => {
    const text = readTextIfPresent(path);
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  };
  integrationFiles.set(section, { readParsed, sharedOf });
  return {
    read<Stored, Value>(
      normalize: (value: Stored | undefined) => Value,
    ): Value {
      return file.read((parsed: Stored | undefined) =>
        normalize(
          settingsResolutionActive()
            ? (overlayIntegrationFields(section, parsed) as Stored)
            : parsed,
        ),
      );
    },
    readRaw<Stored, Value>(
      normalize: (value: Stored | undefined) => Value,
    ): Value {
      return file.read(normalize);
    },
    /** `parsed` as `read` would see it: for a module's own cache. */
    resolve<Stored, Value>(
      parsed: Stored | undefined,
      normalize: (value: Stored | undefined) => Value,
    ): Value {
      return normalize(
        settingsResolutionActive()
          ? (overlayIntegrationFields(section, parsed) as Stored)
          : parsed,
      );
    },
    write(value: unknown): void {
      if (!settingsResolutionActive() || !isRecord(value)) {
        file.write(value);
        return;
      }
      // Only an absent file means "no raw shared fields". An unreadable or
      // non-object file holds values this box cannot establish, and the
      // gateway is no backup of them: refuse rather than replace its bytes.
      let raw: unknown;
      try {
        raw = readParsed();
      } catch (err) {
        throw new Error(
          `Failed to read ${label} at ${path}: ${fileReadErrorText(err)}`,
        );
      }
      if (raw !== undefined && !isRecord(raw))
        throw new Error(
          `Failed to read ${label} at ${path}: the file is not a JSON object`,
        );
      const disk: Record<string, unknown> = { ...value };
      for (const field of SHARED_INTEGRATION_FIELDS[section]) {
        if (isRecord(raw) && Object.hasOwn(raw, field))
          disk[field] = raw[field];
        else delete disk[field];
      }
      file.write(disk);
    },
  };
}

/**
 * `next` (a whole `app.json` document) with every shared leaf restored from
 * `raw`: its raw value when present, absent otherwise (AC6).
 */
export function withRawSharedAppLeaves(
  next: Record<string, unknown>,
  raw: Partial<AppSettings>,
): Record<string, unknown> {
  // Shared values of a non-object file cannot be established (F001).
  if (!isRecord(raw))
    throw new Error(
      `Failed to read app settings at ${APP_SETTINGS_PATH}: the file is not a JSON object`,
    );
  const disk = structuredClone(next);
  for (const path of SHARED_APP_PATHS) {
    const value = valueAtPath(raw, path);
    if (value === undefined) deleteAt(disk, path);
    else setAt(disk, path, structuredClone(value));
  }
  // A section the raw file lacked and the restore emptied stays absent.
  for (const [key, value] of Object.entries(disk))
    if (
      isRecord(value) &&
      Object.keys(value).length === 0 &&
      (raw as Record<string, unknown>)[key] === undefined
    )
      delete disk[key];
  return disk;
}

/** A value setting's source among `layers`; `undefined` for any other. */
function sourceIn(
  layers: Layer[],
  path: string,
): { source: SettingValueSource; gatewayValue?: unknown } | undefined {
  const descriptor = settingDescriptor(path);
  if (
    !descriptor ||
    descriptor.access !== "value" ||
    descriptor.scope === "secret"
  )
    return undefined;
  if (descriptor.scope === "box") return { source: "box" };
  const hit = layered(layers, path);
  if (!hit) return { source: "default" };
  if (hit.source === "gateway") return { source: "gateway" };
  const gateway = layered(layers.slice(1), path);
  return gateway
    ? { source: "box", gatewayValue: structuredClone(gateway.value) }
    : { source: "box" };
}

/**
 * Where a value setting's resolved value comes from while active (AC12):
 * `gatewayValue` only for an overridden shared path with a valid gateway
 * value. `undefined` for a secret, OAuth or read-only setting.
 */
export function settingSource(
  path: string,
): { source: SettingValueSource; gatewayValue?: unknown } | undefined {
  return sourceIn(currentLayers(), path);
}

/**
 * Whether the gateway's shared settings reach the box now (PR3 AC2): `live`
 * while a supported edge's copy of the connected user is current or being
 * caught up, `unsupported` for an older edge, `offline` otherwise (the boot
 * window included). Without a port, `undefined`.
 */
export function sharedSettingsStatus(): SharedSettingsStatus | undefined {
  if (!port) return undefined;
  const view = port.view();
  const state =
    view.capability === "unsupported"
      ? "unsupported"
      : view.capability === "supported" &&
          view.state !== "stale" &&
          view.connectedUserId !== undefined &&
          view.userId === view.connectedUserId
        ? "live"
        : "offline";
  return view.receivedAt === undefined
    ? { state }
    : { state, receivedAt: view.receivedAt };
}

/**
 * What the `settings` message adds in gateway client mode (PR3 AC1, AC2):
 * nothing without a port (local mode), `sharedSettings` while one is
 * installed, and every value setting's source plus the overridden paths'
 * gateway values while resolution is active.
 */
export function sharedSettingsProjection(): {
  sharedSettings?: SharedSettingsStatus;
  settingSources?: Record<string, SettingValueSource>;
  gatewayValues?: Record<string, unknown>;
} {
  const sharedSettings = sharedSettingsStatus();
  if (!sharedSettings) return {};
  if (!settingsResolutionActive()) return { sharedSettings };
  const layers = currentLayers();
  const settingSources: Record<string, SettingValueSource> = {};
  const gatewayValues: Record<string, unknown> = {};
  for (const { path } of SETTINGS_REGISTRY) {
    const found = sourceIn(layers, path);
    if (!found) continue;
    settingSources[path] = found.source;
    if (Object.hasOwn(found, "gatewayValue"))
      gatewayValues[path] = found.gatewayValue;
  }
  return { sharedSettings, settingSources, gatewayValues };
}
