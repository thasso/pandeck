/**
 * Approving a harness's direct `/mcp` connection (OAuth sign-in). The
 * gateway's `/oauth/authorize` checks the harness's request and sends the
 * browser to `/#mcp-authorize=<request>`. `takeMcpAuthorizeRequest` moves the
 * request to `sessionStorage` and clears the fragment before anything is
 * fetched, so it survives the sign-in round trip in this tab; it travels to
 * the gateway only in POST bodies.
 *
 * Signed in, the dialog shows what the harness calls itself, the callback
 * port on this computer and the tool scopes, reads ticked. Approve or Deny
 * answers where the browser goes next, the harness's callback with a code or
 * an error, and the page navigates there. Closing the dialog decides
 * nothing; every outcome forgets the request.
 */
import { useEffect, useRef, useState } from "react";
import type {
  GatewayUiError,
  GatewayUiMcpAuthorization,
  GatewayUiMcpDecision,
} from "@assistant/shared/gatewayUi";
import { ErrorNote, PaneLoading } from "../components/common/load.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayMcpScopes } from "./GatewayMcpScopes.tsx";

const STORAGE_KEY = "pandeck-gateway:mcp-authorize";
const FRAGMENT = "#mcp-authorize=";
const REQUEST_RE = /^[A-Za-z0-9_-]{1,8192}$/;

function storage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * The authorization request waiting in this tab, if any. A `#mcp-authorize=`
 * fragment is consumed first: removed from the address and, when well
 * formed, kept in `sessionStorage`. Idempotent; call it before the first
 * fetch.
 */
export function takeMcpAuthorizeRequest(): string | null {
  const { hash, pathname, search } = window.location;
  if (hash.startsWith(FRAGMENT)) {
    window.history.replaceState(window.history.state, "", pathname + search);
    const raw = hash.slice(FRAGMENT.length);
    if (REQUEST_RE.test(raw)) storage()?.setItem(STORAGE_KEY, raw);
  }
  const kept = storage()?.getItem(STORAGE_KEY) ?? null;
  return kept && REQUEST_RE.test(kept) ? kept : null;
}

function forgetMcpAuthorizeRequest(): void {
  storage()?.removeItem(STORAGE_KEY);
}

const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  bad_request:
    "This sign-in request is no longer valid. Start the sign-in again from the harness.",
  unavailable: "The gateway is busy. Wait a minute, then try again.",
  signed_out: "Your session ended. Reload the page and sign in again.",
  session_changed:
    "You signed in as someone else in another tab. Reload the page and check the account before approving.",
};

function refusalText(err: unknown): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  return (
    (code && REFUSAL_TEXT[code]) ||
    "The gateway could not do this right now. Try again."
  );
}

export interface GatewayMcpAuthorizeProps {
  request: string;
  /** The signed-in user, whose integrations the harness would use. */
  email: string;
  /** Sent with the decision: the gateway refuses it under another session. */
  userId: string;
  describe: (request: string) => Promise<GatewayUiMcpAuthorization>;
  decide: (decision: GatewayUiMcpDecision) => Promise<string>;
  /** Goes to the harness's callback; tests observe it. */
  navigate?: (url: string) => void;
  onClose: () => void;
}

type View =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "found"; authorization: GatewayUiMcpAuthorization }
  | { kind: "sent" };

export function GatewayMcpAuthorize({
  request,
  email,
  userId,
  describe,
  decide,
  navigate = (url) => window.location.assign(url),
  onClose,
}: GatewayMcpAuthorizeProps) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const described = useRef<string | null>(null);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useEffect(() => {
    if (described.current === request) return;
    described.current = request;
    describe(request).then(
      (authorization) => {
        if (!active.current) return;
        setSelected(new Set(authorization.defaultScopes));
        setView({ kind: "found", authorization });
      },
      (err: unknown) => {
        if (!active.current) return;
        forgetMcpAuthorizeRequest();
        setView({ kind: "failed", message: refusalText(err) });
      },
    );
  }, [request, describe]);

  const choose = (approve: boolean) => {
    if (busy) return;
    setBusy(approve ? "approve" : "deny");
    setError(null);
    decide({ request, userId, approve, scopes: [...selected] }).then(
      (redirect) => {
        forgetMcpAuthorizeRequest();
        if (!active.current) return;
        setView({ kind: "sent" });
        navigate(redirect);
      },
      (err: unknown) => {
        if (!active.current) return;
        setBusy(null);
        setError(refusalText(err));
      },
    );
  };

  const close = () => {
    forgetMcpAuthorizeRequest();
    onClose();
  };

  const found = view.kind === "found" ? view.authorization : undefined;
  const title = found
    ? `Connect ${found.clientName} to your gateway tools?`
    : "Connect a harness";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent aria-label="Connect a harness" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">{title}</DialogTitle>
          <DialogDescription>
            A program on this computer asked to use the gateway's tools as{" "}
            {email}.
          </DialogDescription>
        </DialogHeader>
        {view.kind === "loading" ? <PaneLoading /> : null}
        {view.kind === "failed" ? <ErrorNote message={view.message} /> : null}
        {view.kind === "sent" ? (
          <p className="text-sm text-muted-foreground">
            Returning to the harness. You can close this tab.
          </p>
        ) : null}
        {found ? (
          <div className="flex flex-col gap-4 text-sm">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Name, as reported</dt>
              <dd className="break-all">{found.clientName}</dd>
              <dt className="text-muted-foreground">Answers on</dt>
              <dd className="break-all font-mono">{found.callback}</dd>
            </dl>
            <p className="text-muted-foreground">
              Approve only if you just started this sign-in. Choose the tools it
              may use; you can change them later under Connected apps. Writes
              apply at once, with no approval card.
            </p>
            <GatewayMcpScopes
              scopes={found.scopes}
              selected={selected}
              onChange={setSelected}
              disabled={busy !== null}
              idPrefix="mcp-consent"
            />
            {error ? <ErrorNote message={error} /> : null}
          </div>
        ) : null}
        <DialogFooter>
          {found ? (
            <>
              <Button
                variant="outline"
                busy={busy === "deny"}
                disabled={busy !== null}
                onClick={() => choose(false)}
              >
                Deny
              </Button>
              <Button
                busy={busy === "approve"}
                disabled={busy !== null || selected.size === 0}
                onClick={() => choose(true)}
              >
                Approve
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
