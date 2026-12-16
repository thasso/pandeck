/**
 * The signed-in user's direct `/mcp` connections ("Connected apps"): the
 * endpoint to give a harness, and each connection the user approved with
 * its tool scopes, editable in place, and Revoke. The scopes live on the
 * gateway, so a change applies to the connection's next call. Shown only
 * where the gateway offers direct connections (its list answers; `null`
 * otherwise). One change runs at a time.
 */
import { useState } from "react";
import { Trash2 } from "lucide-react";
import type {
  GatewayUiError,
  GatewayUiMcpConnections,
  GatewayUiMcpGrant,
} from "@assistant/shared/gatewayUi";
import { CopyableText } from "../components/common/CopyableText.tsx";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import {
  EmptyBox,
  ErrorNote,
  PaneLoading,
} from "../components/common/load.tsx";
import { Button } from "../components/ui/button.tsx";
import type { LoadState } from "../lib/loadState.ts";
import { GatewayApiError } from "./gatewayApi.ts";
import { GatewayMcpScopes } from "./GatewayMcpScopes.tsx";

export interface GatewayMcpConnectionsProps {
  /** `null`: this gateway offers no direct connections. */
  connections: LoadState<GatewayUiMcpConnections | null>;
  /** Each answers the connections after the change. */
  setScopes: (
    grantId: string,
    scopes: string[],
  ) => Promise<GatewayUiMcpConnections>;
  revoke: (grantId: string) => Promise<GatewayUiMcpConnections>;
}

const REFUSAL_TEXT: Partial<Record<GatewayUiError["error"], string>> = {
  unknown_grant: "This connection has ended. Reload the page.",
  signed_out: "Your session ended. Reload the page and sign in again.",
};

function refusalText(err: unknown): string {
  const code = err instanceof GatewayApiError ? err.code : undefined;
  return (
    (code && REFUSAL_TEXT[code]) || "The change could not be saved. Try again."
  );
}

const dateOf = (ms: number): string =>
  new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

export function GatewayMcpConnections({
  connections,
  setScopes,
  revoke,
}: GatewayMcpConnectionsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<GatewayUiMcpGrant | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  /**
   * The last change's own answer: what the gateway stored. It wins over any
   * list, since a list read before the change may arrive after it.
   */
  const [answered, setAnswered] = useState<GatewayUiMcpConnections | null>(
    null,
  );
  /**
   * After a failed change the outcome is unknown: the card keeps showing the
   * last confirmed picture but takes no change until a list read after the
   * failure (the parent reads again) arrives.
   */
  const [waiting, setWaiting] = useState<{ prior: unknown } | null>(null);
  const listed =
    connections.status === "idle" || connections.status === "loading"
      ? undefined
      : connections.data;
  if (waiting && listed && listed !== waiting.prior) {
    // A list read after the failure: it is the gateway's current picture.
    setWaiting(null);
    setAnswered(null);
  }
  const data = answered ?? listed;
  const locked = busy || waiting !== null;
  if (data === null) return null;

  const change = (grant: GatewayUiMcpGrant, next: Set<string>) => {
    if (locked) return;
    setBusy(true);
    setError(null);
    setScopes(grant.id, [...next]).then(
      (answer) => {
        setAnswered(answer);
        setBusy(false);
      },
      (err: unknown) => {
        setWaiting({ prior: listed });
        setBusy(false);
        setError(refusalText(err));
      },
    );
  };

  const confirmRevoke = () => {
    if (!revoking || locked) return;
    setBusy(true);
    setRevokeError(null);
    revoke(revoking.id).then(
      (answer) => {
        setAnswered(answer);
        setBusy(false);
        setRevoking(null);
      },
      (err: unknown) => {
        setWaiting({ prior: listed });
        setBusy(false);
        setRevokeError(refusalText(err));
      },
    );
  };

  return (
    <section
      aria-label="Connected apps"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Connected apps
      </h2>
      <p className="text-sm text-muted-foreground">
        Harnesses that signed in to use the gateway's tools directly, without an
        enrolled machine. Give a harness the address below; it opens this page
        to ask you. A connection only gets tools that are also switched on for
        /mcp under Tools.
      </p>
      {connections.status === "loading" || connections.status === "idle" ? (
        <PaneLoading />
      ) : null}
      {connections.status === "error" ? (
        <ErrorNote message="The connections could not be loaded. Reload the page to try again." />
      ) : null}
      {data ? (
        <CopyableText
          value={data.endpoint}
          label="MCP address"
          copyLabel="Copy MCP address"
          copiedLabel="MCP address copied"
        />
      ) : null}
      {error ? <ErrorNote message={error} /> : null}
      {data && data.grants.length === 0 ? (
        <EmptyBox>No connected apps yet.</EmptyBox>
      ) : null}
      {data && data.grants.length > 0 ? (
        <div
          role="list"
          aria-label="Connections"
          className="flex flex-col gap-4"
        >
          {data.grants.map((grant) => (
            <div
              key={grant.id}
              role="listitem"
              aria-label={grant.clientName}
              className="flex flex-col gap-2 rounded-lg border border-border/60 p-3"
            >
              <div className="flex items-start gap-2">
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-medium">
                    {grant.clientName}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Connected {dateOf(grant.createdAt)} · last used{" "}
                    {dateOf(grant.lastUsedAt)} · ends {dateOf(grant.expiresAt)}{" "}
                    unless used
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    setRevokeError(null);
                    setRevoking(grant);
                  }}
                >
                  <Trash2 />
                  Revoke
                </Button>
              </div>
              <GatewayMcpScopes
                scopes={data.scopes}
                selected={new Set(grant.scopes)}
                onChange={(next) => change(grant, next)}
                disabled={locked}
                idPrefix={`mcp-${grant.id}`}
              />
            </div>
          ))}
        </div>
      ) : null}
      {revoking ? (
        <ConfirmDialog
          title={`Revoke ${revoking.clientName}?`}
          body="Its tokens stop working now. The harness must sign in again to reconnect."
          confirmLabel="Revoke"
          danger
          busy={busy}
          confirmDisabled={waiting !== null}
          error={revokeError}
          onConfirm={confirmRevoke}
          onCancel={() => setRevoking(null)}
        />
      ) : null}
    </section>
  );
}
