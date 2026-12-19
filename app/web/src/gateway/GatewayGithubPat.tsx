/**
 * The signed-in user's GitHub personal access token on the gateway page
 * (Task-1566), inside the GitHub section and only where the gateway offers it
 * (its status route answers; `null` otherwise), with or without "Connect
 * GitHub". The token is typed into a password field that is emptied as soon
 * as it is sent and never filled again; no answer carries it, so it is never
 * shown. A stored token reads as its owner's login, kind and date, with a
 * fixed text for why it is not used now. Check asks GitHub once; Replace
 * opens the same field; Remove asks first. One change runs at a time.
 */
import { useCallback, useRef, useState, type SyntheticEvent } from "react";
import type {
  GatewayUiError,
  GatewayUiGithubPat,
  GatewayUiGithubPatProblem,
} from "@assistant/shared/gatewayUi";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import { ErrorNote } from "../components/common/load.tsx";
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

export interface GatewayGithubPatProps {
  /** `null`: this gateway offers no personal access tokens. */
  status: LoadState<GatewayUiGithubPat | null>;
  /** Stores the token; the answer never holds it. */
  set: (token: string) => Promise<GatewayUiGithubPat>;
  check: () => Promise<GatewayUiGithubPat>;
  clear: () => Promise<void>;
}

/** Fixed text per reason a stored token is not used now. */
const PROBLEM_TEXT: Record<GatewayUiGithubPatProblem, string> = {
  rejected:
    "GitHub no longer accepts this token. Replace it with a new one, or remove it.",
  other_user:
    "This token belongs to another GitHub account than your GitHub connection, so it is not used. Replace it with one of your own account, or remove it.",
  identity_unproven:
    "Your GitHub connection needs reconnecting before the gateway can confirm this token is yours. It is not used until then.",
};

/** Fixed text per set, check or remove refusal; nothing else is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  integration_invalid:
    "That is not a GitHub personal access token. Paste a classic (ghp_…) or fine-grained (github_pat_…) token.",
  bad_request:
    "That is not a GitHub personal access token. Paste a classic (ghp_…) or fine-grained (github_pat_…) token.",
  integration_rejected:
    "GitHub did not accept this token. Check it and try again.",
  integration_unreachable: "GitHub could not be reached. Try again.",
  github_pat_other_user:
    "This token belongs to another GitHub account than your GitHub connection. Use a token of your own account.",
  github_identity_unproven:
    "Your GitHub connection needs reconnecting before a token can be added. Connect GitHub again, then add the token.",
  vault_locked: "The gateway's vault is locked. Ask its operator to unlock it.",
  vault_unavailable: "The gateway's vault did not answer. Try again.",
  vault_unsealed:
    "This gateway's vault does not seal credentials, so it keeps no personal access token. Ask its operator.",
  integration_busy:
    "Another change to your GitHub credentials is still running. Try again.",
  integration_not_configured:
    "This gateway no longer offers personal access tokens. Reload the page.",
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

const KIND_TEXT = {
  classic: "Classic token",
  "fine-grained": "Fine-grained token",
};

export function GatewayGithubPat({
  status,
  set,
  check,
  clear,
}: GatewayGithubPatProps) {
  const [token, setToken] = useState("");
  /** Replace opened the field over a stored token. */
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<"set" | "check" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  /** The change in flight, set before any re-render can disable a control. */
  const running = useRef(false);

  const run = useCallback(
    (
      kind: "set" | "check" | "clear",
      call: () => Promise<unknown>,
      fallback: string,
      onError: (message: string) => void,
      onDone?: () => void,
    ) => {
      if (running.current) return;
      running.current = true;
      setBusy(kind);
      setError(null);
      call().then(
        () => {
          running.current = false;
          setBusy(null);
          onDone?.();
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

  const current =
    status.status === "idle" || status.status === "loading"
      ? undefined
      : status.data;
  if (status.status !== "error" && !current) return null;

  const stored = current?.configured === true ? current : undefined;
  const showForm = current && (!stored || replacing);

  return (
    <div
      role="group"
      aria-label="Personal access token"
      className="flex flex-col gap-3 border-t border-border pt-4"
    >
      <h3 className="text-sm font-semibold">Personal access token</h3>
      <p className="text-sm text-muted-foreground">
        A token of your own lets the gateway reach repositories the GitHub
        connection cannot, and search across repositories. It acts as you on
        GitHub, so it must belong to the same GitHub account as your connection,
        and it is not used while that connection needs reconnecting.
      </p>
      {status.status === "error" ? (
        <ErrorNote
          message={
            REFUSAL_TEXT[status.error as GatewayUiError["error"]] ??
            "The personal access token could not be loaded. Reload the page to try again."
          }
        />
      ) : null}
      {stored ? (
        <div role="list">
          <GatewayRow
            title={`Token of ${stored.login ?? "your GitHub account"}`}
            subtitle={
              <>
                {[
                  stored.tokenKind ? KIND_TEXT[stored.tokenKind] : undefined,
                  stored.addedAt
                    ? `added ${dateOf(stored.addedAt)}`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(", ")}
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
            menuLabel="More actions for the personal access token"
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
      {busy === "check" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking the token with GitHub…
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
            <FieldLabel htmlFor="gateway-github-pat">
              {stored ? "New personal access token" : "Personal access token"}
            </FieldLabel>
            <div className="flex items-center gap-2">
              <Input
                id="gateway-github-pat"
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
              GitHub checks whose token it is before the gateway keeps it. The
              token is never shown again.
            </FieldDescription>
          </Field>
        </form>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title="Remove the personal access token?"
          body="The gateway deletes its copy of the token. The token itself stays valid at GitHub until you delete it under GitHub Settings → Developer settings → Personal access tokens."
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
    </div>
  );
}
