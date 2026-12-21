import { useEffect, useRef, useState, type ReactNode } from "react";
import { ClipboardList, RotateCw, Trash2 } from "lucide-react";
import type {
  CleanupEvidenceSample,
  CleanupReportDetails,
  CleanupReportPullRequest,
  CleanupReportRef,
  CleanupReportReviewNote,
  SessionListItem,
  WorktreeCleanupReport,
} from "@assistant/shared";
import {
  pullRequestPath,
  taskPath,
  worktreePath,
} from "../../hooks/useSessionRouting.ts";
import { useFetchState } from "../../hooks/useFetchState.ts";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../../lib/loadState.ts";
import { sessionPath } from "../../lib/sessionRoutes.ts";
import { workflowRunPath } from "../../lib/workflowRunRoutes.ts";
import { fetchWorktreeCleanupReport } from "../../lib/worktrees.ts";
import { ErrorNote, Skeleton } from "../common/load.tsx";
import { PageHeader, type PageHeaderBack } from "../PageHeader.tsx";
import { Button } from "../ui/button.tsx";
import { useWorktreeRetire } from "./useWorktreeRetire.tsx";

type Report = Extract<WorktreeCleanupReport, { status: "inspected" }>;
type Navigate = (path: string) => void;
const MAX_AGE_MS = 60_000;

const clock = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

function Time({ value }: { value: number }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <>time unknown</>;
  return <time dateTime={date.toISOString()}>{clock.format(date)}</time>;
}

function ReportLink({
  href,
  navigate,
  children,
}: {
  href: string;
  navigate: Navigate;
  children: ReactNode;
}) {
  return (
    <a
      className="break-words text-primary underline decoration-border underline-offset-4 hover:decoration-current"
      href={href}
      onClick={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="break-all font-mono text-xs">{children}</code>;
}

function Count({ evidence }: { evidence: CleanupEvidenceSample<unknown> }) {
  return (
    <>
      {evidence.partial && evidence.count > 0 ? "At least " : ""}
      {evidence.count || (evidence.partial ? "Unknown" : 0)}
    </>
  );
}

function Sample<T>({
  evidence,
  render,
}: {
  evidence: CleanupEvidenceSample<T>;
  render: (item: T) => ReactNode;
}) {
  const omitted = evidence.count - evidence.sample.length;
  return (
    <>
      {evidence.sample.length > 0 ? (
        <ul className="space-y-0.5">
          {evidence.sample.map((item, index) => (
            <li key={index}>{render(item)}</li>
          ))}
        </ul>
      ) : null}
      {omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          {omitted} more not shown.
        </p>
      ) : null}
      {evidence.partial ? (
        <p className="text-xs text-muted-foreground">
          The read was incomplete.
        </p>
      ) : null}
    </>
  );
}

function EvidenceGroup<T>({
  label,
  evidence,
  render,
}: {
  label: string;
  evidence: CleanupEvidenceSample<T>;
  render: (item: T) => ReactNode;
}) {
  return (
    <li className="space-y-1">
      <p className="font-medium">
        {label}: <Count evidence={evidence} />
      </p>
      <Sample evidence={evidence} render={render} />
    </li>
  );
}

function Notes({
  notes,
  report,
  navigate,
}: {
  notes: NonNullable<CleanupReportDetails["notes"]>;
  report: Report;
  navigate: Navigate;
}) {
  const render = (worktreeId: string) => (note: CleanupReportReviewNote) =>
    note.path ? (
      <ReportLink
        href={worktreePath(worktreeId, "changes", { path: note.path })}
        navigate={navigate}
      >
        <Code>
          {note.path}
          {note.line ? `:${note.line}` : ""}
        </Code>
      </ReportLink>
    ) : (
      <Code>{note.id}</Code>
    );
  return (
    <ul className="space-y-2">
      {notes.threads.count > 0 ? (
        <EvidenceGroup
          label="Local review threads"
          evidence={notes.threads}
          render={render(report.worktreeId)}
        />
      ) : null}
      {notes.reviewSets.count > 0 ? (
        <EvidenceGroup
          label="Local review sets"
          evidence={notes.reviewSets}
          render={render(report.worktreeId)}
        />
      ) : null}
      {notes.mainThreads.count > 0 ? (
        <EvidenceGroup
          label="Main checkout threads attached to this branch"
          evidence={notes.mainThreads}
          render={render(`main:${report.details.projectId}`)}
        />
      ) : null}
    </ul>
  );
}

const CONTENT_LABELS = {
  tracked: "Modified or staged paths",
  untracked: "Untracked paths",
  ignored: "Ignored paths outside known caches",
  unaccounted: "Paths Git status cannot account for",
  submodules: "Populated submodules",
} as const;

function Losses({ report, navigate }: { report: Report; navigate: Navigate }) {
  const {
    content,
    checkout,
    details: { notes },
  } = report;
  const losses =
    content &&
    Object.keys(CONTENT_LABELS).some(
      (key) => content[key as keyof typeof CONTENT_LABELS].count > 0,
    );
  const incomplete =
    !content || Object.values(content).some(({ partial }) => partial);
  const noteLoss =
    notes &&
    notes.threads.count + notes.reviewSets.count + notes.mainThreads.count > 0;
  const knownLosses = Boolean(losses || noteLoss);
  const headline = knownLosses
    ? losses && noteLoss
      ? "Local files and review notes could be lost."
      : losses
        ? "Local files could be lost."
        : "Local review notes could be lost."
    : checkout === "missing"
      ? "The registered folder is missing."
      : incomplete || !notes || checkout !== "on-branch"
        ? "Some local work could not be checked."
        : "No checkout-only edits or review notes were found.";
  return (
    <section
      aria-labelledby="cleanup-losses"
      className={`space-y-3 border-l-2 pl-4 ${knownLosses || incomplete ? "border-warning" : "border-border"}`}
    >
      <h2 id="cleanup-losses" className="text-sm font-semibold">
        What would be lost?
      </h2>
      <p className="text-xl font-semibold tracking-tight">{headline}</p>
      {checkout === "off-branch" ? (
        <p>
          HEAD is detached or differs from the managed branch. Keeping the
          branch may not keep the checked-out commits.
        </p>
      ) : null}
      {checkout === "missing" ? (
        <p>
          The check cannot say what was in the folder. Any branch evidence below
          is for the branch still on disk, not the missing checkout.
        </p>
      ) : null}
      {checkout !== "missing" && incomplete ? (
        <p>
          The file check was incomplete. A missing count does not mean there is
          nothing to lose.
        </p>
      ) : null}
      {content ? (
        <ul className="space-y-2">
          {(Object.keys(CONTENT_LABELS) as Array<keyof typeof CONTENT_LABELS>)
            .filter((key) => content[key].count > 0 || content[key].partial)
            .map((key) => (
              <EvidenceGroup
                key={key}
                label={CONTENT_LABELS[key]}
                evidence={content[key]}
                render={(name) => <Code>{name}</Code>}
              />
            ))}
        </ul>
      ) : null}
      {content && content.submodules.count > 0 ? (
        <p>
          The ref check covers the parent repository. Submodules can hold
          separate local commits and branches.
        </p>
      ) : null}
      {!notes ? (
        <p>Local review notes could not be checked.</p>
      ) : noteLoss ? (
        <Notes notes={notes} report={report} navigate={navigate} />
      ) : null}
      <p>
        {report.preservation === "remote-history"
          ? "A remote held the exact branch history when checked. That does not preserve changes or notes listed here."
          : report.preservation === "delivered"
            ? "The branch work was delivered, but the original branch commits are not verified on a remote ref."
            : report.preservation === "local-base"
              ? "The branch commits are in another local branch. No upstream copy was verified."
              : "Deleting the local branch could lose committed work that has no verified copy."}
      </p>
    </section>
  );
}

const PRESERVATION: Record<Report["preservation"], string> = {
  "remote-history": "Exact commit history on a remote",
  delivered: "Work delivered into a pull request base",
  "local-base": "Exact history in another local branch",
  partial: "Only part of the work has a verified copy",
  "unverified-copy": "No copy of the full branch verified",
  unknown: "Preservation could not be verified",
};

const RELATION: Record<CleanupReportRef["relation"], string> = {
  contains: "contains the branch tip",
  behind: "holds earlier history, not the tip",
  diverged: "does not contain the tip in the readable history",
  unreadable: "could not compare commits",
  absent: "not advertised",
};

function RefLine({ ref }: { ref: CleanupReportRef }) {
  return (
    <>
      <Code>{ref.ref}</Code>
      {ref.tip ? (
        <>
          {" "}
          at <Code>{ref.tip}</Code>
        </>
      ) : null}
      : {RELATION[ref.relation]}.
    </>
  );
}

function Preservation({ report }: { report: Report }) {
  const {
    remotes,
    localBase,
    details: { pullRequests },
    commits,
  } = report;
  const exact =
    remotes?.sample.flatMap((remote) =>
      remote.refs
        .filter((ref) => ref.relation === "contains")
        .map((ref) => ({ remote, ref })),
    ) ?? [];
  return (
    <section
      aria-labelledby="cleanup-preservation"
      className="space-y-3 border-t border-border pt-4"
    >
      <h2 id="cleanup-preservation" className="text-sm font-semibold">
        Where is the work preserved?
      </h2>
      <p className="text-xl font-semibold tracking-tight">
        {PRESERVATION[report.preservation]}
      </p>
      <dl className="space-y-1 text-muted-foreground">
        <div>
          <dt className="inline">Managed branch </dt>
          <dd className="inline">
            <Code>{report.details.branch}</Code>:{" "}
            {report.branchTip ? <Code>{report.branchTip}</Code> : "tip unknown"}
          </dd>
        </div>
        <div>
          <dt className="inline">Checked-out HEAD </dt>
          <dd className="inline">
            {report.head ? <Code>{report.head}</Code> : "unknown"}
            {report.headRef ? (
              <>
                {" "}
                on <Code>{report.headRef}</Code>
              </>
            ) : null}
          </dd>
        </div>
      </dl>
      {exact.length > 0 ? (
        <>
          <ul className="space-y-2">
            {exact.slice(0, 4).map(({ remote, ref }) => (
              <li key={`${remote.name}:${ref.ref}`}>
                <p className="font-medium">
                  {remote.name}
                  {remote.baseRef === ref.ref ? " (remote base)" : ""}
                  {remote.local ? " in a separate local repository" : ""}
                </p>
                <RefLine ref={ref} />
              </li>
            ))}
          </ul>
          <p>
            The remotes advertised these refs during this check. They can move
            or be deleted.
          </p>
        </>
      ) : null}
      {pullRequests.sample
        .filter((pr) => pr.delivered)
        .map((pr, index) => (
          <p key={index}>
            The provider confirmed {pr.repositoryKey} #{pr.number} merged{" "}
            <Code>{pr.current?.head}</Code> into{" "}
            <Code>{pr.current?.baseBranch}</Code>.{" "}
            {pr.delivered === "earlier"
              ? "The local branch has later commits this merge does not cover."
              : "This is evidence of delivery, including a squash; it does not prove the original commits remain upstream."}
          </p>
        ))}
      {localBase ? (
        <p>
          Local base: <RefLine ref={localBase} /> A local base is not upstream.
        </p>
      ) : null}
      {commits ? (
        <div className="space-y-1">
          <p>
            {commits.count} {commits.count === 1 ? "commit" : "commits"} outside
            the checked local base.
            {commits.count > 0 && report.outsideCheckedRefs !== undefined
              ? report.outsideCheckedRefs === 0
                ? " All were found in the readable remote refs checked here."
                : ` ${report.outsideCheckedRefs} not found in the readable remote refs checked here.`
              : ""}
          </p>
          {commits.count > 0 ? (
            <details>
              <summary className="cursor-pointer font-medium">
                Commit IDs outside the local base
              </summary>
              <Sample evidence={commits} render={(id) => <Code>{id}</Code>} />
            </details>
          ) : null}
        </div>
      ) : (
        <p>A commit count against the local base is unavailable.</p>
      )}
      {!remotes ? (
        <p>No fresh remote comparison is available.</p>
      ) : remotes.count === 0 ? (
        <p>No named fetch remotes are configured.</p>
      ) : (
        <>
          <ul className="space-y-1">
            {remotes.sample
              .filter(
                ({ state, unreadableHeads }) =>
                  state !== "checked" || !!unreadableHeads,
              )
              .map((remote, index) => (
                <li key={index}>
                  <strong className="font-medium">{remote.name}.</strong>{" "}
                  {remote.state === "self"
                    ? "Points into this same repository. It is not a second copy."
                    : remote.state === "unreachable"
                      ? "Could not verify an advertisement. Cached tracking refs do not count."
                      : remote.state === "shared-objects"
                        ? "Uses shared object storage. An independent copy was not verified."
                        : remote.state === "limited"
                          ? "Only some advertised heads could be checked."
                          : "Advertised heads read."}
                  {remote.unreadableHeads
                    ? ` ${remote.unreadableHeads} advertised ${remote.unreadableHeads === 1 ? "head has" : "heads have"} unreadable local history.`
                    : ""}
                </li>
              ))}
          </ul>
          {remotes.count > remotes.sample.length ? (
            <p>
              {remotes.count - remotes.sample.length} additional remotes were
              not checked.
            </p>
          ) : null}
          <details className="space-y-2">
            <summary className="cursor-pointer font-medium">
              Remote refs checked
            </summary>
            {remotes.sample.map((remote, index) => (
              <div
                key={index}
                className="space-y-1 border-b border-border pb-2"
              >
                <p className="font-medium">
                  {remote.name}{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    <Time value={remote.checkedAt} />
                  </span>
                </p>
                {remote.refs.length > 0 ? (
                  <ul className="space-y-1">
                    {remote.refs.map((ref) => (
                      <li key={ref.ref}>
                        <RefLine ref={ref} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No refs used for comparison.</p>
                )}
                {remote.otherHeads ? (
                  <p>
                    {remote.otherHeads} more advertised heads were not compared.
                  </p>
                ) : null}
              </div>
            ))}
          </details>
        </>
      )}
      <p className="text-muted-foreground">
        The check covers named fetch remotes. It cannot prove the work is absent
        everywhere.
      </p>
    </section>
  );
}

const PURPOSE_SOURCE: Record<
  NonNullable<CleanupReportDetails["purposeSource"]>,
  string
> = {
  "pull-request-checkout": "Pull Request checkout",
  agent: "agent request",
  "first-send": "first session message",
  "workflow-run": "workflow run",
  dialog: "worktree dialog",
};

function PullRequest({
  pr,
  projectId,
  navigate,
}: {
  pr: CleanupReportPullRequest;
  projectId: string;
  navigate: Navigate;
}) {
  const label = pr.number
    ? `${pr.repositoryKey ?? "Repository unknown"} #${pr.number}`
    : "Pull request card without a number";
  const source =
    pr.source === "card"
      ? "Recorded card"
      : pr.source === "inventory"
        ? "Inventory snapshot"
        : "Recorded purpose";
  const target =
    pr.provider && pr.repositoryKey && pr.number
      ? {
          projectId,
          provider: pr.provider,
          repositoryKey: pr.repositoryKey,
          number: pr.number,
        }
      : undefined;
  return (
    <div className="space-y-1">
      <p>
        {target ? (
          <ReportLink href={pullRequestPath(target)} navigate={navigate}>
            {label}
          </ReportLink>
        ) : (
          label
        )}
        {pr.url ? (
          <>
            {" "}
            <a
              className="text-primary underline-offset-4 hover:underline"
              href={pr.url}
              target="_blank"
              rel="noreferrer"
            >
              Open on {pr.provider === "forgejo" ? "Forgejo" : "GitHub"}
            </a>
          </>
        ) : null}
      </p>
      <p className="text-muted-foreground">
        {source}
        {pr.viaBaseCheckout ? " for the base checkout" : ""}: {pr.state}
        {pr.observedAt !== undefined ? (
          <>
            {" "}
            as of <Time value={pr.observedAt} />
          </>
        ) : null}
        {pr.observedHead ? (
          <>
            . Head <Code>{pr.observedHead}</Code>
          </>
        ) : null}
        .
      </p>
      {pr.current ? (
        <p>
          Provider check: {pr.current.state} as of{" "}
          <Time value={pr.current.at} />. Head <Code>{pr.current.head}</Code>
          {pr.current.baseBranch ? (
            <>
              {" "}
              into <Code>{pr.current.baseBranch}</Code>
            </>
          ) : null}
          .
        </p>
      ) : (
        <p>
          {pr.currentUnavailable
            ? "The current provider state could not be verified."
            : "The current provider state was not checked."}
        </p>
      )}
    </div>
  );
}

function Activity({
  details,
  advisory,
  navigate,
}: {
  details: CleanupReportDetails;
  advisory?: string | undefined;
  navigate: Navigate;
}) {
  return (
    <section
      aria-labelledby="cleanup-activity"
      className="space-y-3 border-t border-border pt-4"
    >
      <h2 id="cleanup-activity" className="text-lg font-semibold">
        Use and activity
      </h2>
      <p>
        {advisory ? `Queue at last refresh: ${advisory}. ` : ""}The queue is
        advisory. A checkout can be in use even when the branch is preserved,
        and a quiet checkout can hold the only copy.
      </p>
      {details.blockers.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5">
          {details.blockers.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : (
        <p>
          No live-use signal was found in the records checked. The removal
          dialog makes its own checks.
        </p>
      )}
      <dl className="space-y-1 text-muted-foreground">
        <div>
          <dt className="inline">Purpose: </dt>
          <dd className="inline">
            {details.purpose === "unknown"
              ? "unknown"
              : `${details.purpose} (${details.purposeRecorded ? "recorded" : "inferred"}${details.purposeSource ? ` via ${PURPOSE_SOURCE[details.purposeSource]}` : ""})`}
          </dd>
        </div>
        <div>
          <dt className="inline">Creator: </dt>
          <dd className="inline">
            {details.creatorId ? (
              <ReportLink
                href={sessionPath(details.creatorId)}
                navigate={navigate}
              >
                {details.sessions.sample.find(
                  ({ id }) => id === details.creatorId,
                )?.title || details.creatorId}
              </ReportLink>
            ) : (
              "no creator session recorded"
            )}
          </dd>
        </div>
        <div>
          <dt className="inline">Created: </dt>
          <dd className="inline">
            <Time value={details.createdAt} />
          </dd>
        </div>
        <div>
          <dt className="inline">Last recorded activity: </dt>
          <dd className="inline">
            <Time value={details.lastActivityAt} />
          </dd>
        </div>
      </dl>
      <ul className="space-y-3">
        <EvidenceGroup
          label="Related sessions"
          evidence={details.sessions}
          render={(session) => (
            <>
              <ReportLink href={sessionPath(session.id)} navigate={navigate}>
                {session.title || session.id}
              </ReportLink>{" "}
              <span className="text-muted-foreground">
                ({session.role},{" "}
                {session.state === "unknown" ? "state unknown" : session.state})
              </span>
            </>
          )}
        />
        <EvidenceGroup
          label="Linked Tasks"
          evidence={details.tasks}
          render={(id) => (
            <ReportLink href={taskPath(id)} navigate={navigate}>
              Task-{id}
            </ReportLink>
          )}
        />
        <EvidenceGroup
          label="Workflow runs"
          evidence={details.workflows}
          render={(run) => (
            <>
              <ReportLink
                href={workflowRunPath(String(run.taskId), String(run.id))}
                navigate={navigate}
              >
                {run.recipe} #{run.id}
              </ReportLink>{" "}
              ({run.state})
            </>
          )}
        />
      </ul>
      <h3 className="font-semibold">Pull requests</h3>
      {details.pullRequests.count > 0 ? (
        <Sample
          evidence={details.pullRequests}
          render={(pr) => (
            <PullRequest
              pr={pr}
              projectId={details.projectId}
              navigate={navigate}
            />
          )}
        />
      ) : (
        <p>
          No related pull request in the records checked.{" "}
          {details.inventoryObservedAt !== undefined ? (
            <>
              Inventory as of <Time value={details.inventoryObservedAt} />.
            </>
          ) : (
            "No provider inventory is available."
          )}
        </p>
      )}
    </section>
  );
}

function RemovalConsequences({ report }: { report: Report }) {
  return (
    <ul className="list-disc space-y-1 pl-5">
      <li>
        The checkout folder <Code>{report.details.path}</Code> is removed, with
        its local files and review threads and sets.
      </li>
      <li>
        If you also delete the local branch, its ref goes away. Main checkout
        threads attached to that branch are purged when branch deletion is
        verified. Keeping the branch keeps its ref and those threads.
      </li>
      <li>
        Sessions working here can be settled out of the inbox; their
        conversations and links remain. Running or waiting sessions can refuse
        removal.
      </li>
      <li>
        Tasks, workflow history, pull requests and remote refs are not deleted
        by this action.
      </li>
    </ul>
  );
}

interface PageProps {
  back?: PageHeaderBack | undefined;
  worktreeId: string;
  state: LoadState<WorktreeCleanupReport>;
  stale?: boolean;
  advisory?: string | undefined;
  onReload: () => void;
  navigate: Navigate;
  removal?: (report: Report, disabled: boolean) => ReactNode;
}

/** The report's read-only presentation, also used by isolated previews. */
export function WorktreeCleanupReportPage({
  back,
  worktreeId,
  state,
  stale = false,
  advisory,
  onReload,
  navigate,
  removal,
}: PageProps) {
  const data = dataOf(state);
  const answer = data?.worktreeId === worktreeId ? data : undefined;
  const report = answer?.status === "inspected" ? answer : undefined;
  const error = errorOf(state);
  const pending = isPending(state);
  const disabled = pending || stale || !!error;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        back={back}
        icon={<ClipboardList size={16} />}
        title="Cleanup report"
        subtitle={report?.details.branch}
        objectOverflow={false}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-5 text-sm sm:px-6 sm:py-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground" aria-live="polite">
              {pending ? (
                "Checking this worktree…"
              ) : answer ? (
                <>
                  Check started <Time value={answer.checkedAt} />.
                </>
              ) : null}
              {report && disabled
                ? " Showing earlier evidence. Do not rely on it for removal."
                : null}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {report ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => navigate(worktreePath(worktreeId))}
                >
                  Open worktree
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                busy={pending}
                onClick={onReload}
              >
                <RotateCw aria-hidden /> Recheck
              </Button>
            </div>
          </div>
          {error ? <ErrorNote message={error} onRetry={onReload} /> : null}
          {pending && !answer ? <Skeleton className="h-28" /> : null}
          {answer?.status === "unavailable" ? (
            <p>This spawned worktree is no longer available.</p>
          ) : null}
          {answer?.status === "changed" ? (
            <ErrorNote
              message="The checkout or its branch changed during the check. Recheck before relying on its evidence."
              onRetry={onReload}
            />
          ) : null}
          {report ? (
            <>
              <Losses report={report} navigate={navigate} />
              <Preservation report={report} />
              <Activity
                details={report.details}
                advisory={advisory}
                navigate={navigate}
              />
              <section
                aria-labelledby="cleanup-removal"
                className="space-y-3 border-t border-border pt-4"
              >
                <h2 id="cleanup-removal" className="text-lg font-semibold">
                  Remove worktree
                </h2>
                <RemovalConsequences report={report} />
                <p>
                  The report does not authorize removal. The confirmation checks
                  the worktree again.
                </p>
                {removal?.(report, disabled)}
              </section>
            </>
          ) : null}
        </article>
      </div>
    </div>
  );
}

interface ScreenProps extends Omit<
  PageProps,
  "state" | "stale" | "onReload" | "removal"
> {
  registryMarker: string;
  sessions: SessionListItem[];
  sessionsFresh: boolean;
}

export function WorktreeCleanupReportScreen({
  registryMarker,
  sessions,
  sessionsFresh,
  ...props
}: ScreenProps) {
  const { state, reload } = useFetchState(
    props.worktreeId,
    fetchWorktreeCleanupReport,
  );
  const data = dataOf(state);
  const checkedAt = data?.checkedAt;
  const [expired, setExpired] = useState<number>();
  const registry = useRef(registryMarker);
  const invalidated = registry.current !== registryMarker;
  useEffect(() => {
    if (registry.current === registryMarker) return;
    registry.current = registryMarker;
    if (registryMarker !== "loading") reload();
  }, [registryMarker, reload]);
  useEffect(() => {
    if (checkedAt === undefined) return;
    const timer = setTimeout(
      () => setExpired(checkedAt),
      Math.min(MAX_AGE_MS, Math.max(0, checkedAt + MAX_AGE_MS - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [checkedAt]);
  return (
    <WorktreeCleanupReportPage
      {...props}
      state={state}
      stale={invalidated || (expired !== undefined && expired === checkedAt)}
      onReload={reload}
      removal={(report, disabled) =>
        disabled ? (
          <Button variant="destructive" disabled>
            <Trash2 aria-hidden /> Remove worktree…
          </Button>
        ) : (
          <ReportRemoval
            key={`${report.worktreeId}:${report.checkedAt}`}
            report={report}
            sessions={sessions}
            sessionsFresh={sessionsFresh}
            onRetired={reload}
          />
        )
      }
    />
  );
}

function ReportRemoval({
  report,
  sessions,
  sessionsFresh,
  onRetired,
}: {
  report: Report;
  sessions: SessionListItem[];
  sessionsFresh: boolean;
  onRetired: () => void;
}) {
  const removal = useWorktreeRetire({
    worktree: { id: report.worktreeId, ...report.details },
    sessions,
    sessionsFresh,
    merged: false,
    onRetired,
  });
  return (
    <>
      <Button variant="destructive" busy={removal.busy} onClick={removal.open}>
        <Trash2 aria-hidden /> Remove worktree…
      </Button>
      {removal.dialog}
    </>
  );
}
