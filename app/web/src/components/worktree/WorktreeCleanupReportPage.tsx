import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronRight, ClipboardList, RotateCw, Trash2 } from "lucide-react";
import type {
  CleanupEvidenceSample,
  CleanupReportDetails,
  CleanupReportPullRequest,
  CleanupReportRef,
  CleanupReportRemote,
  CleanupReportReviewNote,
  PullRequestInventoryItem,
  SessionListItem,
  WorktreeCleanupReport,
} from "@assistant/shared";
import {
  pullRequestPath,
  taskPath,
  worktreePath,
} from "../../hooks/useSessionRouting.ts";
import { useFetchState } from "../../hooks/useFetchState.ts";
import { pullRequestRowId } from "../../lib/pullRequestInbox.ts";
import {
  dataOf,
  errorOf,
  isPending,
  mapData,
  type LoadState,
} from "../../lib/loadState.ts";
import { sessionPath } from "../../lib/sessionRoutes.ts";
import { workflowRunPath } from "../../lib/workflowRunRoutes.ts";
import {
  fetchCleanupAssessment,
  fetchWorktreeCleanupReport,
} from "../../lib/worktrees.ts";
import { ErrorNote, Skeleton } from "../common/load.tsx";
import { PageHeader, type PageHeaderBack } from "../PageHeader.tsx";
import { Button } from "../ui/button.tsx";
import {
  CleanupAssessment,
  type RunCleanupAssessment,
} from "./CleanupAssessment.tsx";
import { useWorktreeRetire } from "./useWorktreeRetire.tsx";

type Report = Extract<WorktreeCleanupReport, { status: "inspected" }>;
type Navigate = (path: string) => void;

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

function EvidenceDisclosure({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <details className="group space-y-2">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 group-open:rotate-90" aria-hidden />
        {label}
      </summary>
      {children}
    </details>
  );
}

function Losses({ report }: { report: Report }) {
  const {
    content,
    checkout,
    details: { notes },
    preservation,
  } = report;
  const files =
    content && Object.values(content).some(({ count }) => count > 0);
  const incomplete =
    !content || Object.values(content).some(({ partial }) => partial);
  const notesLostWithFolder =
    notes && notes.threads.count + notes.reviewSets.count > 0;
  const mainNotes = !!notes?.mainThreads.count;
  const branchRisk =
    preservation === "partial" ||
    preservation === "unverified-copy" ||
    (preservation === "unknown" &&
      !!report.branchTip &&
      checkout !== "off-branch");
  const branchWarning = "Deleting the local branch could lose committed work.";
  const folderLoss = files
    ? notesLostWithFolder
      ? "local files and review notes"
      : "local files"
    : notesLostWithFolder
      ? "local review notes"
      : undefined;
  const uncertain = incomplete || !notes || checkout !== "on-branch";
  const headline =
    checkout === "off-branch"
      ? "Checked-out commits could be lost."
      : folderLoss
        ? `Removing the folder loses ${folderLoss}.`
        : branchRisk
          ? branchWarning
          : mainNotes
            ? "Deleting the branch loses its main checkout review notes."
            : checkout === "missing"
              ? "The registered folder is missing."
              : uncertain
                ? "Some local work could not be checked."
                : "No checkout-only edits or review notes were found.";
  const doomed =
    report.remotes?.sample.filter(({ state }) => state === "inside-checkout") ??
    [];
  return (
    <section
      aria-labelledby="cleanup-losses"
      className={`min-w-0 space-y-1.5 border-l-2 pl-3 ${folderLoss || mainNotes || branchRisk || uncertain || doomed.length ? "border-warning" : "border-border"}`}
    >
      <h2 id="cleanup-losses" className="font-medium text-muted-foreground">
        What would be lost?
      </h2>
      <p className="text-xl font-semibold tracking-tight">{headline}</p>
      {branchRisk && headline !== branchWarning ? <p>{branchWarning}</p> : null}
      {mainNotes && (folderLoss || branchRisk || checkout === "off-branch") ? (
        <p>
          Main checkout notes for this branch go only if the branch is deleted.
        </p>
      ) : null}
      {checkout === "off-branch" ? (
        <>
          <p>
            HEAD is detached or on a different branch. Keeping the managed
            branch may not keep the checked-out commits.
          </p>
          {folderLoss ? (
            <p>Removing the folder also loses {folderLoss}.</p>
          ) : null}
        </>
      ) : null}
      {content && content.submodules.count > 0 ? (
        <p>
          Submodules can hold separate local commits and branches. The ref check
          covers only the parent repository.
        </p>
      ) : null}
      {checkout === "missing" ? (
        <p>The check cannot say what was in the missing folder.</p>
      ) : incomplete ? (
        <p>The file check was incomplete.</p>
      ) : null}
      {!notes ? <p>Local review notes could not be checked.</p> : null}
      {doomed[0] ? (
        <p>
          Removing the folder also removes{" "}
          {doomed.length === 1
            ? "storage for the backup "
            : "storage for local backups including "}
          <Code>{doomed[0].name}</Code>.{" "}
          {doomed.length === 1
            ? "It is not a surviving copy."
            : "They are not surviving copies."}
        </p>
      ) : null}
    </section>
  );
}

function LocalEvidence({
  report,
  navigate,
}: {
  report: Report;
  navigate: Navigate;
}) {
  const {
    content,
    details: { notes },
  } = report;
  const groups = content
    ? Object.entries(CONTENT_LABELS).flatMap(([key, label]) => {
        const evidence = content[key as keyof typeof CONTENT_LABELS];
        return evidence.count || evidence.partial ? [{ label, evidence }] : [];
      })
    : [];
  const noteLoss =
    notes &&
    notes.threads.count + notes.reviewSets.count + notes.mainThreads.count > 0;
  if (!groups.length && !noteLoss) return null;
  return (
    <EvidenceDisclosure label="Files and review notes checked">
      {groups.length > 0 ? (
        <ul className="space-y-2">
          {groups.map(({ label, evidence }) => (
            <EvidenceGroup
              key={label}
              label={label}
              evidence={evidence}
              render={(name) => <Code>{name}</Code>}
            />
          ))}
        </ul>
      ) : null}
      {notes && noteLoss ? (
        <Notes notes={notes} report={report} navigate={navigate} />
      ) : null}
    </EvidenceDisclosure>
  );
}

function shortRef(ref: string) {
  return ref.replace(/^refs\/heads\//, "");
}

function exactRef(
  report: Report,
): { remote: CleanupReportRemote; ref: CleanupReportRef } | undefined {
  // Prefer a network remote if both kinds exist. All refs remain in the details.
  for (const local of [false, true]) {
    for (const remote of report.remotes?.sample ?? []) {
      if (!!remote.local !== local) continue;
      const ref = remote.refs.find(({ relation }) => relation === "contains");
      if (ref) return { remote, ref };
    }
  }
  return undefined;
}

function PreservationSummary({ report }: { report: Report }) {
  const {
    preservation,
    localBase,
    details: { pullRequests },
  } = report;
  const exact =
    preservation === "remote-history" ? exactRef(report) : undefined;
  const receipt = pullRequests.sample.find(
    ({ delivered }) =>
      delivered === (preservation === "partial" ? "earlier" : "exact"),
  );
  const label = exact
    ? exact.remote.local
      ? "Exact history in another local repository"
      : "Exact commit history on a remote"
    : preservation === "delivered"
      ? "Branch work merged"
      : preservation === "local-base"
        ? "Exact history in another local branch"
        : preservation === "partial"
          ? receipt
            ? "Earlier work merged"
            : "Part of the branch is verified"
          : preservation === "unverified-copy"
            ? "No copy of the full branch verified"
            : "Preservation could not be verified";
  return (
    <section
      aria-labelledby="cleanup-preservation"
      className="min-w-0 space-y-1.5 border-l-2 border-border pl-3"
    >
      <h2
        id="cleanup-preservation"
        className="font-medium text-muted-foreground"
      >
        Where is the work preserved?
      </h2>
      <p className="text-xl font-semibold tracking-tight">{label}</p>
      {exact ? (
        <p>
          <Code>
            {exact.remote.name}/{shortRef(exact.ref.ref)}
          </Code>{" "}
          held the branch history at check time.
          {exact.remote.local
            ? " This copy is local, not hosted upstream."
            : " Remote refs can move or disappear."}
        </p>
      ) : null}
      {receipt &&
      (preservation === "delivered" || preservation === "partial") ? (
        <p className="break-words">
          {receipt.repositoryKey} #{receipt.number} merged into{" "}
          <Code>{receipt.current?.baseBranch ?? receipt.baseBranch}</Code>.{" "}
          {preservation === "partial"
            ? "That merge does not cover later local commits."
            : "The original commits are not verified on a remote ref."}
        </p>
      ) : null}
      {preservation === "delivered" && localBase?.relation !== "contains" ? (
        <p>Deleting the branch could lose the original commit history.</p>
      ) : null}
      {(preservation === "local-base" || preservation === "delivered") &&
      localBase?.relation === "contains" ? (
        <p>
          <Code>{shortRef(localBase.ref)}</Code> contains the branch tip
          locally. No upstream copy was verified.
        </p>
      ) : null}
      {preservation === "partial" && !receipt ? (
        <p>
          Some commits were found in the remote refs checked. The full branch
          was not verified.
        </p>
      ) : null}
      {preservation === "unverified-copy" || preservation === "unknown" ? (
        <p>
          {preservation === "unknown"
            ? "Some sources could not be checked. That does not prove a copy is missing."
            : "The refs and merge receipts checked did not prove a surviving copy."}
        </p>
      ) : null}
    </section>
  );
}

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
  return (
    <section
      aria-labelledby="cleanup-git-evidence"
      className="space-y-3 border-t border-border pt-4"
    >
      <h2 id="cleanup-git-evidence" className="text-lg font-semibold">
        Git evidence
      </h2>
      <EvidenceDisclosure label="Checkout and branch commit IDs">
        <dl className="space-y-1 text-muted-foreground">
          <div>
            <dt className="inline">Managed branch </dt>
            <dd className="inline">
              <Code>{report.details.branch}</Code>:{" "}
              {report.branchTip ? (
                <Code>{report.branchTip}</Code>
              ) : (
                "tip unknown"
              )}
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
      </EvidenceDisclosure>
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
            <EvidenceDisclosure label="Commit IDs outside the local base">
              <Sample evidence={commits} render={(id) => <Code>{id}</Code>} />
            </EvidenceDisclosure>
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
                        : remote.state === "inside-checkout"
                          ? "Its repository or storage would be removed with this checkout."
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
          <EvidenceDisclosure label="Remote refs checked">
            {remotes.sample.map((remote, index) => (
              <div
                key={index}
                className="space-y-1 border-b border-border pb-2"
              >
                <p className="font-medium">
                  {remote.name}
                  {remote.local ? " (local repository)" : ""}{" "}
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
          </EvidenceDisclosure>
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
        Tasks, workflow history and pull requests stay. Removing this folder
        also removes any local Git storage inside it.
      </li>
    </ul>
  );
}

function ExtraInventoryLinks({
  items,
  report,
  navigate,
}: {
  items: readonly PullRequestInventoryItem[];
  report: Report | undefined;
  navigate: Navigate;
}) {
  const represented = new Set(
    report?.details.pullRequests.sample.flatMap((pr) =>
      pr.provider && pr.repositoryKey && pr.number
        ? [
            pullRequestRowId({
              ...pr,
              projectId: report.details.projectId,
              provider: pr.provider,
              repositoryKey: pr.repositoryKey,
              number: pr.number,
            }),
          ]
        : [],
    ),
  );
  const extra = items.filter(
    (item) => !represented.has(pullRequestRowId(item)),
  );
  if (!extra.length) return null;
  return (
    <div className="space-y-1">
      <h3 className="font-semibold">Pull requests in the saved inbox</h3>
      <ul className="space-y-1">
        {extra.map((item) => (
          <li key={pullRequestRowId(item)}>
            <ReportLink href={pullRequestPath(item)} navigate={navigate}>
              {item.repositoryKey} #{item.number}: {item.title}
            </ReportLink>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface PageProps {
  back?: PageHeaderBack | undefined;
  worktreeId: string;
  state: LoadState<WorktreeCleanupReport>;
  stale?: boolean;
  checkFreshness?: (() => boolean) | undefined;
  clockExpired?: boolean;
  advisory?: string | undefined;
  inventoryStatus?: ReactNode;
  inventoryLinks?: readonly PullRequestInventoryItem[] | undefined;
  onAssess?: RunCleanupAssessment;
  assessmentObsolete?: boolean;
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
  checkFreshness,
  clockExpired = false,
  advisory,
  inventoryStatus,
  inventoryLinks,
  onAssess,
  assessmentObsolete = false,
  onReload,
  navigate,
  removal,
}: PageProps) {
  const data = dataOf(state);
  const answer = data?.worktreeId === worktreeId ? data : undefined;
  const report = answer?.status === "inspected" ? answer : undefined;
  const error = errorOf(state);
  const pending = isPending(state);
  const invalid = pending || stale || !!error;
  const disabled = invalid || clockExpired;
  const assessmentInvalid = invalid || assessmentObsolete;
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
          {inventoryStatus}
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
              <div className="grid gap-4 sm:grid-cols-2">
                <Losses report={report} />
                <PreservationSummary report={report} />
                <p className="border-t border-border pt-3 sm:col-span-2">
                  <strong className="font-medium">Use and blockers.</strong>{" "}
                  {report.details.blockers[0] ??
                    "No live-use signal found in the records checked."}
                  {report.details.blockers.length > 1
                    ? ` ${report.details.blockers.length - 1} more below.`
                    : ""}
                </p>
              </div>
              {onAssess ? (
                <CleanupAssessment
                  key={`${worktreeId}:${report.evidenceId ?? report.checkedAt}:${assessmentInvalid}`}
                  worktreeId={worktreeId}
                  evidenceId={assessmentInvalid ? undefined : report.evidenceId}
                  checkFreshness={checkFreshness}
                  expired={!assessmentInvalid && clockExpired}
                  onRun={onAssess}
                  onRecheck={onReload}
                />
              ) : null}
              <LocalEvidence report={report} navigate={navigate} />
              <Preservation report={report} />
              <Activity
                details={report.details}
                advisory={advisory}
                navigate={navigate}
              />
            </>
          ) : null}
          {inventoryLinks?.length ? (
            <ExtraInventoryLinks
              items={inventoryLinks}
              report={report}
              navigate={navigate}
            />
          ) : null}
          {report ? (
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
          ) : null}
        </article>
      </div>
    </div>
  );
}

interface ScreenProps extends Omit<
  PageProps,
  | "state"
  | "stale"
  | "checkFreshness"
  | "clockExpired"
  | "onReload"
  | "removal"
  | "onAssess"
  | "assessmentObsolete"
> {
  registryMarker: string;
  observedHead?: string | undefined;
  observedHeadAt?: number | undefined;
  sessions: SessionListItem[];
  sessionsFresh: boolean;
}

export function WorktreeCleanupReportScreen({
  registryMarker,
  observedHead,
  observedHeadAt,
  sessions,
  sessionsFresh,
  ...props
}: ScreenProps) {
  const { state, reload } = useFetchState(
    props.worktreeId,
    fetchWorktreeCleanupReport,
  );
  const loaded = dataOf(state);
  const data = loaded?.report;
  const [expiredReport, markExpiry] = useState<typeof loaded>();
  const activeClock = useRef<{ loaded: typeof loaded; check: () => boolean }>(
    undefined,
  );
  const [obsoleteEvidence, setObsoleteEvidence] = useState<string>();
  const evidenceId = data?.status === "inspected" ? data.evidenceId : undefined;
  const changedHead =
    data?.status === "inspected" &&
    !!data.head &&
    !!observedHead &&
    observedHead !== data.head &&
    observedHeadAt !== undefined &&
    observedHeadAt > data.checkedAt;
  useEffect(() => {
    if (changedHead && evidenceId) setObsoleteEvidence(evidenceId);
  }, [changedHead, evidenceId]);
  const registry = useRef(registryMarker);
  const invalidated = registry.current !== registryMarker;
  useEffect(() => {
    if (registry.current === registryMarker) return;
    registry.current = registryMarker;
    if (registryMarker !== "loading") reload();
  }, [registryMarker, reload]);
  // Install and retire the clock with the committed report, before its actions
  // can run. Pending callbacks for an earlier report must not affect this one.
  useLayoutEffect(() => {
    if (loaded?.report.status !== "inspected" || loaded.expiredOnReceipt)
      return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = {
      loaded,
      check() {
        if (activeClock.current !== clock) return false;
        clearTimeout(timer);
        const remaining = loaded.remainingMs();
        if (remaining === 0) {
          markExpiry(loaded);
          return false;
        }
        timer = setTimeout(clock.check, Math.ceil(remaining));
        return true;
      },
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") clock.check();
    };
    activeClock.current = clock;
    clock.check();
    window.addEventListener("focus", clock.check);
    window.addEventListener("pageshow", clock.check);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("resume", clock.check);
    return () => {
      activeClock.current = undefined;
      clearTimeout(timer);
      window.removeEventListener("focus", clock.check);
      window.removeEventListener("pageshow", clock.check);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("resume", clock.check);
    };
  }, [loaded]);
  const checkFreshness = useCallback(() => {
    const clock = activeClock.current;
    return !!clock && clock.loaded === loaded && clock.check();
  }, [loaded]);
  const recheck = () => {
    if (evidenceId) setObsoleteEvidence(evidenceId);
    reload();
  };
  return (
    <WorktreeCleanupReportPage
      {...props}
      state={mapData(state, ({ report }) => report)}
      stale={invalidated}
      checkFreshness={checkFreshness}
      clockExpired={
        !!loaded && (loaded.expiredOnReceipt || expiredReport === loaded)
      }
      onReload={recheck}
      onAssess={fetchCleanupAssessment}
      assessmentObsolete={
        changedHead ||
        (evidenceId !== undefined && evidenceId === obsoleteEvidence)
      }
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
            checkFreshness={checkFreshness}
            onRetired={recheck}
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
  checkFreshness,
  onRetired,
}: {
  report: Report;
  sessions: SessionListItem[];
  sessionsFresh: boolean;
  checkFreshness: () => boolean;
  onRetired: () => void;
}) {
  const removal = useWorktreeRetire({
    worktree: { id: report.worktreeId, ...report.details },
    sessions,
    sessionsFresh,
    merged: false,
    canRemove: checkFreshness,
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
