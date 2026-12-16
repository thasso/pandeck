/**
 * Each gateway user's non-secret Pandeck settings profile (Task-1652 PR1),
 * served to a box over gateway client 1.19 as state-change events
 * (`docs/state-sync.md`). One profile per user, stored as `"default"`.
 *
 * The profile is a set of revisioned entries keyed by setting path, plus the
 * reserved metadata entry `@profile` (`{initialized: true}`), present once
 * the profile is initialized. Values are opaque JSON: the edge never reads
 * them, only bounds and compares them. A user's revision counter is
 * persisted; {@link SettingsProfiles.apply} is the one seam that bumps it,
 * once per batch that touches something, stamps every touched id with it,
 * writes the file before memory changes, and returns exactly the touched
 * events the listener pushes. Revisions compare only within one store
 * `namespace` (a random id persisted in the document) and one user.
 *
 * `settingsProfiles.json` in `stateDir`, 0600, written whole through the
 * private atomic writer: `{v: 1, storeId, users: [{userId, profile:
 * "default", revision, entries: [{id, revision, value}]}]}`. A missing file
 * is an empty store; opening it creates the `storeId` and persists it then.
 * Unlike `toolExposure.ts`, parsing is strict: any read failure, invalid
 * JSON, another version or any malformed or duplicate record makes the whole
 * store unavailable until restart, the file untouched, so an unreadable
 * profile never looks empty or uninitialized. Logs carry no path, value or
 * user content.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import { StateWriteError, isOwnerId } from "./state.ts";

/** The reserved metadata id; no setting path can equal it. */
export const SETTINGS_PROFILE_ID = "@profile";
const PATH_RE = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*){0,4}$/;
/** One value's canonical JSON, in UTF-8 bytes. */
export const SETTINGS_VALUE_MAX_BYTES = 64 * 1024;
/**
 * Nesting of one value's arrays and objects. Settings values are shallow;
 * the bound keeps every value serializable inside any answer or frame.
 */
export const SETTINGS_VALUE_MAX_DEPTH = 32;
/** Live setting paths per profile, `@profile` not counted. */
export const SETTINGS_ENTRIES_MAX = 512;
/** A profile's serialized entries (`@profile` included) after a write. */
const SETTINGS_PROFILE_MAX_BYTES = 1024 * 1024;
/** Events per `settings.write`, and ids per `settings.items`. */
export const SETTINGS_BATCH_MAX = 512;

const VERSION = 1;
const FILE_NAME = "settingsProfiles.json";
const PROFILE_NAME = "default";
const STORE_ID_RE = /^[0-9a-f]{32}$/;

export type SettingsEvent =
  | { kind: "upsert"; id: string; revision: number; value: unknown }
  | { kind: "delete"; id: string; revision: number };

/** What a client writes: no revision, which the edge stamps. */
export type SettingsWriteEvent =
  | { kind: "upsert"; id: string; value: unknown }
  | { kind: "delete"; id: string };

/** Absent: a plain write. */
export type SettingsWriteMode = "initialize" | "replace";

export type SettingsRefusal =
  | "settings_unavailable"
  | "already_initialized"
  | "not_initialized"
  | "settings_too_large";

type Refused = { ok: false; code: SettingsRefusal };

export interface SettingsProfiles {
  /** Every live entry as an upsert, `@profile` included when initialized. */
  snapshot(
    userId: string,
  ): { ok: true; namespace: string; events: SettingsEvent[] } | Refused;
  /** Every live entry's `{id, revision}`. */
  digest(userId: string):
    | {
        ok: true;
        namespace: string;
        entries: { id: string; revision: number }[];
      }
    | Refused;
  /** Upserts for the ids that exist; an unknown id is omitted. */
  items(
    userId: string,
    ids: readonly string[],
  ): { ok: true; namespace: string; events: SettingsEvent[] } | Refused;
  /**
   * The one write seam. Returns the touched events (none when nothing
   * changed, and then nothing is written). A failed file write throws
   * `StateWriteError` with a fixed message and changes nothing.
   */
  apply(
    userId: string,
    events: readonly SettingsWriteEvent[],
    mode?: SettingsWriteMode,
  ): { ok: true; namespace: string; touched: SettingsEvent[] } | Refused;
}

export function isSettingPath(value: unknown): value is string {
  return typeof value === "string" && PATH_RE.test(value);
}

/** A setting path or `@profile`: what an event or `settings.items` names. */
export function isSettingId(value: unknown): value is string {
  return value === SETTINGS_PROFILE_ID || isSettingPath(value);
}

/** A store's `namespace`: its persisted random id. */
export function isSettingsNamespace(value: unknown): value is string {
  return typeof value === "string" && STORE_ID_RE.test(value);
}

export function isRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value);
  return (
    own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

/** Whether no array or object nests deeper than the bound, iteratively. */
function withinDepth(value: unknown): boolean {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [item, depth] = next;
    if (typeof item === "number" && !Number.isFinite(item)) return false;
    if (typeof item !== "object" || item === null) continue;
    if (depth > SETTINGS_VALUE_MAX_DEPTH) return false;
    for (const child of Array.isArray(item)
      ? item
      : Object.values(item as Record<string, unknown>))
      pending.push([child, depth + 1]);
  }
  return true;
}

/** JSON with every object's keys sorted: equal values, equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/**
 * A value's canonical text when it is JSON within the depth and size
 * bounds, else undefined.
 */
export function boundedSettingsValue(value: unknown): string | undefined {
  if (value === undefined || !withinDepth(value)) return undefined;
  const canonical = canonicalJson(value);
  return Buffer.byteLength(canonical) <= SETTINGS_VALUE_MAX_BYTES
    ? canonical
    : undefined;
}

/** `@profile`'s one value, `{initialized: true}`. */
export function isProfileMetadata(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["initialized"]) &&
    value.initialized === true
  );
}

const PROFILE_METADATA = { initialized: true } as const;
const PROFILE_METADATA_TEXT = canonicalJson(PROFILE_METADATA);

interface Entry {
  revision: number;
  value: unknown;
  canonical: string;
}

interface UserProfile {
  revision: number;
  /** Insertion-ordered: `@profile` and paths alike. */
  entries: Map<string, Entry>;
}

interface Store {
  storeId: string;
  users: Map<string, UserProfile>;
}

function entriesOf(
  profile: UserProfile,
): { id: string; revision: number; value: unknown }[] {
  return [...profile.entries].map(([id, { revision, value }]) => ({
    id,
    revision,
    value,
  }));
}

function profileWithinBounds(profile: UserProfile): boolean {
  let paths = 0;
  for (const id of profile.entries.keys())
    if (id !== SETTINGS_PROFILE_ID) paths++;
  return (
    paths <= SETTINGS_ENTRIES_MAX &&
    Buffer.byteLength(JSON.stringify(entriesOf(profile))) <=
      SETTINGS_PROFILE_MAX_BYTES
  );
}

function documentOf(store: Store): object {
  return {
    v: VERSION,
    storeId: store.storeId,
    users: [...store.users].map(([userId, profile]) => ({
      userId,
      profile: PROFILE_NAME,
      revision: profile.revision,
      entries: entriesOf(profile),
    })),
  };
}

/** One stored user, or undefined when anything about it is malformed. */
function parseUser(
  stored: unknown,
): { userId: string; profile: UserProfile } | undefined {
  if (
    !isRecord(stored) ||
    !hasExactKeys(stored, ["userId", "profile", "revision", "entries"]) ||
    !isOwnerId(stored.userId) ||
    stored.profile !== PROFILE_NAME ||
    !isRevision(stored.revision) ||
    !Array.isArray(stored.entries)
  )
    return undefined;
  const revision = stored.revision;
  const entries = new Map<string, Entry>();
  for (const item of stored.entries as unknown[]) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "revision", "value"]) ||
      !isSettingId(item.id) ||
      entries.has(item.id) ||
      !isRevision(item.revision) ||
      item.revision > revision ||
      (item.id === SETTINGS_PROFILE_ID && !isProfileMetadata(item.value))
    )
      return undefined;
    const canonical = boundedSettingsValue(item.value);
    if (canonical === undefined) return undefined;
    entries.set(item.id, {
      revision: item.revision,
      value: item.value,
      canonical,
    });
  }
  const profile = { revision, entries };
  return profileWithinBounds(profile)
    ? { userId: stored.userId, profile }
    : undefined;
}

/** The whole document, or undefined when any part of it is malformed. */
function parseDocument(stored: unknown): Store | undefined {
  if (
    !isRecord(stored) ||
    !hasExactKeys(stored, ["v", "storeId", "users"]) ||
    stored.v !== VERSION ||
    !isSettingsNamespace(stored.storeId) ||
    !Array.isArray(stored.users)
  )
    return undefined;
  const users = new Map<string, UserProfile>();
  for (const item of stored.users as unknown[]) {
    const user = parseUser(item);
    if (!user || users.has(user.userId)) return undefined;
    users.set(user.userId, user.profile);
  }
  return { storeId: stored.storeId, users };
}

/** Opens `stateDir`'s settings profiles; never throws. */
export function openSettingsProfiles(
  stateDir: string,
  log: (line: string) => void,
): SettingsProfiles {
  const file = createPrivateJsonFile(
    join(stateDir, FILE_NAME),
    "gateway settings profiles",
    { privateDirectory: "enforce" },
  );
  let store: Store | undefined;
  try {
    const loaded = file.read<unknown, Store | null | undefined>((stored) =>
      stored === undefined ? null : parseDocument(stored),
    );
    if (loaded === undefined) {
      log(`${FILE_NAME} unreadable; settings unavailable until restart`);
    } else if (loaded === null) {
      const fresh: Store = {
        storeId: randomBytes(16).toString("hex"),
        users: new Map(),
      };
      try {
        file.write(documentOf(fresh));
        store = fresh;
      } catch {
        log(`${FILE_NAME} could not be created; settings unavailable`);
      }
    } else {
      store = loaded;
    }
  } catch {
    // The read error names the path; the line names only the file.
    log(`${FILE_NAME} unreadable; settings unavailable until restart`);
  }

  const unavailable: Refused = { ok: false, code: "settings_unavailable" };
  const refused = (code: SettingsRefusal): Refused => ({ ok: false, code });
  const upsertOf = (id: string, entry: Entry): SettingsEvent => ({
    kind: "upsert",
    id,
    revision: entry.revision,
    value: entry.value,
  });

  return {
    snapshot(userId) {
      if (!store) return unavailable;
      const profile = store.users.get(userId);
      return {
        ok: true,
        namespace: store.storeId,
        events: profile
          ? [...profile.entries].map(([id, entry]) => upsertOf(id, entry))
          : [],
      };
    },
    digest(userId) {
      if (!store) return unavailable;
      const profile = store.users.get(userId);
      return {
        ok: true,
        namespace: store.storeId,
        entries: profile
          ? [...profile.entries].map(([id, { revision }]) => ({ id, revision }))
          : [],
      };
    },
    items(userId, ids) {
      if (!store) return unavailable;
      const profile = store.users.get(userId);
      const events: SettingsEvent[] = [];
      for (const id of ids) {
        const entry = profile?.entries.get(id);
        if (entry) events.push(upsertOf(id, entry));
      }
      return { ok: true, namespace: store.storeId, events };
    },
    apply(userId, events, mode) {
      if (!store) return unavailable;
      const current = store.users.get(userId);
      const initialized = current?.entries.has(SETTINGS_PROFILE_ID) ?? false;
      if (mode === "initialize" && initialized)
        return refused("already_initialized");
      if (mode === undefined && !initialized) return refused("not_initialized");
      const revision = (current?.revision ?? 0) + 1;
      const entries = new Map(current?.entries);
      const touched: SettingsEvent[] = [];
      const upsert = (id: string, value: unknown, canonical: string) => {
        if (entries.get(id)?.canonical === canonical) return;
        const entry = { revision, value, canonical };
        entries.set(id, entry);
        touched.push(upsertOf(id, entry));
      };
      const remove = (id: string) => {
        if (!entries.delete(id)) return;
        touched.push({ kind: "delete", id, revision });
      };
      if (mode !== undefined)
        upsert(SETTINGS_PROFILE_ID, PROFILE_METADATA, PROFILE_METADATA_TEXT);
      const named = new Set<string>();
      for (const event of events) {
        // `decodeSettingsWrite` refuses these as `invalid_params` first.
        if (
          !isSettingPath(event.id) ||
          named.has(event.id) ||
          (mode === "replace" && event.kind === "delete")
        )
          throw new Error("A settings write event is malformed.");
        named.add(event.id);
        if (event.kind === "delete") {
          remove(event.id);
          continue;
        }
        const canonical = boundedSettingsValue(event.value);
        if (canonical === undefined) return refused("settings_too_large");
        upsert(event.id, event.value, canonical);
      }
      if (mode === "replace")
        for (const id of [...entries.keys()])
          if (id !== SETTINGS_PROFILE_ID && !named.has(id)) remove(id);
      if (touched.length === 0)
        return { ok: true, namespace: store.storeId, touched };
      if (!Number.isSafeInteger(revision)) return refused("settings_too_large");
      const profile: UserProfile = { revision, entries };
      if (!profileWithinBounds(profile)) return refused("settings_too_large");
      const users = new Map(store.users).set(userId, profile);
      const next: Store = { storeId: store.storeId, users };
      try {
        file.write(documentOf(next));
      } catch {
        throw new StateWriteError(`The gateway could not write ${FILE_NAME}.`);
      }
      store = next;
      return { ok: true, namespace: store.storeId, touched };
    },
  };
}
