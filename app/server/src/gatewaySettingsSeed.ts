/**
 * The box's own shared values, as the gateway profile's seed (Task-1652 PR3
 * AC5; `docs/settings.md` "Gateway client mode: shared settings"). One
 * builder serves the automatic `initialize` and About's Replace.
 *
 * It reads only raw sources, never a resolved gateway value or an override:
 *
 * - `app.json` through the strict reader: missing is `{}`, a present object
 *   is itself, a present `null`, array or primitive is unreadable, and so is
 *   unreadable or malformed text.
 * - Each integration file through its module's registered `readParsed()`:
 *   missing is the module's defaults; a throw, or a present value that is not
 *   an object, is unreadable. A module that registered no hooks is
 *   unreadable too.
 *
 * Every candidate is the leaf as local mode reads it (`appSectionsFromStored`
 * / `sharedOf`). A leaf is left out when it is undefined, invalid
 * (`validSharedValue`; logged once per path, never with its value) or equal
 * to its default, unless leaving it out would change what the box resolves
 * once the seed is its profile: then it is kept, so the seed is faithful.
 * No account-pin rule runs: the account mirror can still be empty, and a
 * pinned slot is seeded as stored. A seed never holds a secret: only
 * `shared` paths, all `access: "value"`.
 */
import type { AppSettings } from "@assistant/shared";
import {
  settingDescriptor,
  valueAtPath,
} from "@assistant/shared/settingsRegistry";
import { readStoredAppSettingsDocument } from "./appSettingsFile.ts";
import {
  INTEGRATION_SECTIONS,
  SHARED_APP_PATHS,
  SHARED_INTEGRATION_FIELDS,
  integrationSettingsFiles,
  validSharedValue,
} from "./gatewaySettingsResolution.ts";
import { appSectionsFromStored } from "./settings.ts";

const log = (line: string): void => console.warn(`[gateway-settings] ${line}`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with sorted object keys: equal values, equal text. */
export function canonical(value: unknown): string {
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

/** One shared leaf as this box stores it. */
interface SeedLeaf {
  /** As local mode reads it; `undefined` for an absent optional leaf. */
  value: unknown;
  /** Whether `value` may be uploaded. */
  valid: boolean;
}

export type LocalSharedSeed =
  | {
      kind: "ok";
      /** What the gateway profile gets. */
      upserts: { id: string; value: unknown }[];
      /** Every shared path's local leaf, uploaded or not. */
      leaves: ReadonlyMap<string, SeedLeaf>;
    }
  /** `reason` names the file and a code, never a value. */
  | { kind: "unreadable"; reason: string };

/** Paths whose invalid local value was already logged. */
const warnedInvalid = new Set<string>();

function leafOf(path: string, value: unknown): SeedLeaf {
  const valid = value !== undefined && validSharedValue(path, value);
  if (value !== undefined && !valid && !warnedInvalid.has(path)) {
    warnedInvalid.add(path);
    log(`not seeding an invalid local value for ${path}`);
  }
  return { value, valid };
}

/** A seed value as a profile holds it: `""` on an absent optional leaf. */
function storedForm(path: string, value: unknown): unknown {
  return value === "" && settingDescriptor(path)?.optional ? undefined : value;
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

function deleteAt(root: Record<string, unknown>, path: string): void {
  const keys = path.split(".");
  let node: unknown = root;
  for (const key of keys.slice(0, -1)) {
    if (!isRecord(node)) return;
    node = node[key];
  }
  if (isRecord(node)) delete node[keys[keys.length - 1]!];
}

/**
 * The paths of `leaves` to upload: each valid leaf unlike its default, then
 * every valid leaf whose absence `resolve` shows would change it.
 */
function chosen(
  leaves: Map<string, SeedLeaf>,
  defaults: (path: string) => unknown,
  resolve: (seeded: ReadonlyMap<string, unknown>) => (path: string) => unknown,
): Set<string> {
  const upload = new Set<string>();
  for (const [path, leaf] of leaves)
    if (leaf.valid && canonical(leaf.value) !== canonical(defaults(path)))
      upload.add(path);
  // A leaf may normalize differently next to other leaves than alone: keep
  // adding until what the box would resolve is what it stores.
  for (let round = 0; round < leaves.size; round++) {
    const seeded = new Map<string, unknown>();
    for (const path of upload) seeded.set(path, leaves.get(path)!.value);
    const resolved = resolve(seeded);
    let added = false;
    for (const [path, leaf] of leaves)
      if (
        leaf.valid &&
        !upload.has(path) &&
        canonical(resolved(path)) !== canonical(leaf.value)
      ) {
        upload.add(path);
        added = true;
      }
    if (!added) break;
  }
  return upload;
}

/** The shared app leaves of `app.json`, or why it cannot be read. */
function appLeaves():
  { leaves: Map<string, SeedLeaf>; upload: Set<string> } | string {
  let document: ReturnType<typeof readStoredAppSettingsDocument>;
  try {
    document = readStoredAppSettingsDocument();
  } catch {
    return "app.json is unreadable or malformed";
  }
  if (document.present && !isRecord(document.value))
    return "app.json is not a JSON object";
  const raw = (document.present ? document.value : {}) as Partial<AppSettings>;
  const local = appSectionsFromStored(raw, false);
  const defaults = appSectionsFromStored({}, false);
  const leaves = new Map<string, SeedLeaf>();
  for (const path of SHARED_APP_PATHS)
    leaves.set(path, leafOf(path, valueAtPath(local, path)));
  const upload = chosen(
    leaves,
    (path) => valueAtPath(defaults, path),
    (seeded) => {
      // What resolution would overlay on this `app.json` from the seed.
      const overlaid = structuredClone(raw) as Record<string, unknown>;
      for (const path of SHARED_APP_PATHS) {
        deleteAt(overlaid, path);
        const value = seeded.has(path)
          ? storedForm(path, seeded.get(path))
          : undefined;
        if (value !== undefined) setAt(overlaid, path, structuredClone(value));
      }
      const sections = appSectionsFromStored(
        overlaid as Partial<AppSettings>,
        false,
      );
      return (path) => valueAtPath(sections, path);
    },
  );
  return { leaves, upload };
}

/** One integration's shared leaves, or why its file cannot be read. */
function integrationLeaves(
  section: (typeof INTEGRATION_SECTIONS)[number],
): { leaves: Map<string, SeedLeaf>; upload: Set<string> } | string {
  const hooks = integrationSettingsFiles().get(section);
  if (!hooks) return `${section} settings are not registered`;
  let parsed: unknown;
  try {
    parsed = hooks.readParsed();
  } catch {
    return `${section}.json is unreadable or malformed`;
  }
  if (parsed !== undefined && !isRecord(parsed))
    return `${section}.json is not a JSON object`;
  let local: Record<string, unknown>;
  let defaults: Record<string, unknown>;
  try {
    local = hooks.sharedOf(parsed);
    defaults = hooks.sharedOf(undefined);
  } catch {
    return `${section}.json is unreadable or malformed`;
  }
  const leaves = new Map<string, SeedLeaf>();
  for (const field of SHARED_INTEGRATION_FIELDS[section]) {
    const path = `${section}.${field}`;
    leaves.set(path, leafOf(path, local[field]));
  }
  const fieldOf = (path: string): string => path.slice(section.length + 1);
  const upload = chosen(
    leaves,
    (path) => defaults[fieldOf(path)],
    (seeded) => {
      // Resolution overlays only the shared fields onto nothing.
      const overlaid: Record<string, unknown> = {};
      for (const [path, value] of seeded) {
        const stored = storedForm(path, value);
        if (stored !== undefined) overlaid[fieldOf(path)] = stored;
      }
      const resolved = hooks.sharedOf(overlaid);
      return (path) => resolved[fieldOf(path)];
    },
  );
  return { leaves, upload };
}

/**
 * The seed (AC5): every shared leaf of this box's raw files, and the upserts
 * a profile needs to resolve them as local mode does. `unreadable` when any
 * source cannot be established; nothing is uploaded then.
 */
export function localSharedSeed(): LocalSharedSeed {
  const parts = [
    appLeaves(),
    ...INTEGRATION_SECTIONS.map((section) => integrationLeaves(section)),
  ];
  const leaves = new Map<string, SeedLeaf>();
  const upserts: { id: string; value: unknown }[] = [];
  for (const part of parts) {
    if (typeof part === "string") return { kind: "unreadable", reason: part };
    for (const [path, leaf] of part.leaves) {
      leaves.set(path, leaf);
      if (part.upload.has(path))
        upserts.push({ id: path, value: structuredClone(leaf.value) });
    }
  }
  return { kind: "ok", upserts, leaves };
}

/**
 * What a plain write must send so a profile seeded from `before` holds
 * `after` (the confirmed initialize's follow-up, AC6): each valid leaf that
 * differs, a reset one as its default, an absent optional one as `""`.
 */
export function seedChanges(
  before: Extract<LocalSharedSeed, { kind: "ok" }>,
  after: Extract<LocalSharedSeed, { kind: "ok" }>,
): { id: string; value: unknown }[] {
  const changes: { id: string; value: unknown }[] = [];
  for (const [path, leaf] of after.leaves) {
    const was = before.leaves.get(path);
    if (was && canonical(was.value) === canonical(leaf.value)) continue;
    const value =
      leaf.value === undefined && settingDescriptor(path)?.optional
        ? ""
        : leaf.value;
    if (value === undefined || !validSharedValue(path, value)) continue;
    changes.push({ id: path, value: structuredClone(value) });
  }
  return changes;
}
