/**
 * @module settingSources
 * @purpose Gateway client mode on the Settings page (Task-1652,
 *   `docs/settings.md` "On the Settings page"): what the `settings` message
 *   says about where each value comes from, the per-box override controls'
 *   state, and the user-approved copy those surfaces show.
 * @useWhen Reading or rendering a setting's source, its override actions, the
 *   offline note or About's Replace.
 */
import type {
  MemoryLearningMode,
  ServerMessage,
  SettingValueSource,
  SharedSettingsStatus,
  WorktreeMergeStrategy,
} from "@assistant/shared";
import { settingDescriptor } from "@assistant/shared/settingsRegistry";
import { formatPropertyDate } from "./propertyDates.ts";

/**
 * The gateway projection of the last `settings` message. Every field is absent
 * on a box without a gateway; `settingSources` and `gatewayValues` are present
 * only while the box follows an initialized gateway profile.
 */
export interface SettingSourceProjection {
  sharedSettings?: SharedSettingsStatus;
  settingSources?: Readonly<Record<string, SettingValueSource>>;
  gatewayValues?: Readonly<Record<string, unknown>>;
}

/** One override control's last request: busy while unanswered, then its refusal. */
export interface SettingOverrideAction {
  requestId: string;
  busy: boolean;
  error?: string;
}

/** How About's Replace ended; `unknown` when the connection dropped first. */
export type GatewayReplaceOutcome =
  | { type: "replaced" }
  | { type: "failed"; message: string }
  | { type: "unknown" };

export const NO_SETTING_SOURCES: SettingSourceProjection = {};

/** The projection a `settings` message carries, absent fields left absent. */
export function settingSourcesOf(
  msg: Extract<ServerMessage, { type: "settings" }>,
): SettingSourceProjection {
  if (!msg.sharedSettings) return NO_SETTING_SOURCES;
  return {
    sharedSettings: msg.sharedSettings,
    ...(msg.settingSources ? { settingSources: msg.settingSources } : {}),
    ...(msg.gatewayValues ? { gatewayValues: msg.gatewayValues } : {}),
  };
}

/** The key one override unit's control is tracked by: its paths, in order. */
export function settingOverrideKey(paths: readonly string[]): string {
  return paths.join(" ");
}

/** The failure-home claim of one override control (`lib/messageArrival.ts`). */
export function settingOverrideControl(key: string): string {
  return `setting-override:${key}`;
}

/**
 * Every settings request's id starts with this (F009), so a failure that
 * comes back for it stays a settings failure, never the chat's error, even
 * after the bounded record of which control sent it is gone.
 */
export const SETTINGS_REQUEST_ID_PREFIX = "settings:";

/** Whether `requestId` names a settings request (`SETTINGS_REQUEST_ID_PREFIX`). */
export function isSettingsRequestId(requestId: string): boolean {
  return requestId.startsWith(SETTINGS_REQUEST_ID_PREFIX);
}

/** The failure-home claim of About's Replace dialog while it is open. */
export const GATEWAY_REPLACE_CONTROL = "gateway-settings-replace";

/**
 * The home of a settings request no control draws in place (F021): an
 * ordinary save, a skill toggle, an integration section, a Pause all whose
 * lifecycle has ended, or any settings request whose owner record is gone.
 * No surface claims it, so its timeout or refusal is always its toast. As a
 * control key it is judged by the claimed controls alone, so no other claim,
 * a staged first send's included, can take it.
 */
export const SETTINGS_TOAST_CONTROL = "settings-toast";

// User-approved copy (Task-1652 design brief S1-S8, S12, S14 and the PR3
// answers C1-C9). Binding verbatim: change only with the user's decision.
export const SOURCE_GATEWAY_LABEL = "Gateway"; // S1
export const SOURCE_THIS_BOX_LABEL = "This box only"; // S2
export const SOURCE_PER_BOX_LABEL = "Per box"; // S3
export const OVERRIDE_ACTION_LABEL = "Only on this box"; // S4
export const USE_GATEWAY_ACTION_LABEL = "Use gateway value"; // S5
export const REPLACE_ACTION_LABEL = "Replace gateway settings with this box's"; // S12
export const REPLACE_CONFIRM_BODY =
  "Every box connected to your gateway will use the settings saved on this box, from before it followed the gateway. Settings set only on a box stay as they are."; // S13 as reworded by C9
export const GATEWAY_TOO_OLD_TEXT =
  "Your gateway can't hold settings yet, so this box uses its own."; // S14
export const GATEWAY_SETTINGS_HEADING = "Gateway settings"; // C1
export const REPLACE_OFFLINE_TEXT =
  "Your gateway is offline, so its settings can't be replaced now. Try again when it's back."; // C2
export const REPLACE_DONE_TOAST = "Gateway settings replaced with this box's."; // C3
export const REPLACE_FAILED_TEXT =
  "Your gateway couldn't replace its settings. Try again later."; // C4
export const REPLACE_CONFIRM_LABEL = "Replace"; // C6

/** S6: the hint under an overridden row. */
export function gatewayValueHint(value: string): string {
  return `Gateway value: ${value}`;
}

/** S7: the in-place note while the gateway is offline. */
export function gatewayOfflineNote(time: string): string {
  return `Can't reach your gateway. Showing the settings it last sent (${time}). Shared settings can't be changed until it's back; settings only on this box still can.`;
}

/**
 * S7b (user decision during Task-1652 PR3 delivery): S7 when the box has no
 * time for the settings it shows, because no copy of them was saved yet.
 */
export const GATEWAY_OFFLINE_NOTE_UNTIMED =
  "Can't reach your gateway. Showing the settings it last sent. Shared settings can't be changed until it's back; settings only on this box still can.";

/** S7's `{time}`: the local date and time the last complete copy arrived. */
export function receivedAtLabel(receivedAt: string, now: number): string {
  const ms = Date.parse(receivedAt);
  return Number.isFinite(ms)
    ? formatPropertyDate({ ms, dateOnly: false }, now).label
    : receivedAt;
}

/** A model a slot picker can name, as `ModelSelect` shows it. */
interface NamedModel {
  provider: string;
  id: string;
  name: string;
}

/** Memory's learning-mode picker options, as it labels them. */
export const MEMORY_LEARNING_MODE_LABELS: Readonly<
  Record<MemoryLearningMode, string>
> = {
  off: "Off",
  adaptive: "Adaptive",
  "every-turn": "Every turn — experimental",
};

/** Worktrees' default merge strategy picker options, as it labels them. */
export const MERGE_STRATEGY_LABELS: Readonly<
  Record<WorktreeMergeStrategy, string>
> = {
  squash: "Squash — one commit on the base branch",
  merge: "Merge commit — keep individual commits",
  rebase: "Rebase + fast-forward — linear history",
};

/** Start review's persona picker options, as it labels them. */
export const REVIEW_PERSONA_LABELS: Readonly<
  Record<"developer" | "workshop", string>
> = {
  developer: "Developer",
  workshop: "Workshop",
};

/**
 * The enum rows whose picker labels its options (C8, F011). Every other
 * enum row's picker shows the raw value: the voice picker lists each voice
 * by its name, and a slot's thinking level is never a row of its own.
 */
const ENUM_OPTION_LABELS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "memory.learningMode": MEMORY_LEARNING_MODE_LABELS,
  "worktrees.defaultMergeStrategy": MERGE_STRATEGY_LABELS,
  "pullRequestReview.agentType": REVIEW_PERSONA_LABELS,
};

/**
 * S6's `{value}` for one row (C8): booleans "On"/"Off", an enum option by
 * the label its own picker shows, numbers and strings as they are, an empty
 * or absent optional value "None", and a model slot as its model's name.
 * `json` rows get no hint at all (`undefined`), and neither does a row whose
 * gateway value is absent.
 */
export function gatewayValueText(
  paths: readonly string[],
  gatewayValues: Readonly<Record<string, unknown>>,
  models: readonly NamedModel[] = [],
): string | undefined {
  const first = paths[0];
  if (first === undefined) return undefined;
  if (paths.length > 1) {
    // Only a model slot is a multi-path row with a hint; the model list
    // (`models.hidden` with `models.order`) is `json`.
    if (!first.endsWith(".provider")) return undefined;
    const slot = first.slice(0, first.lastIndexOf("."));
    const modelId = gatewayValues[`${slot}.modelId`];
    if (typeof modelId !== "string") return undefined;
    if (modelId === "") return "None";
    const provider = gatewayValues[`${slot}.provider`];
    return (
      models.find(
        (model) =>
          model.id === modelId &&
          (typeof provider !== "string" || model.provider === provider),
      )?.name ?? modelId
    );
  }
  if (!Object.hasOwn(gatewayValues, first)) return undefined;
  const spec = settingDescriptor(first)?.value;
  if (!spec || spec.kind === "json") return undefined;
  const value = gatewayValues[first];
  if (value === undefined || value === null || value === "") return "None";
  if (spec.kind === "boolean") return value === true ? "On" : "Off";
  if (typeof value === "string" && spec.kind === "enum") {
    const labels = ENUM_OPTION_LABELS[first];
    return labels && Object.hasOwn(labels, value) ? labels[value] : value;
  }
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  return undefined;
}
