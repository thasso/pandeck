/**
 * Settings → About: which build of each part of the app is actually running.
 *
 * Three answers, not one. The browser bundle, the server that served it, and the
 * native shell hosting the page are versioned and deployed independently — a tab
 * can outlive a deploy, and the desktop app is installed by hand — so this lists
 * them side by side instead of printing one number and implying it covers
 * everything. The desktop app's own About panel shows its row of this table; when
 * the question is "is the server on the release I just cut", this is the surface.
 *
 * In gateway client mode (Task-1652) it also holds the one way to correct the
 * gateway's settings profile from this box: Replace, behind a confirmation.
 */
import { useEffect, useState } from "react";
import type {
  CoderActivityStatus,
  SharedSettingsStatus,
} from "@assistant/shared";
import type { BuildInfo } from "@assistant/shared/buildInfo";
import { formatBuildInfo } from "@assistant/shared/buildInfo";
import { useFetchState } from "../hooks/useFetchState.ts";
import { dataOf } from "../lib/loadState.ts";
import { appBuildInfo } from "../lib/appBuild.ts";
import { coderActivityCopy } from "../lib/coderActivity.ts";
import { nativeShellBuild, nativeShellPlatform } from "../lib/nativeShell.ts";
import { CopyButton } from "./common/CopyButton.tsx";
import { ErrorNote } from "./common/load.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Item, ItemContent, ItemTitle } from "@/components/ui/item";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "./common/dialogs.tsx";
import {
  GATEWAY_REPLACE_CONTROL,
  GATEWAY_SETTINGS_HEADING,
  GATEWAY_TOO_OLD_TEXT,
  REPLACE_ACTION_LABEL,
  REPLACE_CONFIRM_BODY,
  REPLACE_CONFIRM_LABEL,
  REPLACE_OFFLINE_TEXT,
  type GatewayReplaceOutcome,
} from "../lib/settingSources.ts";

/** How the shell's row is titled, per platform. */
const SHELL_LABELS: Record<string, string> = {
  macos: "Desktop app (macOS)",
  ios: "iOS app",
  desktop: "Desktop app",
};

interface Row {
  label: string;
  /** Null while the answer is still outstanding; that is a state, not a value. */
  build: BuildInfo | null;
  /** What to say instead of a version when there is no answer. */
  missing: string;
}

function BuildRow({ label, build, missing }: Row) {
  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle>{label}</ItemTitle>
      </ItemContent>
      <Badge variant="secondary">
        {build ? formatBuildInfo(build) : missing}
      </Badge>
    </Item>
  );
}

/** The shell answers from an installed binary, so one key with no arguments. */
const SHELL_BUILD_KEY = "native-shell";

/**
 * Settings → About's gateway card (S12-S14, C1-C6). The section owns the
 * dialog's open, busy and error state; the request's terminal drives them:
 * success closes the dialog (its toast is raised with the terminal), a
 * failure stays in it, and a lost connection just ends the wait.
 */
function GatewaySettingsCard({
  sharedSettings,
  onReplace,
  claim,
}: {
  sharedSettings: SharedSettingsStatus;
  onReplace: (onOutcome: (outcome: GatewayReplaceOutcome) => void) => void;
  claim?: ((control: string) => () => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While the dialog is open it draws the request's refusal itself.
  useEffect(
    () => (open && claim ? claim(GATEWAY_REPLACE_CONTROL) : undefined),
    [open, claim],
  );
  const offline = sharedSettings.state === "offline";
  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle>{GATEWAY_SETTINGS_HEADING}</CardTitle>
      </CardHeader>
      <CardContent>
        {sharedSettings.state === "unsupported" ? (
          <p className="text-sm text-muted-foreground">
            {GATEWAY_TOO_OLD_TEXT}
          </p>
        ) : (
          <div className="flex flex-col items-start gap-2">
            <Button
              variant="outline"
              disabled={offline}
              onClick={() => {
                setError(null);
                setOpen(true);
              }}
            >
              {REPLACE_ACTION_LABEL}
            </Button>
            {offline && (
              <p className="text-sm text-muted-foreground">
                {REPLACE_OFFLINE_TEXT}
              </p>
            )}
          </div>
        )}
      </CardContent>
      {open && (
        <ConfirmDialog
          title={REPLACE_ACTION_LABEL}
          body={REPLACE_CONFIRM_BODY}
          confirmLabel={REPLACE_CONFIRM_LABEL}
          busy={busy}
          error={error}
          onConfirm={() => {
            setBusy(true);
            setError(null);
            onReplace((outcome) => {
              setBusy(false);
              if (outcome.type === "replaced") setOpen(false);
              else if (outcome.type === "failed") setError(outcome.message);
            });
          }}
          onCancel={() => {
            setOpen(false);
            setError(null);
          }}
        />
      )}
    </Card>
  );
}

function CoderWorkspaceCard({ status }: { status: CoderActivityStatus }) {
  const { badge, activity, outcome, failure } = coderActivityCopy(status);
  return (
    <Card className="mt-6">
      <CardHeader className="flex items-center justify-between gap-2">
        <CardTitle>Coder workspace</CardTitle>
        <Badge variant="secondary">{badge}</Badge>
      </CardHeader>
      <CardContent className="space-y-2">
        <p className="text-sm">{activity}</p>
        {failure && <ErrorNote message={failure} />}
        <p className="text-sm text-muted-foreground">{outcome}</p>
      </CardContent>
    </Card>
  );
}

export function AboutSettingsSection({
  serverBuild,
  coderActivity,
  sharedSettings,
  onReplace,
  claim,
}: {
  /** The server's build from `ready`, or null before this client has connected. */
  serverBuild: BuildInfo | null;
  coderActivity?: CoderActivityStatus | null | undefined;
  /** Gateway client mode only; without it there is no gateway card. */
  sharedSettings?: SharedSettingsStatus | undefined;
  onReplace?: (onOutcome: (outcome: GatewayReplaceOutcome) => void) => void;
  claim?: (control: string) => () => void;
}) {
  const platform = nativeShellPlatform();
  // Asked once, and only in the shell: the answer is a property of the installed
  // binary, so it cannot change while this page is open.
  const { state: shell } = useFetchState<BuildInfo | null>(
    SHELL_BUILD_KEY,
    () => nativeShellBuild(),
    { enabled: platform !== null },
  );
  const shellBuild = dataOf(shell) ?? null;
  const rows: Row[] = [
    { label: "Web app", build: appBuildInfo(), missing: "Unknown" },
    {
      label: "Server",
      build: serverBuild,
      missing: "Waiting for the server…",
    },
    // A browser gets no third row at all: there is no shell to have a version.
    ...(platform
      ? [
          {
            label: SHELL_LABELS[platform] ?? "Native shell",
            build: shellBuild,
            missing: "Unknown",
          },
        ]
      : []),
  ];

  // One block to paste into a bug report: every row, including the ones that had
  // no answer, because "the server never said" is itself the report.
  const diagnostic = rows
    .map(
      (row) =>
        `${row.label}: ${row.build ? formatBuildInfo(row.build) : "unknown"}`,
    )
    .join("\n");

  return (
    <div className="mx-auto max-w-2xl px-6 py-6">
      <h2 className="text-lg font-semibold">About</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Which build each part of the app is running. They are updated
        independently — the browser reloads itself on a deploy, the desktop app
        is installed by hand — so these can legitimately differ.
      </p>

      <Card className="mt-6">
        <CardHeader className="flex items-center justify-between gap-2">
          <CardTitle>Versions</CardTitle>
          <CopyButton
            value={diagnostic}
            label="Copy version details"
            copiedLabel="Version details copied"
          />
        </CardHeader>
        <CardContent>
          <div>
            {rows.map((row) => (
              <BuildRow key={row.label} {...row} />
            ))}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Each entry is the released version followed by the commit it was
            built from. <span className="font-mono">-dev</span> marks a build
            ahead of its release tag, and{" "}
            <span className="font-mono">-dirty</span> one built from a modified
            working tree.
          </p>
        </CardContent>
      </Card>
      {coderActivity && <CoderWorkspaceCard status={coderActivity} />}
      {sharedSettings && onReplace && (
        <GatewaySettingsCard
          sharedSettings={sharedSettings}
          onReplace={onReplace}
          claim={claim}
        />
      )}
    </div>
  );
}
