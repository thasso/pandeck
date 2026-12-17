import type { WatchDetail } from "@assistant/shared/watches";
import { isPending, type LoadState } from "./loadState.ts";
import { watchSettings, type WatchDraft, type WatchPatch } from "./watches.ts";

/**
 * A Watch's edit form as data (`docs/watches.md`, Managing Watches). Kept
 * apart from React so every ordering of reads, acknowledgements and typing is
 * a plain function of its inputs.
 *
 * - The BASELINE is the saved settings with the version they belong to: the
 *   detail read, or, while that read lags, what this form's own applied saves
 *   made of the baseline each was sent against. It is never a mix of versions.
 * - The DRAFT is the user's raw input per field they touched, whitespace and
 *   all. A field is a change when it differs from the baseline once the
 *   server's normalization is applied; only changes are dirty or sent.
 * - A save in flight remembers exactly what it sent and against which
 *   baseline. When it applies, a field left as sent drops out; a field changed
 *   since, even back to its old value, stays as the user's next change.
 */
export interface WatchBaseline {
  version: number;
  values: WatchDraft;
}

export interface WatchEditModel {
  draft: WatchPatch;
  /** The baseline version the draft's changes were made against. */
  version: number;
  /** Retained through an unconfirmed outcome until an answer or user review. */
  sent: {
    requestId: string;
    /** The version the update named. */
    version: number;
    patch: WatchPatch;
    base: WatchBaseline;
  } | null;
  /** Settings this form's applied saves produced, ahead of the detail read. */
  acked: WatchBaseline | null;
  /** The baseline the draft was last reconciled against. */
  seen: WatchBaseline | null;
}

/** The outcome of one Watch write, as `useAssistant` records it. */
export interface WatchSaveOutcome {
  requestId: string;
  load: LoadState<true>;
  savedVersion?: number;
  /** The transport stopped waiting without an answer, not a server refusal. */
  unconfirmed?: true;
}

export const EMPTY_WATCH_EDIT: WatchEditModel = {
  draft: {},
  version: 0,
  sent: null,
  acked: null,
  seen: null,
};

const FIELDS: readonly (keyof WatchDraft)[] = [
  "name",
  "prompt",
  "frequency",
  "expiry",
];

/** A value as the server stores it (`watchCommands.ts`). */
function normalized<K extends keyof WatchDraft>(
  field: K,
  value: WatchDraft[K],
): WatchDraft[K] {
  if (field === "name")
    return value.replace(/\s+/g, " ").trim() as WatchDraft[K];
  if (field === "prompt") return value.trim() as WatchDraft[K];
  return value;
}

function sameWatchSetting<K extends keyof WatchDraft>(
  field: K,
  a: WatchDraft[K],
  b: WatchDraft[K],
): boolean {
  return normalized(field, a) === normalized(field, b);
}

function entries(patch: WatchPatch) {
  return FIELDS.flatMap((field) =>
    patch[field] === undefined ? [] : [[field, patch[field]] as const],
  );
}

/** The saved settings the form edits against, or none before a read. */
export function watchBaseline(
  model: WatchEditModel,
  loaded: WatchDetail | null | undefined,
): WatchBaseline | undefined {
  if (!loaded) return undefined;
  if (model.acked && model.acked.version > loaded.version) return model.acked;
  return { version: loaded.version, values: watchSettings(loaded) };
}

/** The draft's fields that differ from the baseline. */
export function watchChanges(
  model: WatchEditModel,
  baseline: WatchBaseline,
): WatchPatch {
  const changes: WatchPatch = {};
  for (const [field, value] of entries(model.draft))
    if (!sameWatchSetting(field, value, baseline.values[field]))
      Object.assign(changes, { [field]: value });
  return changes;
}

/**
 * The draft once the baseline moves from `old` to `now`. A touched field that
 * was no change against `old` drops out only where `now` holds something
 * else: kept, it would read as reverting that newer value. Elsewhere it stays,
 * so text being typed keeps its whitespace. `keep` fields always stay.
 */
function rebased(
  draft: WatchPatch,
  old: WatchBaseline,
  now: WatchBaseline,
  keep: (field: keyof WatchDraft) => boolean,
): WatchPatch {
  const next: WatchPatch = {};
  for (const [field, value] of entries(draft))
    if (
      keep(field) ||
      !sameWatchSetting(field, value, old.values[field]) ||
      sameWatchSetting(field, old.values[field], now.values[field])
    )
      Object.assign(next, { [field]: value });
  return next;
}

/**
 * Bring the model up to date with the detail read and the form's own write.
 * Returns the same object when nothing changed, so a render may call it.
 */
export function reconcileWatchEdit(
  model: WatchEditModel,
  loaded: WatchDetail | null | undefined,
  mutation: WatchSaveOutcome | undefined,
): WatchEditModel {
  let next = model;
  let settled: WatchPatch | null = null;
  const sent = model.sent;
  if (
    sent &&
    mutation?.requestId === sent.requestId &&
    !isPending(mutation.load) &&
    !mutation.unconfirmed
  ) {
    if (mutation.load.status === "ready") {
      const saved = mutation.savedVersion;
      const acked =
        saved !== undefined && sent.base.version === sent.version
          ? {
              version: saved,
              values: {
                ...sent.base.values,
                ...Object.fromEntries(
                  entries(sent.patch).map(([field, value]) => [
                    field,
                    normalized(field, value),
                  ]),
                ),
              },
            }
          : model.acked;
      // A field left as sent is saved now; one changed since is the user's.
      const draft = { ...model.draft };
      for (const [field, value] of entries(sent.patch))
        if (draft[field] === value) delete draft[field];
      settled = sent.patch;
      next = {
        ...model,
        draft,
        version:
          saved !== undefined && model.version === sent.version
            ? saved
            : model.version,
        sent: null,
        acked,
      };
    } else {
      // A refusal keeps every change as the user left it. A sent field they
      // put back to its value before the save is no change, as if the save
      // had never gone out: a newer version read meanwhile replaces it, as it
      // would have had the read come after the refusal.
      const draft = { ...model.draft };
      const seen = model.seen;
      for (const [field, value] of entries(model.draft))
        if (
          field in sent.patch &&
          seen &&
          sameWatchSetting(field, value, sent.base.values[field]) &&
          !sameWatchSetting(field, sent.base.values[field], seen.values[field])
        )
          delete draft[field];
      next = { ...model, draft, sent: null };
    }
  }
  if (next.acked && loaded && loaded.version >= next.acked.version)
    next = { ...next, acked: null };
  const base = watchBaseline(next, loaded);
  if (base && next.seen?.version !== base.version) {
    const old = next.seen;
    // A read alone can't resolve the fields a pending or unconfirmed save sent.
    const own = next.sent?.patch ?? settled;
    next = {
      ...next,
      draft: old
        ? rebased(next.draft, old, base, (field) =>
            own ? field in own : false,
          )
        : next.draft,
      seen: base,
    };
  }
  return next;
}

/** The user typed or picked `value`. */
export function editWatchField<K extends keyof WatchDraft>(
  model: WatchEditModel,
  baseline: WatchBaseline,
  field: K,
  value: WatchDraft[K],
): WatchEditModel {
  const editing = Object.keys(watchChanges(model, baseline)).length > 0;
  return {
    ...model,
    draft: { ...model.draft, [field]: value },
    version: editing || model.sent ? model.version : baseline.version,
  };
}

/** A save of `patch` just went out, naming `model.version`. */
export function watchEditSent(
  model: WatchEditModel,
  baseline: WatchBaseline,
  requestId: string,
  patch: WatchPatch,
): WatchEditModel {
  return {
    ...model,
    sent: { requestId, version: model.version, patch, base: baseline },
  };
}
