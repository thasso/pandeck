/**
 * @module watches
 * @purpose The pure reads behind the Watch surfaces (`docs/watches.md`): the
 *   control key a write is tracked under, the labels the inspector, page and
 *   detail share, the Current/Ended filter, the header chip's set and the
 *   edit form's changed fields.
 * @intent Framework-free, so the three surfaces say the same thing and the
 *   rules are tested without a DOM.
 */
import {
  watchEnded,
  type WatchCommand,
  type WatchDelivery,
  type WatchDetail,
  type WatchEdit,
  type WatchSummary,
} from "@assistant/shared/watches";

/** The key a write's pending, failed and settled state is tracked under. */
export function watchControlKey(command: WatchCommand): string {
  if (command.kind === "create") return `create:${command.sessionId}`;
  if (command.kind === "update") return `edit:${command.id}`;
  return command.id;
}

export const WATCH_STATE_LABEL: Record<WatchSummary["state"], string> = {
  active: "Active",
  paused: "Paused",
  completed: "Completed",
  expired: "Expired",
};

export const WATCH_DELIVERY_LABEL: Record<WatchDelivery["state"], string> = {
  pending: "Waiting to prompt the session",
  delivering: "Turn in progress",
  delivered: "Turn completed",
  interrupted: "Delivery interrupted",
  failed: "Turn did not complete",
  uncertain: "Admission uncertain",
  expired: "Expired before delivery",
};

export const WATCH_FREQUENCY_LABEL: Record<WatchSummary["frequency"], string> =
  {
    once: "On the first match",
    continuous: "On new matches",
  };

const stamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatWatchTime(ms: number): string {
  return stamp.format(ms);
}

export function watchCheckedLabel(watch: WatchSummary): string {
  return watch.lastCheckedAtMs === undefined
    ? "Not checked yet"
    : `Checked ${formatWatchTime(watch.lastCheckedAtMs)}`;
}

/** Something the user should look at: a failing check or a stuck delivery. */
export function watchNeedsAttention(watch: WatchSummary): boolean {
  if (watchEnded(watch)) return false;
  const delivery = watch.delivery?.state;
  return (
    Boolean(watch.checkError) ||
    delivery === "failed" ||
    delivery === "uncertain" ||
    (delivery === "pending" && Boolean(watch.delivery?.detail))
  );
}

export type WatchFilter = "current" | "ended";

/** The page's rows: Current (active and paused) or Ended, attention first. */
export function visibleWatches(
  watches: readonly WatchSummary[],
  filter: WatchFilter,
): WatchSummary[] {
  return watches
    .filter((watch) => watchEnded(watch) === (filter === "ended"))
    .sort(
      (a, b) =>
        Number(watchNeedsAttention(b)) - Number(watchNeedsAttention(a)) ||
        a.name.localeCompare(b.name),
    );
}

/** The active Watches of one session, for its header chip. */
export function activeWatchesForSession(
  watches: readonly WatchSummary[],
  sessionId: string,
): WatchSummary[] {
  return watches.filter(
    (watch) => watch.sessionId === sessionId && watch.state === "active",
  );
}

export interface WatchDraft {
  name: string;
  prompt: string;
  frequency: WatchSummary["frequency"];
  /** `datetime-local` text in the browser's zone; empty for none. */
  expiry: string;
}

/** The fields a form changed, each as the user entered it. */
export type WatchPatch = Partial<WatchDraft>;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** An instant as a `datetime-local` value in the browser's zone. */
export function localDateTimeValue(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The saved settings as of one detail read. Never mixed with the summary:
 * that may be older or newer than the version an edit has to name.
 */
export function watchSettings(detail: WatchDetail): WatchDraft {
  return {
    name: detail.name,
    prompt: detail.prompt,
    frequency: detail.frequency,
    expiry:
      detail.expiresAtMs === undefined
        ? ""
        : localDateTimeValue(detail.expiresAtMs),
  };
}

/** The update a patch asks for. */
export function watchEditOf(patch: WatchPatch): WatchEdit {
  const edit: WatchEdit = {};
  if (patch.name !== undefined) edit.name = patch.name;
  if (patch.prompt !== undefined) edit.prompt = patch.prompt;
  if (patch.frequency !== undefined) edit.frequency = patch.frequency;
  if (patch.expiry !== undefined)
    edit.expiresAtMs = patch.expiry ? new Date(patch.expiry).getTime() : null;
  return edit;
}
