/**
 * @widget SettingSourceAdornment
 * @purpose Gateway client mode (Task-1652, `docs/settings.md` "On the Settings
 *   page"): under one writable setting, where its value comes from — the
 *   gateway, this box only, or a per-box setting — with "Only on this box" or
 *   "Use gateway value" for a shared one and, once overridden, the gateway's
 *   own value. A model slot is one unit: one adornment for its four leaves.
 * @useWhen Every row rendering a `shared` or `box` value setting, generic or
 *   hand-built, passes its registry path(s). It renders nothing without a
 *   `SettingSourceContext` (local mode, or a box not following a gateway
 *   profile), so a row never needs to ask.
 */
import { createContext, useContext, useEffect } from "react";
import { settingDescriptor } from "@assistant/shared/settingsRegistry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorNote } from "./common/load.tsx";
import { useNow } from "../hooks/useNow.ts";
import {
  OVERRIDE_ACTION_LABEL,
  SOURCE_GATEWAY_LABEL,
  SOURCE_PER_BOX_LABEL,
  SOURCE_THIS_BOX_LABEL,
  USE_GATEWAY_ACTION_LABEL,
  GATEWAY_OFFLINE_NOTE_UNTIMED,
  gatewayOfflineNote,
  gatewayValueHint,
  gatewayValueText,
  receivedAtLabel,
  settingOverrideControl,
  settingOverrideKey,
  type SettingOverrideAction,
  type SettingSourceProjection,
} from "../lib/settingSources.ts";
import type { SettingValueSource } from "@assistant/shared";

export interface SettingSourceContextValue {
  sources: Readonly<Record<string, SettingValueSource>>;
  gatewayValues: Readonly<Record<string, unknown>>;
  actions: Readonly<Record<string, SettingOverrideAction>>;
  onOverride: (paths: string[]) => void;
  onUseGateway: (paths: string[]) => void;
  /**
   * State that a control drawing its own refusal is on screen
   * (`lib/messageArrival.ts`); the returned function withdraws the claim.
   */
  claim: (control: string) => () => void;
}

/** Present only while the box follows a gateway profile (`settingSources`). */
export const SettingSourceContext =
  createContext<SettingSourceContextValue | null>(null);

/** The context value for `projection`, or null when there is nothing to show. */
export function settingSourceContextValue(
  projection: SettingSourceProjection,
  rest: Omit<SettingSourceContextValue, "sources" | "gatewayValues">,
): SettingSourceContextValue | null {
  if (!projection.settingSources) return null;
  return {
    sources: projection.settingSources,
    gatewayValues: projection.gatewayValues ?? {},
    ...rest,
  };
}

/** A model the slot picker names, so S6 can show it the same way. */
interface NamedModel {
  provider: string;
  id: string;
  name: string;
}

export function SettingSourceAdornment({
  paths,
  models,
}: {
  /** The row's registry path, or a model slot's four leaves. */
  paths: readonly string[];
  /** A slot's picker options, so its gateway model reads as the picker does. */
  models?: readonly NamedModel[];
}) {
  const context = useContext(SettingSourceContext);
  const key = settingOverrideKey(paths);
  const scope = settingDescriptor(paths[0] ?? "")?.scope;
  const shared = context !== null && scope === "shared";
  const claim = context?.claim;
  useEffect(() => {
    if (!shared || !claim) return undefined;
    return claim(settingOverrideControl(key));
  }, [shared, claim, key]);
  if (!context || (scope !== "shared" && scope !== "box")) return null;
  const sources = paths.map((path) => context.sources[path]);
  if (sources.some((source) => source === undefined)) return null;
  const overridden = scope === "shared" && sources.includes("box");
  const label =
    scope === "box"
      ? SOURCE_PER_BOX_LABEL
      : overridden
        ? SOURCE_THIS_BOX_LABEL
        : SOURCE_GATEWAY_LABEL;
  const action = context.actions[key];
  const hint = overridden
    ? gatewayValueText(paths, context.gatewayValues, models)
    : undefined;
  return (
    <div
      className="flex flex-col gap-1"
      data-setting-path={paths.join(" ")}
      data-setting-source={overridden ? "box" : sources[0]}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={overridden ? "secondary" : "outline"}>{label}</Badge>
        {scope === "shared" && (
          <Button
            variant="link"
            size="xs"
            className="px-0"
            busy={action?.busy ?? false}
            onClick={() =>
              overridden
                ? context.onUseGateway([...paths])
                : context.onOverride([...paths])
            }
          >
            {overridden ? USE_GATEWAY_ACTION_LABEL : OVERRIDE_ACTION_LABEL}
          </Button>
        )}
      </div>
      {hint !== undefined && (
        <FieldDescription>{gatewayValueHint(hint)}</FieldDescription>
      )}
      {action?.error && <ErrorNote message={action.error} />}
    </div>
  );
}

/**
 * S7, in place at the top of the page's content (never a banner,
 * `docs/messaging.md`): the gateway is unreachable and the shared values shown
 * are the last it sent. Only while the box follows a gateway profile; S7b
 * when no copy was saved yet, so there is no time to name.
 */
export function GatewayOfflineNote({
  projection,
}: {
  projection: SettingSourceProjection;
}) {
  const receivedAt = projection.sharedSettings?.receivedAt;
  if (
    projection.sharedSettings?.state !== "offline" ||
    !projection.settingSources
  )
    return null;
  return receivedAt === undefined ? (
    <OfflineNoteFrame>{GATEWAY_OFFLINE_NOTE_UNTIMED}</OfflineNoteFrame>
  ) : (
    <OfflineNote receivedAt={receivedAt} />
  );
}

function OfflineNote({ receivedAt }: { receivedAt: string }) {
  // "Today 09:00" becomes "Yesterday 09:00" without a new message.
  const now = useNow(60_000);
  return (
    <OfflineNoteFrame>
      {gatewayOfflineNote(receivedAtLabel(receivedAt, now))}
    </OfflineNoteFrame>
  );
}

function OfflineNoteFrame({ children }: { children: string }) {
  return (
    <div className="mx-auto max-w-2xl px-6 pt-6">
      <Alert role="note">
        <AlertDescription>{children}</AlertDescription>
      </Alert>
    </div>
  );
}
