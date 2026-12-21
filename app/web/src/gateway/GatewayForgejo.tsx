/**
 * The signed-in user's Forgejo access token on the gateway page (Task-1607),
 * shown only where the gateway names a Forgejo instance (its status route
 * answers; `null` otherwise). The token is typed into a password field that
 * is emptied as soon as it is sent and never filled again; no answer carries
 * it, so it is never shown. A stored token reads as its owner's login and
 * date, with a fixed text for why it is not used. Check asks Forgejo once
 * and its answer stays on the row until the token changes; Replace opens the
 * same field; Remove asks first. One change runs at a time.
 */
import { useCallback, useRef, useState, type SyntheticEvent } from "react";
import type {
  GatewayUiError,
  GatewayUiForgejo,
  GatewayUiForgejoProblem,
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
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayRow } from "./GatewayRow.tsx";
import { vaultWriteUnknownText } from "./vaultWriteText.ts";

export interface GatewayForgejoProps {
  /** `null`: this gateway names no Forgejo instance. */
  status: LoadState<GatewayUiForgejo | null>;
  /** Stores the token; the answer never holds it. */
  set: (token: string) => Promise<GatewayUiForgejo>;
  check: () => Promise<GatewayUiForgejo>;
  clear: () => Promise<void>;
}

/** Fixed text per reason a stored token is not used. */
const PROBLEM_TEXT: Record<GatewayUiForgejoProblem, string> = {
  rejected:
    "Forgejo no longer accepts this token. Replace it with a new one, or remove it.",
  reconnect:
    "This token was added for another Forgejo instance, or the gateway can no longer read it, so it is not used. Add it again.",
};

/** Fixed text per set, check or remove refusal; nothing else is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  integration_invalid:
    "That is not a Forgejo access token. Paste the token Forgejo showed when you created it.",
  bad_request:
    "That is not a Forgejo access token. Paste the token Forgejo showed when you created it.",
  integration_rejected:
    "Forgejo did not accept this token. Check it and try again.",
  integration_unreachable: "Forgejo could not be reached. Try again.",
  vault_locked: "The gateway's vault is locked. Ask its operator to unlock it.",
  vault_unavailable: "The gateway's vault did not answer. Try again.",
  vault_unsealed:
    "This gateway's vault does not seal credentials, so it keeps no Forgejo token. Ask its operator.",
  integration_busy:
    "Another change to your Forgejo token is still running. Try again.",
  integration_not_configured:
    "This gateway no longer offers Forgejo. Reload the page.",
  signed_out: "Your session ended. Reload the page and sign in again.",
};

function refusalText(err: unknown, fallback: string): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  return (code && REFUSAL_TEXT[code]) || fallback;
}

/** The local date, `YYYY-MM-DD`. */
function dateOf(epochMs: number): string {
  const at = new Date(epochMs);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** The instance as the page names it: host and path, no scheme. */
function instanceName(baseUrl: string): string {
  return baseUrl.replace(/^https:\/\//, "");
}

/**
 * The plain status, with the last Check's problem while both name the same
 * stored token and the plain status has no problem of its own. A plain load
 * never asks Forgejo, so only a Check finds `rejected`.
 */
function withCheck(
  status: GatewayUiForgejo,
  checked: GatewayUiForgejo | null,
): GatewayUiForgejo {
  if (
    !checked?.problem ||
    status.problem !== undefined ||
    !status.configured ||
    status.login !== checked.login ||
    status.addedAt !== checked.addedAt
  )
    return status;
  return { ...status, problem: checked.problem };
}

export function GatewayForgejo({
  status,
  set,
  check,
  clear,
}: GatewayForgejoProps) {
  const [token, setToken] = useState("");
  /** Replace opened the field over a stored token. */
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<"set" | "check" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [checked, setChecked] = useState<GatewayUiForgejo | null>(null);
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
          const unknownWrite =
            kind === "check" ? undefined : vaultWriteUnknownText(err);
          onError(unknownWrite ?? refusalText(err, fallback));
        },
      );
    },
    [],
  );

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = token.trim();
    // Out of the field before it is sent, whatever the answer.
    setToken("");
    if (!typed) return;
    run(
      "set",
      () => set(typed),
      "The token could not be added. Try again.",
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

  return (
    <section
      aria-label="Forgejo"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Forgejo
      </h2>
      {current ? (
        <p className="text-sm text-muted-foreground">
          An access token of your own lets Pandeck reach{" "}
          <span className="font-medium text-foreground">
            {instanceName(current.baseUrl)}
          </span>{" "}
          through this gateway, acting as you. The gateway sends it to this
          instance only.
        </p>
      ) : null}
      {status.status === "error" ? (
        <ErrorNote
          message={
            REFUSAL_TEXT[status.error as GatewayUiError["error"]] ??
            "The Forgejo token could not be loaded. Reload the page to try again."
          }
        />
      ) : null}
      {stored ? (
        <div role="list">
          <GatewayRow
            title={`Token of ${stored.login ?? "your Forgejo account"}`}
            subtitle={
              <>
                {stored.addedAt ? `Added ${dateOf(stored.addedAt)}` : null}
                {stored.problem ? (
                  <span className="block">{PROBLEM_TEXT[stored.problem]}</span>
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
            menuLabel="More actions for the Forgejo token"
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
                    "The token could not be checked. Try again.",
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
      {current && !stored ? <EmptyBox>No Forgejo token yet.</EmptyBox> : null}
      {busy === "check" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking the token with Forgejo…
        </p>
      ) : null}
      {error ? <ErrorNote message={error} /> : null}
      {showForm ? (
        <form
          aria-label={stored ? "Replace the token" : "Add a token"}
          className="flex flex-col gap-2"
          onSubmit={submit}
        >
          <Field>
            <FieldLabel htmlFor="gateway-forgejo-token">
              {stored ? "New access token" : "Access token"}
            </FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                id="gateway-forgejo-token"
                type="password"
                value={token}
                maxLength={300}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setToken(event.target.value)}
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
                    setToken("");
                    setReplacing(false);
                  }}
                >
                  Cancel
                </Button>
              ) : null}
            </div>
            <FieldDescription>
              Create one in Forgejo under Settings → Applications. Forgejo
              checks it before the gateway keeps it, and it is never shown
              again.
            </FieldDescription>
          </Field>
        </form>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title="Remove the Forgejo token?"
          body="The gateway deletes its copy of the token, and Pandeck can no longer reach Forgejo through it. The token stays valid at Forgejo until you delete it under Settings → Applications."
          confirmLabel="Remove"
          danger
          busy={busy === "clear"}
          error={removeError}
          onConfirm={() =>
            run(
              "clear",
              clear,
              "The token could not be removed. Try again.",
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
