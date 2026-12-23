/**
 * The signed-in user's Google connection on the gateway page (Task-1573),
 * shown only where the gateway offers "Connect Google". The button asks the
 * gateway for Google's authorize URL and the browser goes there; no token is
 * ever typed or shown. A connected record reads as its account's email,
 * already checked by the shared decoder, with the areas the user GRANTED
 * (from the stored scope, never the requested list) and the ones missing.
 * Disconnect asks first. A connect start and a Disconnect never overlap from
 * this page. The callback's result arrives as a fixed code and shows only as
 * its own text; success is silent.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  GATEWAY_UI_GOOGLE_AREAS,
  type GatewayUiError,
  type GatewayUiGoogle,
  type GatewayUiGoogleArea,
  type GatewayUiGoogleConnectCode,
  type GatewayUiGoogleProblem,
} from "@assistant/shared/gatewayUi";
import { LogIn, Unplug } from "lucide-react";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import { EmptyBox, ErrorNote } from "../components/common/load.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import type { LoadState } from "../lib/loadState.ts";
import { GatewayApiError } from "./gatewayApi.ts";
import { goTo } from "./navigate.ts";
import { GatewayRow } from "./GatewayRow.tsx";
import { VAULT_WRITE_UNKNOWN_TEXT } from "./vaultWriteText.ts";

export interface GatewayGoogleProps {
  status: LoadState<GatewayUiGoogle>;
  clear: () => Promise<void>;
  /** Starts "Connect Google": the authorize URL to go to next. */
  connect: () => Promise<string>;
  /** Where the browser goes; the page's own address by default. */
  navigate?: (url: string) => void;
  /** The connect's result code the page came back with, if any. */
  callback?: GatewayUiGoogleConnectCode | undefined;
}

/** As the page names each area. */
const AREA_LABEL: Record<GatewayUiGoogleArea, string> = {
  gmail: "Gmail",
  drive: "Drive",
  calendar: "Calendar",
  meet: "Meet",
};

/**
 * Fixed text per callback code; success comes back without one. Each describes
 * the failed attempt only: an earlier connection may still be stored and work.
 */
const CONNECT_TEXT: Record<GatewayUiGoogleConnectCode, string> = {
  account_mismatch:
    "You picked a different Google account than the one you sign in to this gateway with. Connect Google again and pick that account.",
  not_configured:
    "This gateway is not set up to finish Google connections. Ask its operator.",
  unavailable:
    "Google or the gateway's vault could not be reached. The connection may still complete. Reload the page to see the result.",
  signed_out:
    "Your gateway session ended before Google answered. Sign in, then use Connect Google again.",
  expired:
    "The connection took too long or was started in another browser. Connect Google again.",
  failed: "Connecting Google did not finish. Try again.",
  denied:
    "Access was not granted on Google's page, so the connection did not finish.",
};

/** Fixed text per stored-record problem. */
const PROBLEM_TEXT: Record<GatewayUiGoogleProblem, string> = {
  vault_locked:
    "The gateway's vault is locked, so the connection cannot be read now.",
  vault_unavailable:
    "The gateway's vault did not answer. Reload the page to try again.",
  invalid: "The stored connection cannot be read. Connect Google again.",
  rejected: "Google no longer accepts this connection. Connect Google again.",
};

/** Fixed text per refusal; nothing from the gateway's answer is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  vault_locked: "The gateway's vault is locked. Ask its operator to unlock it.",
  vault_unavailable: VAULT_WRITE_UNKNOWN_TEXT,
  integration_busy:
    "Another change to this connection is still running. Try again.",
  signed_out: "Your session ended. Reload the page and sign in again.",
  unavailable:
    "The gateway has too many sign-ins in progress. Try again in a few minutes.",
};

function refusalText(err: unknown, fallback: string): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  return (code && REFUSAL_TEXT[code]) || fallback;
}

/** "Gmail", "Gmail and Drive", "Gmail, Drive and Meet". */
function listed(areas: readonly GatewayUiGoogleArea[]): string {
  const names = areas.map((area) => AREA_LABEL[area]);
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What a connected record's grant covers, and what it leaves out. */
function grantText(granted: readonly GatewayUiGoogleArea[]): string {
  const missing = GATEWAY_UI_GOOGLE_AREAS.filter(
    (area) => !granted.includes(area),
  );
  if (missing.length === 0) return `Granted: ${listed(granted)}.`;
  const has = granted.length > 0 ? `Granted: ${listed(granted)}. ` : "";
  return `${has}Not granted: ${listed(missing)}. Connect again to grant ${missing.length === 1 ? "it" : "them"}.`;
}

export function GatewayGoogle({
  status,
  clear,
  connect,
  navigate = goTo,
  callback,
}: GatewayGoogleProps) {
  const [clearing, setClearing] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  /** A connect start is in flight or the browser is leaving for Google. */
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  /** The callback's note stays until the user acts on the connection. */
  const [callbackShown, setCallbackShown] = useState(true);
  /** The write in flight, set before any re-render can disable a control. */
  const writing = useRef<"clear" | "start" | null>(null);

  // Back from Google can restore this page from the back/forward cache with
  // the start still marked pending: the user left Google by choice, so the
  // start is abandoned without a note and the controls work again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || writing.current !== "start") return;
      writing.current = null;
      setStarting(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const startConnect = () => {
    if (writing.current) return;
    writing.current = "start";
    setStarting(true);
    setStartError(null);
    setCallbackShown(false);
    connect().then(
      (url) => {
        // Stays busy: the browser is leaving for Google.
        navigate(url);
      },
      (err: unknown) => {
        writing.current = null;
        setStarting(false);
        setStartError(
          refusalText(err, "Connect Google could not start. Try again."),
        );
      },
    );
  };

  const confirmClear = useCallback(() => {
    if (writing.current) return;
    writing.current = "clear";
    setClearBusy(true);
    setClearError(null);
    setCallbackShown(false);
    clear().then(
      () => {
        writing.current = null;
        setClearBusy(false);
        setClearing(false);
      },
      (err: unknown) => {
        writing.current = null;
        setClearBusy(false);
        setClearError(
          refusalText(err, "The connection could not be removed. Try again."),
        );
      },
    );
  }, [clear]);

  // Refreshing or a failed refresh keeps what is on screen.
  const current =
    status.status === "idle" || status.status === "loading"
      ? undefined
      : status.data;
  // Until the gateway says it offers Google, the section stays away: a
  // gateway without it shows nothing at all.
  if (status.status !== "error" && !current?.offered) return null;

  const busy = clearBusy || starting;
  const stored = Boolean(current?.connected || current?.problem);

  return (
    <section
      aria-label="Google"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Google
      </h2>
      {status.status === "error" ? (
        <ErrorNote message="The Google connection could not be loaded. Reload the page to try again." />
      ) : null}
      {callback && callbackShown ? (
        <ErrorNote message={CONNECT_TEXT[callback]} />
      ) : null}
      {startError ? <ErrorNote message={startError} /> : null}
      {current && stored ? (
        <div role="list">
          <GatewayRow
            title={
              current.connected
                ? `Connected as ${current.email ?? "your Google account"}`
                : "Google connection"
            }
            subtitle={
              current.problem
                ? PROBLEM_TEXT[current.problem]
                : current.connected
                  ? grantText(current.granted ?? [])
                  : undefined
            }
            status={
              current.connected ? (
                <Badge variant="success">Connected</Badge>
              ) : (
                <Badge variant="warning">Unavailable</Badge>
              )
            }
            menuLabel="More actions for the Google connection"
            menu={[
              {
                id: "connect",
                label: "Connect again",
                icon: <LogIn />,
                disabled: busy,
                onSelect: startConnect,
              },
              {
                id: "clear",
                label: "Disconnect",
                icon: <Unplug />,
                destructive: true,
                disabled: starting,
                onSelect: () => {
                  setClearError(null);
                  setClearing(true);
                },
              },
            ]}
          />
        </div>
      ) : null}
      {current && !stored ? (
        <>
          <EmptyBox>No Google connection yet.</EmptyBox>
          <div className="-mx-5 -mb-5 mt-1 flex items-center gap-3 rounded-b-xl border-t border-border bg-muted/40 px-5 py-4">
            <h3 className="flex-1 text-sm font-semibold">Connect Google</h3>
            <Button
              type="button"
              variant="outline"
              busy={starting}
              disabled={busy}
              onClick={startConnect}
            >
              <LogIn />
              Connect Google
            </Button>
          </div>
        </>
      ) : null}
      {clearing ? (
        <ConfirmDialog
          title="Disconnect Google?"
          body="The gateway forgets this Google connection. Google keeps the grant until you remove it in your Google account."
          confirmLabel="Disconnect"
          danger
          busy={clearBusy}
          confirmDisabled={starting}
          error={clearError}
          onConfirm={confirmClear}
          onCancel={() => setClearing(false)}
        />
      ) : null}
    </section>
  );
}
