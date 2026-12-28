/**
 * Open Pandeck on the gateway page (AISYS-18), shown only where the gateway
 * offers it (`GatewayUiMe.pandeck`). One click asks the gateway to find,
 * start or create the user's own Pandeck workspace in Coder; while it answers
 * `preparing` the card says so and polls every `POLL_MS` (a poll only reads);
 * the first non-ready poll past `MAX_WAIT_MS` ends the wait. Only a `ready` answer
 * shows the link, which opens in a new tab.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GatewayUiError,
  GatewayUiPandeck,
  GatewayUiPandeckStep,
} from "@assistant/shared/gatewayUi";
import { ExternalLink } from "lucide-react";
import { ErrorNote } from "../components/common/load.tsx";
import { LinkButton } from "../components/common/LinkButton.tsx";
import { Button } from "../components/ui/button.tsx";
import { GatewayApiError } from "./gatewayApi.ts";

export interface GatewayPandeckProps {
  open: (step: GatewayUiPandeckStep) => Promise<GatewayUiPandeck>;
}

export const POLL_MS = 5_000;
/**
 * A first build can take minutes. Checked when an answer arrives, so the wait
 * ends at the first unsuccessful poll past it (one call is bounded by the
 * gateway's 20 s step and 30 s socket); a late `ready` is still shown.
 */
export const MAX_WAIT_MS = 15 * 60_000;

const SIGNED_OUT = "Your session ended. Reload the page and sign in again.";
const TOO_LONG =
  "Your Pandeck is taking longer than expected to start. Try again, or ask the gateway's operator.";
const FALLBACK = "Your Pandeck could not be opened. Try again.";

/** Fixed text per refusal; nothing from Coder is shown. */
const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  pandeck_no_account:
    "No devbox account matches your sign-in. Ask the gateway's operator to set one up.",
  pandeck_ambiguous:
    "You have more than one Pandeck workspace, so the gateway does not pick one. Ask the gateway's operator.",
  pandeck_name_taken:
    "The name for your Pandeck workspace is still taken: the old one is being deleted, or another template uses it. Try again in a minute, or ask the gateway's operator.",
  pandeck_failed:
    "The devbox service could not create or start your workspace. Try again, or ask the gateway's operator.",
  pandeck_not_startable:
    "Your Pandeck workspace cannot be started from here: it is dormant, or a start would update it. Ask the gateway's operator.",
  pandeck_stopping:
    "Your Pandeck workspace is stopping or its build is being canceled. Wait for this to finish, then try again.",
  pandeck_deleting:
    "Your Pandeck workspace is queued for deletion. Try again after it has been deleted.",
  pandeck_needs_stop:
    "The last build of your Pandeck workspace was canceled. Stop the workspace in Coder, then try again.",
  pandeck_stopped:
    "Your Pandeck workspace was stopped or deleted before it was ready. Try again to start it.",
  pandeck_build_failed:
    "Your Pandeck workspace build failed. Ask the gateway's operator to check the build.",
  pandeck_app_missing:
    "Your workspace has no Pandeck app the gateway can check. Ask the gateway's operator.",
  pandeck_denied:
    "The devbox service refused the gateway. Ask the gateway's operator.",
  pandeck_unreachable: "The devbox service did not answer. Try again.",
  signed_out: SIGNED_OUT,
  session_changed:
    "You signed in as someone else in another tab. Reload the page and check the account before opening Pandeck.",
};

type View =
  | { kind: "idle" }
  | { kind: "preparing"; workspaceName?: string }
  | { kind: "ready"; answer: Extract<GatewayUiPandeck, { state: "ready" }> }
  | { kind: "error"; message: string; retry: boolean };

export function GatewayPandeck({ open }: GatewayPandeckProps) {
  const [view, setView] = useState<View>({ kind: "idle" });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  /** A step in flight or scheduled, set before any re-render. */
  const running = useRef(false);

  // Set again on every mount: StrictMode runs the cleanup once in between.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const start = useCallback(() => {
    if (running.current) return;
    running.current = true;
    setView({ kind: "preparing" });
    const startedAt = Date.now();
    let request: GatewayUiPandeckStep = { poll: false };
    const step = (): void => {
      open(request).then(
        (answer) => {
          if (!mounted.current) return;
          if (answer.state === "ready") {
            running.current = false;
            setView({ kind: "ready", answer });
            return;
          }
          if (!request.poll)
            request = { poll: true, workspaceId: answer.workspaceId };
          setView({ kind: "preparing", workspaceName: answer.workspaceName });
          poll();
        },
        (err: unknown) => {
          if (!mounted.current) return;
          const code = err instanceof GatewayApiError ? err.code : undefined;
          // Only repeat a poll, never an unanswered first click.
          if (request.poll && code === "pandeck_unreachable") {
            poll();
            return;
          }
          running.current = false;
          setView({
            kind: "error",
            message: (code && REFUSAL_TEXT[code]) || FALLBACK,
            retry:
              code !== "signed_out" &&
              code !== "session_changed" &&
              code !== "pandeck_build_failed",
          });
        },
      );
    };
    function poll() {
      if (Date.now() - startedAt >= MAX_WAIT_MS) {
        running.current = false;
        setView({ kind: "error", message: TOO_LONG, retry: true });
        return;
      }
      timer.current = setTimeout(step, POLL_MS);
    }
    step();
  }, [open]);

  return (
    <>
      <div
        role="status"
        aria-label="Pandeck workspace"
        className="empty:sr-only"
      >
        {view.kind === "preparing" ? (
          <p className="text-sm">
            {view.workspaceName
              ? `Preparing your Pandeck (workspace ${view.workspaceName}). This can take a few minutes.`
              : "Preparing your Pandeck…"}
          </p>
        ) : null}
        {view.kind === "ready" ? (
          <p className="text-sm">
            Your Pandeck is ready (workspace {view.answer.workspaceName}).
          </p>
        ) : null}
      </div>
      {view.kind === "error" ? <ErrorNote message={view.message} /> : null}
      <div className="flex empty:hidden">
        {view.kind === "ready" ? (
          <LinkButton
            variant="default"
            size="default"
            href={view.answer.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open your Pandeck
            <ExternalLink />
          </LinkButton>
        ) : view.kind !== "error" || view.retry ? (
          <Button busy={view.kind === "preparing"} onClick={start}>
            {view.kind === "error" ? "Try again" : "Open Pandeck"}
          </Button>
        ) : null}
      </div>
    </>
  );
}
