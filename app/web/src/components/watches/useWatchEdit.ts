import { useState } from "react";
import type { WatchDetail } from "@assistant/shared/watches";
import {
  EMPTY_WATCH_EDIT,
  editWatchField,
  reconcileWatchEdit,
  watchBaseline,
  watchChanges,
  watchEditSent,
  type WatchSaveOutcome,
} from "../../lib/watchEdit.ts";
import type { WatchDraft, WatchPatch } from "../../lib/watches.ts";

const ALL: (keyof WatchDraft)[] = ["name", "prompt", "frequency", "expiry"];
const PROMPT_AND_RUN: (keyof WatchDraft)[] = ["prompt", "frequency"];

/**
 * One Watch's settings edit on its detail page (`docs/watches.md`, Managing
 * Watches; the model is `lib/watchEdit.ts`). The model is reconciled with the
 * detail read and the form's own write during render, so no frame shows a
 * half-applied answer.
 *
 * Locked fields (`ended`: all; `owed`: prompt and run) always show the saved
 * value; an unsaved change to them is kept aside, never sent, and reported in
 * `heldBack` so the page can say so.
 */
export function useWatchEdit(
  loaded: WatchDetail | null | undefined,
  mutation: WatchSaveOutcome | undefined,
  lock: { ended: boolean; owed: boolean },
) {
  const [stored, setStored] = useState(EMPTY_WATCH_EDIT);
  const model = reconcileWatchEdit(stored, loaded, mutation);
  if (model !== stored) setStored(model);

  const baseline = watchBaseline(model, loaded);
  const unconfirmedRequestId =
    mutation?.unconfirmed && mutation.requestId === model.sent?.requestId
      ? mutation.requestId
      : undefined;
  const changes = baseline ? watchChanges(model, baseline) : {};
  const editing = Object.keys(changes).length > 0;
  const locked = lock.ended ? ALL : lock.owed ? PROMPT_AND_RUN : [];
  const sendable: WatchPatch = {};
  const held: WatchPatch = {};
  for (const field of Object.keys(changes) as (keyof WatchDraft)[])
    Object.assign(locked.includes(field) ? held : sendable, {
      [field]: changes[field],
    });
  const values: WatchDraft | undefined = baseline && { ...baseline.values };
  if (values)
    for (const field of ALL) {
      const typed = model.draft[field];
      if (typed !== undefined && !locked.includes(field))
        Object.assign(values, { [field]: typed });
    }

  return {
    /** What the fields show: the user's input over the saved settings. */
    values,
    baseline,
    unconfirmedRequestId,
    /** The version an update now has to name. */
    version: editing ? model.version : baseline?.version,
    /** Changed fields that may be saved now. */
    sendable,
    /** Unsaved changes to locked fields, kept but not sent. */
    heldBack: lock.ended ? {} : held,
    /** Any unsaved change, sendable or held back. */
    dirty: editing && !lock.ended,
    /** The changes were made against a version someone else has replaced. */
    changedElsewhere:
      editing &&
      !model.sent &&
      baseline !== undefined &&
      baseline.version > model.version,
    setField<K extends keyof WatchDraft>(field: K, value: WatchDraft[K]) {
      if (!baseline) return;
      setStored((current) =>
        editWatchField(
          reconcileWatchEdit(current, loaded, mutation),
          baseline,
          field,
          value,
        ),
      );
    },
    /** Record a save just sent, with exactly the fields it sent. */
    sent(requestId: string, fields: WatchPatch) {
      if (!baseline) return;
      setStored((current) =>
        watchEditSent(
          reconcileWatchEdit(current, loaded, mutation),
          baseline,
          requestId,
          fields,
        ),
      );
    },
    /** Resolve an unconfirmed save against the version the user just reviewed. */
    keepDraft() {
      if (!baseline || !unconfirmedRequestId) return;
      setStored((current) =>
        current.sent?.requestId === unconfirmedRequestId
          ? { ...current, version: baseline.version, sent: null }
          : current,
      );
    },
    discard() {
      setStored((current) => ({ ...current, draft: {}, sent: null }));
    },
  };
}
