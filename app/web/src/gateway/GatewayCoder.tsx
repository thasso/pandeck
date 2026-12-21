import { useRef, useState, type SyntheticEvent } from "react";
import type {
  CoderPrepare,
  CoderProposal,
  CoderWorkspace,
  GatewayUiCoderConnection,
} from "@assistant/shared/gatewayUi";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/common/dialogs.tsx";
import {
  EmptyBox,
  ErrorNote,
  PaneLoading,
} from "../components/common/load.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { Field, FieldLabel } from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import { useFetchState } from "../hooks/useFetchState.ts";
import { dataOf, type LoadState } from "../lib/loadState.ts";
import { coderConnectionAction } from "./gatewayApi.ts";
import {
  coderApi,
  coderError,
  coderMessage,
  RecoverableCoderApplyRefusal,
} from "./coderGatewayApi.ts";
import { GatewayCoderConfirm } from "./GatewayCoderConfirm.tsx";
import { GatewayCoderEditor } from "./GatewayCoderEditor.tsx";
import { GatewayRow } from "./GatewayRow.tsx";
import { vaultWriteUnknownText } from "./vaultWriteText.ts";

export interface GatewayCoderProps {
  status: LoadState<GatewayUiCoderConnection | null>;
  reloadStatus: () => void;
}

type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "workspace"; id: string; configuring: boolean };
type Notice = { ok: boolean; message: string };
const dateOf = (value: string) => new Date(value).toLocaleString();
const connectionProblem = {
  rejected:
    "Coder no longer accepts this token. Replace it to keep managing workspaces.",
  reconnect:
    "This saved token cannot be used with the configured Coder deployment. Add it again.",
};

export function GatewayCoder({ status, reloadStatus }: GatewayCoderProps) {
  const [override, setOverride] = useState<GatewayUiCoderConnection>();
  const [view, setView] = useState<View>({ kind: "list" });
  const [busy, setBusy] = useState<"connection" | "prepare" | "write" | null>(
    null,
  );
  const running = useRef(false);
  const [tokenDialog, setTokenDialog] = useState<"set" | "clear" | null>(null);
  const [tokenError, setTokenError] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [proposal, setProposal] = useState<CoderProposal>();
  const availableProposal = useRef<CoderProposal | undefined>(undefined);
  const plain = dataOf(status);
  const connection = override ?? plain;
  const usable = connection?.configured === true && !connection.problem;
  const list = useFetchState(
    usable && view.kind === "list" ? "workspaces" : null,
    (_, signal) => coderApi.list(signal),
  );
  const detail = useFetchState(
    usable && view.kind === "workspace" ? view.id : null,
    coderApi.get,
  );
  const workspace =
    detail.state.status === "ready" ? detail.state.data.workspace : undefined;
  const listData = dataOf(list.state);

  function run(kind: NonNullable<typeof busy>, task: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(kind);
    void task().finally(() => {
      running.current = false;
      setBusy(null);
    });
  }

  function connectionAction(action: "set" | "check" | "clear", token?: string) {
    setTokenError(undefined);
    setChecked(false);
    run("connection", async () => {
      try {
        const next = await coderConnectionAction(action, token);
        setOverride(next);
        setTokenDialog(null);
        setChecked(action === "check");
        if (action !== "check" || (next.configured && next.problem)) {
          setView({ kind: "list" });
          setNotice(undefined);
          list.reload();
        }
      } catch (error) {
        setTokenError(
          (action === "check" ? undefined : vaultWriteUnknownText(error)) ??
            coderError(error, "Could not change your Coder connection."),
        );
      }
    });
  }

  function navigate(next: View) {
    if (running.current || availableProposal.current) return;
    setNotice(undefined);
    setView(next);
  }

  function prepare(input: CoderPrepare) {
    if (availableProposal.current) return;
    setNotice(undefined);
    run("prepare", async () => {
      try {
        const prepared = await coderApi.prepare(input);
        // List selection, configuration and connection are locked throughout
        // prepare. Keep this object untouched through the confirmation click.
        availableProposal.current = prepared;
        setProposal(prepared);
      } catch (error) {
        setNotice({
          ok: false,
          message:
            error instanceof Error
              ? error.message
              : "Could not prepare this change.",
        });
      }
    });
  }

  function mutate(work: () => Promise<string>, preserveDraftOnRefusal = false) {
    setNotice(undefined);
    run("write", async () => {
      let keepDraft = false;
      try {
        setNotice({ ok: true, message: await work() });
      } catch (error) {
        keepDraft =
          preserveDraftOnRefusal &&
          error instanceof RecoverableCoderApplyRefusal;
        setNotice({
          ok: false,
          message:
            error instanceof Error
              ? error.message
              : "Coder may have accepted this. Check the workspace before trying again.",
        });
      } finally {
        // Keep only the editor, never the confirmation. The next Review
        // must prepare a new proposal from current Coder state.
        setProposal(undefined);
        if (!keepDraft) {
          setView({ kind: "list" });
          list.reload();
        }
      }
    });
  }

  function applyProposal(expectedName: string) {
    if (
      running.current ||
      !proposal ||
      availableProposal.current !== proposal ||
      (proposal.operation === "delete" &&
        expectedName !== proposal.workspaceName)
    )
      return;
    const displayed = proposal;
    availableProposal.current = undefined;
    const preserveDraftOnRefusal =
      displayed.operation === "create" || displayed.operation === "configure";
    mutate(async () => {
      const answer = await coderApi.apply(displayed, expectedName);
      const target = answer.workspaceName;
      const build = `build #${answer.build.number}`;
      switch (displayed.impact) {
        case "create_start":
          return `Creation of ${target} queued (${build}). Check that it started.`;
        case "start_version":
          return `Start of ${target} at ${displayed.toVersion.name} with the new values queued (${build}). Check that it started.`;
        case "restart_active":
          return `Stop of ${target} queued (${build}). Coder starts it at the template's active version only after the stop succeeds; check that it started.`;
        case "stop":
          return `Stop of ${target} queued (${build}).`;
        case "delete":
          return `Deletion of ${target} queued (${build}). A successful deletion destroys the workspace and its disk. Check that it is gone.`;
      }
    }, preserveDraftOnRefusal);
  }

  if (!connection && status.status !== "error") return null;
  const disabled = busy !== null || proposal !== undefined;
  return (
    <section
      aria-label="Coder workspaces"
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
    >
      <h2 className="-mx-5 border-b border-border px-5 pb-3 text-base font-semibold">
        Coder workspaces
      </h2>
      {status.status === "error" && override === undefined ? (
        <ErrorNote
          message={coderMessage(status.error)}
          onRetry={reloadStatus}
        />
      ) : null}
      {connection?.configured ? (
        <div role="list" aria-label="Coder connection">
          <GatewayRow
            title={
              "username" in connection && !connection.problem
                ? `Connected as ${connection.username}`
                : "Coder token stored"
            }
            status={
              <Badge variant={connection.problem ? "warning" : "success"}>
                {connection.problem ? "Not usable" : "Stored"}
              </Badge>
            }
            subtitle={
              checked && !connection.problem
                ? "Coder accepted this token."
                : undefined
            }
            menuLabel="More actions for the Coder token"
            menu={[
              {
                id: "check",
                label: "Check",
                icon: <RefreshCw />,
                disabled,
                onSelect: () => connectionAction("check"),
              },
              {
                id: "replace",
                label: "Replace",
                icon: <KeyRound />,
                disabled,
                onSelect: () => {
                  setTokenError(undefined);
                  setTokenDialog("set");
                },
              },
              {
                id: "clear",
                label: "Remove",
                icon: <Trash2 />,
                destructive: true,
                disabled,
                onSelect: () => {
                  setTokenError(undefined);
                  setTokenDialog("clear");
                },
              },
            ]}
          />
        </div>
      ) : connection ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            Connect your own Coder account to manage the workspaces you own.
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setTokenError(undefined);
              setTokenDialog("set");
            }}
          >
            Connect Coder
          </Button>
        </div>
      ) : null}
      {connection?.configured && connection.problem ? (
        <p className="text-sm text-muted-foreground">
          {connectionProblem[connection.problem]}
        </p>
      ) : null}
      {busy === "connection" && !tokenDialog ? (
        <p role="status" className="text-sm text-muted-foreground">
          Checking the token with Coder…
        </p>
      ) : null}
      {tokenError && !tokenDialog ? <ErrorNote message={tokenError} /> : null}
      {tokenDialog === "set" ? (
        <CoderTokenDialog
          replacing={connection?.configured === true}
          busy={busy === "connection"}
          error={tokenError}
          onCancel={() => {
            if (!running.current) setTokenDialog(null);
          }}
          onSave={(token) => connectionAction("set", token)}
        />
      ) : null}
      {tokenDialog === "clear" ? (
        <ConfirmDialog
          title="Remove the Coder token?"
          body="The gateway removes its copy of the token. To revoke the token itself, delete it in Coder. This does not change any workspaces."
          danger
          confirmLabel="Remove token"
          busy={busy === "connection"}
          error={tokenError ?? null}
          onCancel={() => setTokenDialog(null)}
          onConfirm={() => connectionAction("clear")}
        />
      ) : null}

      {usable ? (
        <div className="grid min-w-0 gap-4 border-t border-border pt-4">
          {notice ? (
            notice.ok ? (
              <p role="status" className="text-sm wrap-anywhere">
                {notice.message}
              </p>
            ) : (
              <ErrorNote message={notice.message} />
            )
          ) : null}
          {view.kind === "list" ? (
            <>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  disabled={disabled}
                  onClick={() => navigate({ kind: "create" })}
                >
                  New workspace
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={disabled || list.state.status === "refreshing"}
                  onClick={list.reload}
                >
                  <RefreshCw />
                  Refresh workspaces
                </Button>
              </div>
              {list.state.status === "error" ? (
                <ErrorNote message={list.state.error} />
              ) : null}
              {list.state.status === "loading" ? (
                <PaneLoading label="Loading workspaces…" />
              ) : null}
              {listData?.truncated ? (
                <p className="text-sm text-muted-foreground">
                  Showing at most the first 100 workspaces.
                </p>
              ) : null}
              {listData?.workspaces.length ? (
                <ul
                  aria-label="Owned Coder workspaces"
                  className="divide-y divide-border"
                >
                  {listData.workspaces.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3"
                    >
                      <div className="min-w-0 flex-1 basis-36 wrap-anywhere">
                        <p className="text-sm font-medium">{item.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.templateDisplayName || item.templateName} /{" "}
                          {item.latestBuild.versionName}
                        </p>
                      </div>
                      <WorkspaceState workspace={item} />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        aria-label={`Inspect ${item.name}`}
                        onClick={() =>
                          navigate({
                            kind: "workspace",
                            id: item.id,
                            configuring: false,
                          })
                        }
                      >
                        Inspect
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : listData ? (
                <EmptyBox>No owned Coder workspaces.</EmptyBox>
              ) : null}
            </>
          ) : (
            <div className="flex justify-start">
              <Button
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() => navigate({ kind: "list" })}
              >
                Back to workspaces
              </Button>
            </div>
          )}
          {view.kind === "create" ? (
            <>
              <h3 className="text-sm font-semibold">New workspace</h3>
              <GatewayCoderEditor busy={disabled} onReview={prepare} />
            </>
          ) : null}
          {view.kind === "workspace" ? (
            <>
              {detail.state.status === "error" ? (
                <ErrorNote
                  message={detail.state.error}
                  onRetry={detail.reload}
                />
              ) : null}
              {detail.state.status === "loading" ||
              detail.state.status === "refreshing" ? (
                <PaneLoading label="Inspecting workspace…" />
              ) : null}
              {workspace && view.configuring ? (
                <>
                  <h3 className="text-sm font-semibold wrap-anywhere">
                    Configure {workspace.name}
                  </h3>
                  <GatewayCoderEditor
                    key={workspace.id}
                    workspace={workspace}
                    busy={disabled}
                    onReview={prepare}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    className="justify-self-start"
                    disabled={disabled}
                    onClick={() => navigate({ ...view, configuring: false })}
                  >
                    Cancel configuration
                  </Button>
                </>
              ) : workspace ? (
                <WorkspaceDetails
                  key={workspace.id}
                  workspace={workspace}
                  disabled={disabled}
                  onRefresh={detail.reload}
                  onConfigure={() => navigate({ ...view, configuring: true })}
                  onPrepare={(operation) =>
                    prepare({ operation, workspaceId: workspace.id })
                  }
                  onStart={() =>
                    mutate(async () => {
                      const answer = await coderApi.start(workspace.id);
                      return `Start queued for ${answer.workspaceName} (build #${answer.build.number}). Check that it is running.`;
                    })
                  }
                  onExtend={(hours) =>
                    mutate(async () => {
                      const answer = await coderApi.extend(workspace.id, hours);
                      return `Deadline for ${answer.workspaceName} moved to ${dateOf(answer.deadline)}.`;
                    })
                  }
                />
              ) : null}
            </>
          ) : null}
          {busy === "prepare" ? (
            <p role="status" className="text-sm text-muted-foreground">
              Preparing a proposal…
            </p>
          ) : null}
          {busy === "write" && !proposal ? (
            <p role="status" className="text-sm text-muted-foreground">
              Waiting for Coder…
            </p>
          ) : null}
        </div>
      ) : null}
      {proposal ? (
        <GatewayCoderConfirm
          proposal={proposal}
          busy={busy === "write"}
          onCancel={() => {
            availableProposal.current = undefined;
            setProposal(undefined);
          }}
          onApply={applyProposal}
        />
      ) : null}
    </section>
  );
}

function WorkspaceState({ workspace }: { workspace: CoderWorkspace }) {
  const { status } = workspace.latestBuild;
  return (
    <Badge
      variant={
        status === "running"
          ? "success"
          : status === "failed"
            ? "warning"
            : "secondary"
      }
    >
      {workspace.dormant ? `${status}, dormant` : status}
    </Badge>
  );
}

function WorkspaceDetails({
  workspace,
  disabled,
  onRefresh,
  onConfigure,
  onPrepare,
  onStart,
  onExtend,
}: {
  workspace: CoderWorkspace;
  disabled: boolean;
  onRefresh: () => void;
  onConfigure: () => void;
  onPrepare: (operation: "stop" | "delete") => void;
  onStart: () => void;
  onExtend: (hours: number) => void;
}) {
  const [hours, setHours] = useState("1");
  const build = workspace.latestBuild;
  const isRunning = build.status === "running";
  const isStopped = build.status === "stopped";
  const failedStart =
    (build.status === "failed" || build.status === "canceled") &&
    build.transition === "start";
  const activeRequired =
    workspace.outdated &&
    (workspace.requireActiveVersion || workspace.automaticUpdates === "always");
  const canDelete =
    isRunning ||
    isStopped ||
    build.status === "failed" ||
    build.status === "canceled";
  const extendHours = Number(hours);
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold wrap-anywhere">
          {workspace.name}
        </h3>
        <WorkspaceState workspace={workspace} />
      </div>
      <dl className="grid gap-1 text-sm wrap-anywhere">
        <div>
          <dt className="inline font-medium">Template: </dt>
          <dd className="inline">
            {workspace.templateDisplayName || workspace.templateName}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Version: </dt>
          <dd className="inline">
            {build.versionName}
            {workspace.outdated ? " (outdated)" : ""}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Latest build: </dt>
          <dd className="inline">
            #{build.number}, {build.transition}, {dateOf(build.createdAt)}
          </dd>
        </div>
        {build.deadline ? (
          <div>
            <dt className="inline font-medium">Deadline: </dt>
            <dd className="inline">{dateOf(build.deadline)}</dd>
          </div>
        ) : null}
        {build.maxDeadline ? (
          <div>
            <dt className="inline font-medium">Latest allowed deadline: </dt>
            <dd className="inline">{dateOf(build.maxDeadline)}</dd>
          </div>
        ) : null}
      </dl>
      {workspace.dormant ? (
        <p className="text-sm text-muted-foreground">
          Clear dormancy in Coder before starting or configuring this workspace.
        </p>
      ) : null}
      {isStopped && activeRequired ? (
        <p className="text-sm text-muted-foreground">
          Start would update this workspace. Use Configure to review the active
          version first.
        </p>
      ) : null}
      {failedStart ? (
        <p className="text-sm text-muted-foreground">
          Stop the failed build before starting again.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={onRefresh}
        >
          Refresh details
        </Button>
        {isStopped && !workspace.dormant && !activeRequired ? (
          <Button type="button" disabled={disabled} onClick={onStart}>
            Start
          </Button>
        ) : null}
        {(isStopped || isRunning) && !workspace.dormant ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={onConfigure}
          >
            Configure
          </Button>
        ) : null}
        {isRunning || failedStart ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => onPrepare("stop")}
          >
            Review stop
          </Button>
        ) : null}
        {canDelete ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => onPrepare("delete")}
          >
            Review deletion
          </Button>
        ) : null}
      </div>
      {isRunning && build.transition === "start" && build.deadline ? (
        <div className="flex flex-wrap items-end gap-2">
          <Field className="w-36">
            <FieldLabel htmlFor="coder-extend-hours">
              Extend by hours
            </FieldLabel>
            <Input
              id="coder-extend-hours"
              type="number"
              min="1"
              max="24"
              step="1"
              value={hours}
              disabled={disabled}
              onChange={(event) => setHours(event.currentTarget.value)}
            />
          </Field>
          <Button
            type="button"
            variant="outline"
            disabled={
              disabled ||
              !Number.isInteger(extendHours) ||
              extendHours < 1 ||
              extendHours > 24
            }
            onClick={() => onExtend(extendHours)}
          >
            Extend deadline
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function CoderTokenDialog({
  replacing,
  busy,
  error,
  onCancel,
  onSave,
}: {
  replacing: boolean;
  busy: boolean;
  error: string | undefined;
  onCancel: () => void;
  onSave: (token: string) => void;
}) {
  const [token, setToken] = useState("");
  const title = replacing ? "Replace Coder token" : "Connect Coder";
  const save = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = token.trim();
    if (busy || !value) return;
    setToken("");
    onSave(value);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogContent aria-label={title} showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Create a personal access token in Coder with only the permissions
            you need. The gateway checks and stores it in the vault, and never
            shows it again.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={save}>
          <Field>
            <FieldLabel htmlFor="coder-token">Coder access token</FieldLabel>
            <Input
              id="coder-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={255}
              disabled={busy}
              value={token}
              onChange={(event) => setToken(event.currentTarget.value)}
            />
          </Field>
          {error ? <ErrorNote message={error} /> : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button type="submit" busy={busy} disabled={!token.trim()}>
              {replacing ? "Replace token" : "Connect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
