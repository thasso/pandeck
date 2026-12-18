/**
 * Approved peer runtimes ([Task-595](pa://task/595)).
 *
 * The user's authority in one small list: each row fixes the provider, model
 * and thinking level, with either an exact account pin or Automatic account
 * selection, that an agent may start WITHOUT another approval card.
 * Deliberately no roles, projects or budgets —
 * the coordinating agent describes the role in its own prompt, and everything
 * it may choose from is here.
 *
 * A row that cannot run right now is kept and explained rather than repaired or
 * hidden: the alternative is an agent silently landing on a runtime nobody
 * approved. Cost and the optional selection description are user-owned and are
 * exposed to coordinating agents; only model family is inferred.
 */
import { Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Item } from "@/components/ui/item";
import { IconButton } from "./common/IconButton.tsx";
import { EmptyBox } from "./common/load.tsx";
import {
  isPeerRuntimeRelativeCost,
  isThinkingLevel,
  MAX_PEER_RUNTIME_DESCRIPTION_CHARS,
  MAX_PEER_SPAWN_RUNTIMES,
  MAX_SESSION_PEER_PROMPT_MAX_HOPS,
  MAX_SESSION_PEER_PROMPT_REMINDER_LIMIT,
  MIN_SESSION_PEER_PROMPT_MAX_HOPS,
  MIN_SESSION_PEER_PROMPT_REMINDER_LIMIT,
  PEER_RUNTIME_RELATIVE_COSTS,
  peerRuntimeFamilyOf,
  peerRuntimeUnavailableReason,
  type AccountModelOption,
  type AppSettings,
  type PeerRuntimeRelativeCost,
  type PeerSpawnRuntime,
  type SettingsWrite,
} from "@assistant/shared";
import {
  AgentModelFields,
  applyModelSlotChange,
  type ModelSlotChange,
} from "./AgentModelFields.tsx";
import {
  isAutomaticModelOption,
  type SlotModelOption,
} from "../lib/credentialProfiles.ts";
import { SettingSourceAdornment } from "./SettingSourceAdornment.tsx";

/** The fields a row edit other than its model writes, one at a time. */
type PeerRuntimeMetadataPatch = Partial<
  Pick<PeerSpawnRuntime, "name" | "relativeCost" | "description" | "enabled">
>;

/**
 * The row write for a model change: provider, model, account pin (`""` for
 * Automatic) and thinking level together, exactly as
 * {@link applyModelSlotChange} leaves them on `row`.
 */
function peerModelTuple(
  row: PeerSpawnRuntime,
  change: ModelSlotChange,
): Pick<
  PeerSpawnRuntime,
  "provider" | "modelId" | "credentialProfileId" | "thinkingLevel"
> {
  const next = applyModelSlotChange(row, change);
  return {
    provider: next.provider,
    modelId: next.modelId,
    credentialProfileId: next.credentialProfileId ?? "",
    thinkingLevel: next.thinkingLevel,
  };
}

/** Ids are generated here and never reused: an agent addresses a row by id. */
function newRuntimeId(): string {
  const random =
    globalThis.crypto?.randomUUID?.().slice(0, 8) ??
    Math.random().toString(36).slice(2, 10);
  return `pr_${random}`;
}

const COST_LABEL: Record<PeerRuntimeRelativeCost, string> = {
  low: "Lower cost",
  medium: "Mid cost",
  high: "Higher cost",
  unknown: "Cost unknown",
};

export function PeerRuntimesSettingsSection({
  models,
  settings,
  onWrite,
}: {
  models: SlotModelOption[];
  settings: AppSettings;
  /**
   * Every save: the peer-prompt limits each as its own leaf, and the roster
   * one row by id (Task-1661), so a stale copy never restores another
   * window's row.
   */
  onWrite: (writes: SettingsWrite[]) => void;
}) {
  const rows = settings.peerSpawnRuntimes;
  // A new row is appended, so on a roster of any size it lands below the fold
  // while the button stays put: the click reads as doing nothing, and the user
  // clicks again. The row that has to show itself is named here and revealed
  // once, by the row itself, when it mounts.
  const [addedId, setAddedId] = useState<string | null>(null);
  const clearAdded = useCallback(() => setAddedId(null), []);
  // With no model to name, the row would be added with an empty `modelId` and
  // the server's normalizer drops it on the way in — the same click that
  // leaves nothing behind, one layer down. The button says why instead.
  const firstAvailable = models.find(
    (model) => isAutomaticModelOption(model) || !model.accountDisabled,
  );
  const noModels = firstAvailable === undefined;

  /** One row write: a complete row, some of its fields, or null to remove. */
  const saveRow = (id: string, value: Partial<PeerSpawnRuntime> | null) =>
    onWrite([{ path: "peerSpawnRuntimes", key: id, value }]);

  const addRuntime = () => {
    const first = firstAvailable;
    const id = newRuntimeId();
    setAddedId(id);
    saveRow(id, {
      id,
      relativeCost: "unknown",
      ...(first && !isAutomaticModelOption(first)
        ? { credentialProfileId: first.credentialProfileId }
        : {}),
      provider: first?.provider ?? "",
      modelId: first?.id ?? "",
      thinkingLevel: "medium",
      enabled: true,
    });
  };

  // One metadata field per edit: a stale window never reverts another field.
  const updateRuntime = (id: string, patch: PeerRuntimeMetadataPatch) =>
    saveRow(id, patch);

  // The authorization tuple travels whole (Task-1661 D1): the account choice
  // replaced, and the level the picker gave, else the one this window shows,
  // verbatim even when this build does not know it. So a model change never
  // pairs the new model with a level this window did not show.
  const updateModel = (id: string, change: ModelSlotChange) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (row) saveRow(id, peerModelTuple(row, change));
  };

  const removeRuntime = (id: string) => saveRow(id, null);

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-sm font-semibold">Peer sessions</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Control how agents coordinate with ordinary peer sessions and which
        runtimes they may start without asking you first.
      </p>

      <Card className="mt-6">
        <CardContent>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="peer-prompt-hops">
                Maximum uninterrupted peer-prompt hops
              </FieldLabel>
              <Input
                id="peer-prompt-hops"
                type="number"
                min={MIN_SESSION_PEER_PROMPT_MAX_HOPS}
                max={MAX_SESSION_PEER_PROMPT_MAX_HOPS}
                step={1}
                value={settings.sessionPeerPromptMaxHops}
                onChange={(event) => {
                  const value = event.target.valueAsNumber;
                  if (!Number.isFinite(value)) return;
                  onWrite([{ path: "sessionPeerPromptMaxHops", value }]);
                }}
              />
              <FieldDescription>
                A causal agent-to-agent conversation is blocked after this many
                sends without you in the loop. Your next prompt closes the
                chain. Choose a value from {MIN_SESSION_PEER_PROMPT_MAX_HOPS} to{" "}
                {MAX_SESSION_PEER_PROMPT_MAX_HOPS}; changes apply to the next
                peer send, including an existing conversation.
              </FieldDescription>
              <SettingSourceAdornment paths={["sessionPeerPromptMaxHops"]} />
            </Field>
            <Field>
              <FieldLabel htmlFor="peer-prompt-reminders">
                Reminders per unanswered peer request
              </FieldLabel>
              <Input
                id="peer-prompt-reminders"
                type="number"
                min={MIN_SESSION_PEER_PROMPT_REMINDER_LIMIT}
                max={MAX_SESSION_PEER_PROMPT_REMINDER_LIMIT}
                step={1}
                value={settings.sessionPeerPromptReminderLimit}
                onChange={(event) => {
                  const value = event.target.valueAsNumber;
                  if (!Number.isFinite(value)) return;
                  onWrite([{ path: "sessionPeerPromptReminderLimit", value }]);
                }}
              />
              <FieldDescription>
                A session that goes idle with a request it has not answered is
                reminded of it, up to this many times; after that the session's
                inbox card shows who still awaits a reply. Choose a value from{" "}
                {MIN_SESSION_PEER_PROMPT_REMINDER_LIMIT} to{" "}
                {MAX_SESSION_PEER_PROMPT_REMINDER_LIMIT}.
              </FieldDescription>
              <SettingSourceAdornment
                paths={["sessionPeerPromptReminderLimit"]}
              />
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      <p className="mt-6 text-sm text-muted-foreground">
        Approving a runtime permits paid sessions on exactly that provider,
        model and thinking level. Automatic chooses an enabled account that
        offers them; choosing an account pins it with no fallback. Anything else
        still comes to you as an approval card. Spawned sessions appear in your
        sidebar, where you can read, re-prompt or take over any of them.
      </p>

      <Card className="mt-4">
        <CardContent>
          <div className="mb-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">Approved runtimes</div>
              <div className="mt-0.5 text-sm text-muted-foreground">
                Two thinking levels for one model are two rows. Cost and the
                description help agents choose; changes apply to the next
                session an agent starts and never change a running one.
              </div>
              <div className="mt-2">
                <SettingSourceAdornment paths={["peerSpawnRuntimes"]} />
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={addRuntime}
              disabled={noModels || rows.length >= MAX_PEER_SPAWN_RUNTIMES}
            >
              <Plus />
              Add runtime
            </Button>
          </div>

          {noModels ? (
            <Alert variant="warning" role="note" className="mb-3">
              <AlertDescription>
                No account offers a model right now, so there is nothing to
                approve. Enable an account under Models &amp; providers first.
              </AlertDescription>
            </Alert>
          ) : null}

          {rows.length === 0 ? (
            <EmptyBox>
              No approved runtimes. Agents must ask you to approve every batch.
            </EmptyBox>
          ) : (
            <ul className="space-y-3">
              {rows.map((row) => (
                <RuntimeRow
                  key={row.id}
                  row={row}
                  models={models}
                  justAdded={row.id === addedId}
                  onRevealed={clearAdded}
                  onChange={updateRuntime}
                  onModelChange={updateModel}
                  onRemove={removeRuntime}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function RuntimeRow({
  row,
  models,
  justAdded,
  onRevealed,
  onChange,
  onModelChange,
  onRemove,
}: {
  row: PeerSpawnRuntime;
  models: SlotModelOption[];
  justAdded: boolean;
  onRevealed: () => void;
  onChange: (id: string, patch: PeerRuntimeMetadataPatch) => void;
  onModelChange: (id: string, change: ModelSlotChange) => void;
  onRemove: (id: string) => void;
}) {
  const fieldId = useId();
  const family = peerRuntimeFamilyOf(row.provider, row.modelId);
  const unavailable = peerRuntimeUnavailableReason(
    row,
    models.filter(
      (model): model is AccountModelOption => !isAutomaticModelOption(model),
    ),
  );
  const nameRef = useRef<HTMLInputElement>(null);
  const revealedRef = useRef(false);
  // Only the row the user just added moves the page, and only once: scrolling
  // on any other render would fight a user who has scrolled away. The ref, not
  // `onRevealed`, is what makes it once — StrictMode replays mount effects
  // before the queued state change lands, so the flag alone would scroll twice
  // in development. The name field is both the proof the row exists and the
  // first thing to fill in, so it takes focus — after the scroll, which
  // `preventScroll` keeps from being undone by the browser's own focus jump.
  useEffect(() => {
    if (!justAdded || revealedRef.current) return;
    revealedRef.current = true;
    const node = nameRef.current;
    node?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    node?.focus({ preventScroll: true });
    onRevealed();
  }, [justAdded, onRevealed]);
  return (
    <Item render={<li />} variant="outline" className="flex-col items-stretch">
      <div className="flex items-start justify-between gap-2">
        <Field className="min-w-0 flex-1">
          <FieldLabel htmlFor={`${fieldId}-name`}>Name</FieldLabel>
          <Input
            id={`${fieldId}-name`}
            ref={nameRef}
            type="text"
            value={row.name ?? ""}
            onChange={(event) => onChange(row.id, { name: event.target.value })}
            placeholder={`${row.modelId || "model"} · ${row.thinkingLevel} thinking`}
          />
        </Field>
        <IconButton
          onClick={() => onRemove(row.id)}
          label={`Remove runtime ${row.name?.trim() || row.modelId}`}
          title="Remove runtime"
          className="mt-6"
        >
          <Trash2 />
        </IconButton>
      </div>

      <div className="mt-3">
        <AgentModelFields
          models={models}
          provider={row.provider}
          modelId={row.modelId}
          // A stored level this build cannot run is kept as-is by settings —
          // repairing it would authorize a runtime nobody picked. `exact` is
          // what makes the picker honest about it: a level outside the
          // vocabulary OR outside this model's ladder shows as no selection
          // rather than as its nearest neighbour, and changing the model alone
          // writes no level. The reason line below explains the state; picking
          // a level here is the repair.
          thinkingLevel={
            isThinkingLevel(row.thinkingLevel) ? row.thinkingLevel : undefined
          }
          thinkingPlaceholder="Pick a level"
          thinkingSelection="exact"
          credentialProfileId={row.credentialProfileId}
          modelLabel="Account and model"
          // No fallback here: an unusable account makes the row unavailable
          // rather than moving it to the automatic one, so the slot notice
          // promising that move would be a lie. The row's own reason line
          // below says what really happens.
          accountFallback={false}
          allowAutomatic
          onChange={(next) => onModelChange(row.id, next)}
        />
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${fieldId}-cost`}>Cost</FieldLabel>
          <NativeSelect
            id={`${fieldId}-cost`}
            value={row.relativeCost}
            onChange={(event) => {
              const relativeCost = event.target.value;
              if (isPeerRuntimeRelativeCost(relativeCost))
                onChange(row.id, { relativeCost });
            }}
            className="w-full"
          >
            {PEER_RUNTIME_RELATIVE_COSTS.map((cost) => (
              <option key={cost} value={cost}>
                {COST_LABEL[cost]}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field orientation="horizontal" className="self-end">
          <FieldLabel htmlFor={`${fieldId}-enabled`}>Enabled</FieldLabel>
          <Switch
            id={`${fieldId}-enabled`}
            checked={row.enabled}
            onCheckedChange={(enabled) => onChange(row.id, { enabled })}
          />
        </Field>
      </div>

      <Field className="mt-3">
        <FieldLabel htmlFor={`${fieldId}-description`}>Description</FieldLabel>
        <Input
          id={`${fieldId}-description`}
          type="text"
          value={row.description ?? ""}
          onChange={(event) =>
            onChange(row.id, { description: event.target.value })
          }
          maxLength={MAX_PEER_RUNTIME_DESCRIPTION_CHARS}
          placeholder="For example: Fast fixer for focused TypeScript changes; use a different-family reviewer."
        />
        <FieldDescription>
          Shown to agents as your hint for when to select this runtime. Family:{" "}
          {family}.
        </FieldDescription>
      </Field>

      {row.enabled && unavailable ? (
        <Alert variant="warning" role="note" className="mt-2">
          <AlertDescription>
            Unavailable: {unavailable} Agents cannot use this row until you
            repair or remove it; it never moves to another runtime.
          </AlertDescription>
        </Alert>
      ) : null}
    </Item>
  );
}
