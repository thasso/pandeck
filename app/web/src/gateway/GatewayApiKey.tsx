/**
 * The signed-in user's Context7 or Brave Search API key on the gateway page
 * (Task-1609), shown only where the gateway offers the service (its status
 * route answers; `null` otherwise). The key is typed into a password field
 * that is emptied as soon as it is sent and never filled again; no answer
 * carries it, so it is never shown. A stored key reads as its date, with a
 * fixed text for why it is not used. Check asks the service once and its
 * answer stays on the row until the key changes; Replace opens the same
 * field; Remove asks first. One change runs at a time.
 */
import { useCallback, useRef, useState, type SyntheticEvent } from "react";
import {
  GATEWAY_UI_API_KEY_MAX_CHARS,
  type GatewayUiApiKey,
  type GatewayUiApiKeyProblem,
  type GatewayUiError,
} from "@assistant/shared/gatewayUi";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import { EmptyBox, ErrorNote } from "../components/common/load.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import type { LoadState } from "../lib/loadState.ts";
import { GatewayApiError, type GatewayApiKeyService } from "./gatewayApi.ts";
import { GatewayRow } from "./GatewayRow.tsx";
import { vaultWriteUnknownText } from "./vaultWriteText.ts";

export interface GatewayApiKeyProps {
  service: GatewayApiKeyService;
  /** `null`: this gateway does not offer the service. */
  status: LoadState<GatewayUiApiKey | null>;
  /** Stores the key; the answer never holds it. */
  set: (key: string) => Promise<GatewayUiApiKey>;
  check: () => Promise<GatewayUiApiKey>;
  clear: () => Promise<void>;
}

/** What the card says about each service. */
const SERVICES: Record<
  GatewayApiKeyService,
  {
    name: string;
    purpose: string;
    where: string;
    revoke: string;
  }
> = {
  context7: {
    name: "Context7",
    purpose:
      "Your Context7 API key lets Pandeck's documentation tools search Context7 through this gateway. The gateway sends it to context7.com only.",
    where:
      "Create one in the Context7 dashboard. Context7 checks it before the gateway keeps it, and it is never shown again.",
    revoke: "The key stays valid at Context7 until you delete it there.",
  },
  brave: {
    name: "Brave Search",
    purpose:
      "Your Brave Search API key lets Pandeck's web search run through this gateway. The gateway sends it to api.search.brave.com only.",
    where:
      "Create one in the Brave Search API dashboard. Brave checks it with one search before the gateway keeps it, and it is never shown again.",
    revoke: "The key stays valid at Brave until you delete it there.",
  },
  tempo: {
    name: "Tempo",
    purpose:
      "Your Tempo API token lets Pandeck's Tempo tools read and write your worklogs through this gateway. The gateway sends it to api.tempo.io only.",
    where:
      "Create one in Tempo under Settings → API integration, with the scopes to view and manage worklogs and to view accounts. Tempo checks it before the gateway keeps it, and it is never shown again.",
    revoke: "The token stays valid at Tempo until you revoke it there.",
  },
};

/** Fixed text per reason a stored key is not used. */
function problemText(name: string, problem: GatewayUiApiKeyProblem): string {
  return problem === "rejected"
    ? `${name} no longer accepts this key. Replace it with a new one, or remove it.`
    : "The gateway can no longer read this key, so it is not used. Replace it.";
}

/** Fixed text per set, check or remove refusal; nothing else is shown. */
function refusalTexts(
  name: string,
): Partial<Record<GatewayUiError["error"], string>> {
  const notAKey = `That is not a ${name} API key. Paste the key as ${name} showed it.`;
  return {
    integration_invalid: notAKey,
    bad_request: notAKey,
    integration_rejected: `${name} did not accept this key. Check it and try again.`,
    integration_unreachable: `${name} could not be reached. Try again.`,
    vault_locked:
      "The gateway's vault is locked. Ask its operator to unlock it.",
    vault_unavailable: "The gateway's vault did not answer. Try again.",
    vault_unsealed: `This gateway's vault does not seal credentials, so it keeps no ${name} key. Ask its operator.`,
    integration_busy: `Another change to your ${name} key is still running. Try again.`,
    integration_not_configured: `This gateway no longer offers ${name}. Reload the page.`,
    signed_out: "Your session ended. Reload the page and sign in again.",
  };
}

/** The local date, `YYYY-MM-DD`. */
function dateOf(epochMs: number): string {
  const at = new Date(epochMs);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/**
 * The plain status, with the last Check's problem while both name the same
 * stored key and the plain status has no problem of its own. A plain load
 * never asks the service, so only a Check finds `rejected`.
 */
function withCheck(
  status: GatewayUiApiKey,
  checked: GatewayUiApiKey | null,
): GatewayUiApiKey {
  if (
    !checked?.problem ||
    status.problem !== undefined ||
    !status.configured ||
    status.addedAt !== checked.addedAt
  )
    return status;
  return { ...status, problem: checked.problem };
}

export function GatewayApiKey({
  service,
  status,
  set,
  check,
  clear,
}: GatewayApiKeyProps) {
  const { name, purpose, where, revoke } = SERVICES[service];
  const [key, setKey] = useState("");
  /** Replace opened the field over a stored key. */
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<"set" | "check" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [checked, setChecked] = useState<GatewayUiApiKey | null>(null);
  /** The change in flight, set before any re-render can disable a control. */
  const running = useRef(false);

  const run = useCallback(
    <T,>(
      kind: "set" | "check" | "clear",
      call: () => Promise<T>,
      fallback: string,
      onError: (message: string) => void,
      onDone?: (answer: T) => void,
    ) => {
      if (running.current) return;
      running.current = true;
      setBusy(kind);
      setError(null);
      setChecked(null);
      call().then(
        (answer) => {
          running.current = false;
          setBusy(null);
          onDone?.(answer);
        },
        (err: unknown) => {
          running.current = false;
          setBusy(null);
          const code = err instanceof GatewayApiError ? err.code : undefined;
          const unknownWrite =
            kind === "check" ? undefined : vaultWriteUnknownText(err);
          onError(
            unknownWrite ?? ((code && refusalTexts(name)[code]) || fallback),
          );
        },
      );
    },
    [name],
  );

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = key.trim();
    // Out of the field before it is sent, whatever the answer.
    setKey("");
    if (!typed) return;
    run(
      "set",
      () => set(typed),
      "The key could not be added. Try again.",
      setError,
      () => setReplacing(false),
    );
  };

  // Refreshing or a failed refresh keeps what is on screen.
  const plain =
    status.status === "idle" || status.status === "loading"
      ? undefined
      : status.data;
  if (status.status !== "error" && !plain) return null;

  const current = plain ? withCheck(plain, checked) : undefined;
  const stored = current?.configured === true ? current : undefined;
  const showForm = current && (!stored || replacing);
  const fieldId = `gateway-${service}-key`;

  return (
    <section
      aria-label={name}
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        {name}
      </h2>
      {current ? (
        <p className="text-sm text-muted-foreground">{purpose}</p>
      ) : null}
      {status.status === "error" ? (
        <ErrorNote
          message={
            refusalTexts(name)[status.error as GatewayUiError["error"]] ??
            `The ${name} key could not be loaded. Reload the page to try again.`
          }
        />
      ) : null}
      {stored ? (
        <div role="list">
          <GatewayRow
            title={`${name} API key`}
            subtitle={
              <>
                {stored.addedAt ? `Added ${dateOf(stored.addedAt)}` : null}
                {stored.problem ? (
                  <span className="block">
                    {problemText(name, stored.problem)}
                  </span>
                ) : null}
              </>
            }
            status={
              stored.problem ? (
                <Badge variant="warning">Not used</Badge>
              ) : (
                <Badge variant="success">Stored</Badge>
              )
            }
            menuLabel={`More actions for the ${name} key`}
            menu={[
              {
                id: "check",
                label: "Check",
                icon: <RefreshCw />,
                disabled: busy !== null,
                onSelect: () =>
                  run(
                    "check",
                    check,
                    "The key could not be checked. Try again.",
                    setError,
                    setChecked,
                  ),
              },
              {
                id: "replace",
                label: "Replace",
                icon: <KeyRound />,
                disabled: busy !== null,
                onSelect: () => {
                  setError(null);
                  setReplacing(true);
                },
              },
              {
                id: "remove",
                label: "Remove",
                icon: <Trash2 />,
                destructive: true,
                disabled: busy !== null,
                onSelect: () => {
                  setRemoveError(null);
                  setRemoving(true);
                },
              },
            ]}
          />
        </div>
      ) : null}
      {current && !stored ? <EmptyBox>No {name} key yet.</EmptyBox> : null}
      {busy === "check" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking the key with {name}…
        </p>
      ) : null}
      {error ? <ErrorNote message={error} /> : null}
      {showForm ? (
        <form
          aria-label={stored ? "Replace the key" : "Add a key"}
          className="flex flex-col gap-2"
          onSubmit={submit}
        >
          <Field>
            <FieldLabel htmlFor={fieldId}>
              {stored ? "New API key" : "API key"}
            </FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                id={fieldId}
                type="password"
                value={key}
                maxLength={GATEWAY_UI_API_KEY_MAX_CHARS}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setKey(event.target.value)}
              />
              <Button
                type="submit"
                variant="outline"
                busy={busy === "set"}
                disabled={busy !== null}
              >
                {stored ? "Replace" : "Add"}
              </Button>
              {stored ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => {
                    setKey("");
                    setReplacing(false);
                  }}
                >
                  Cancel
                </Button>
              ) : null}
            </div>
            <FieldDescription>{where}</FieldDescription>
          </Field>
        </form>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={`Remove the ${name} key?`}
          body={`The gateway deletes its copy of the key, and Pandeck can no longer use ${name} through it. ${revoke}`}
          confirmLabel="Remove"
          danger
          busy={busy === "clear"}
          error={removeError}
          onConfirm={() =>
            run(
              "clear",
              clear,
              "The key could not be removed. Try again.",
              setRemoveError,
              () => setRemoving(false),
            )
          }
          onCancel={() => setRemoving(false)}
        />
      ) : null}
    </section>
  );
}
