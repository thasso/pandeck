import { memo, useMemo, useState } from "react";
import {
  Brush,
  CircleCheck,
  FolderKanban,
  HardDrive,
  Lock,
  ScanSearch,
  Trash2,
} from "lucide-react";
import type {
  WorktreeCleanupItem,
  WorktreeCleanupState,
} from "@assistant/shared";
import { ErrorNote, RefreshIndicator, Skeleton } from "./common/load.tsx";
import { ListRow } from "./common/ListRow.tsx";
import { ListRowActions } from "./common/ListRowActions.tsx";
import { ListGroupSection } from "./ListGroupSection.tsx";
import { SessionDeliveryMark } from "./SessionDeliveryMark.tsx";
import { Button } from "./ui/button.tsx";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group.tsx";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../lib/loadState.ts";
import {
  CLEANUP_FILTERS,
  cleanupCounts,
  cleanupFilterLabel,
  cleanupReasonsText,
  cleanupRows,
  cleanupStateLabel,
  cleanupSummary,
  quietForLabel,
  type CleanupFilter,
} from "../lib/worktreeCleanup.ts";
import type { RowDensity } from "../lib/rowDensity.ts";

/** The project chip a row states, resolved once by the browser. */
export interface CleanupRowProject {
  key: string;
  name: string;
  color: string;
}

const STATE_TONE: Record<WorktreeCleanupState, string> = {
  ready: "",
  inspect: "text-warning",
  blocked: "text-muted-foreground",
};

/** The filter bar's short labels; the row and dialog say them in full. */
const FILTER_SHORT: Record<CleanupFilter, string> = {
  all: "All",
  ready: "Ready",
  inspect: "Inspect",
  blocked: "Blocked",
};

const CleanupRow = memo(function CleanupRow({
  item,
  project,
  now,
  density,
  onOpen,
  onRemove,
}: {
  item: WorktreeCleanupItem;
  project?: CleanupRowProject | undefined;
  now: number;
  density: RowDensity;
  onOpen: (id: string) => void;
  /** Opens the worktree's own removal dialog (`useWorktreeRetire`). */
  onRemove?: ((id: string) => void) | undefined;
}) {
  const { worktree, state } = item;
  const summary = cleanupSummary(item);
  const quietFor = quietForLabel(item.facts.lastActivityAt, now);
  const stateLabel = cleanupStateLabel(state);
  return (
    <ListRow
      rowProps={{
        "data-cleanup-row": "",
        "data-cleanup-state": state,
        "data-list-row-id": `worktree-cleanup:${worktree.id}`,
      }}
      // The Remove action is a real control, so the frame is not an ARIA
      // button; the branch name is the row's open button.
      interaction="content"
      ariaLabel={`Worktree ${worktree.branch} — ${stateLabel}: ${summary}, quiet ${quietFor}`}
      density={density}
      onOpen={() => onOpen(worktree.id)}
      context={
        <>
          {project ? (
            <span
              className="flex max-w-full shrink-0 items-center gap-1"
              title={project.name}
            >
              <FolderKanban
                size={11}
                className="shrink-0"
                style={{ color: project.color }}
                aria-hidden
              />
              <span className="min-w-0 truncate">{project.key}</span>
            </span>
          ) : null}
          <span className="flex shrink-0 items-center gap-1 text-foreground">
            <HardDrive size={11} className="shrink-0" aria-hidden />
            {item.facts.purpose === "review"
              ? "review checkout"
              : item.facts.purpose === "unknown"
                ? "worktree"
                : `${item.facts.purpose} worktree`}
          </span>
          <span className={`shrink-0 ${STATE_TONE[state]}`}>{stateLabel}</span>
        </>
      }
      age={quietFor}
      ageTitle="Since the last activity there"
      leading={
        state === "ready" ? (
          <CircleCheck
            size={13}
            className="shrink-0 text-muted-foreground"
            aria-label="Ready"
          />
        ) : state === "inspect" ? (
          <ScanSearch
            size={13}
            className="shrink-0 text-warning"
            aria-label="Needs inspection"
          />
        ) : (
          <Lock
            size={13}
            className="shrink-0 text-muted-foreground"
            aria-label="Blocked"
          />
        )
      }
      title={
        <Button
          variant="link"
          className="h-auto min-w-0 max-w-full justify-start truncate p-0 text-left text-sm font-medium text-foreground"
          onClick={(event) => {
            event.stopPropagation();
            onOpen(worktree.id);
          }}
        >
          {worktree.branch}
        </Button>
      }
      signals={
        <>
          <span
            className={`min-w-0 flex-1 basis-0 truncate ${STATE_TONE[state]}`}
            title={cleanupReasonsText(item.reasons) || summary}
          >
            {summary}
          </span>
          {worktree.pullRequest ? (
            <span className="flex shrink-0 items-center">
              <SessionDeliveryMark
                session={{ pullRequest: worktree.pullRequest }}
                variant="responsive"
                showNumber
              />
            </span>
          ) : null}
        </>
      }
      actions={
        onRemove ? (
          <ListRowActions
            actions={[
              {
                id: "remove",
                label: "Remove worktree…",
                accessibleLabel: `Remove worktree ${worktree.branch}…`,
                icon: <Trash2 />,
                // Marked out only where removal is what the row asks for
                // (nothing is lost); elsewhere the dialog explains or refuses.
                ...(state === "ready"
                  ? { variant: "destructive" as const, highlighted: true }
                  : {}),
                onSelect: () => onRemove(worktree.id),
              },
            ]}
          />
        ) : undefined
      }
    />
  );
});

/**
 * @component WorktreeCleanupSection
 * @purpose The cleanup queue under the Pull Requests browser: every spawned
 *   worktree, Ready, Blocked or Needs inspection with the reasons the server
 *   gave (`docs/worktree-ownership.md`, The cleanup queue).
 * @useWhen Under the pull-request groups of `PullRequestBrowser`.
 * @intent Nothing is removed without the user, one worktree at a time: each
 *   row's Remove opens that worktree's own removal dialog and consent ladder,
 *   the same as its page's Remove. Bulk removal is deferred (C1b). Hidden while
 *   the source has answered with nothing.
 */
export function WorktreeCleanupSection({
  cleanup,
  fetchedAt,
  projects,
  query = "",
  density,
  onReload,
  onOpenWorktree,
  onRemoveWorktree,
}: {
  cleanup: LoadState<WorktreeCleanupItem[]>;
  /** When the server built that answer: the rows' clock. */
  fetchedAt: number | undefined;
  /** The browser's search box; it filters these rows too. */
  query?: string;
  projects: ReadonlyMap<string, CleanupRowProject>;
  density: RowDensity;
  onReload: () => void;
  onOpenWorktree: (id: string) => void;
  /** Opens one worktree's removal dialog; absent, rows offer no Remove. */
  onRemoveWorktree?: ((id: string) => void) | undefined;
}) {
  const data = dataOf(cleanup);
  const now = fetchedAt ?? 0;
  const [filter, setFilter] = useState<CleanupFilter>("all");

  const counts = useMemo(() => cleanupCounts(data ?? []), [data]);
  const rows = useMemo(
    () =>
      cleanupRows(data ?? [], filter, query, (projectId) => {
        const project = projects.get(projectId);
        return project ? `${project.key} ${project.name}` : undefined;
      }),
    [data, filter, query, projects],
  );

  const error = errorOf(cleanup);
  if (data === undefined) {
    if (error)
      return <ErrorNote message={error} onRetry={onReload} className="m-1" />;
    if (cleanup.status === "idle") return null;
    return (
      <div role="status" aria-label="Loading worktree cleanup">
        <Skeleton className="h-11" />
      </div>
    );
  }
  // An answered empty queue draws nothing — but a failed refresh still says
  // so (R2), even over an empty retained answer.
  if (data.length === 0)
    return error ? (
      <ErrorNote message={error} onRetry={onReload} className="m-1" />
    ) : null;
  return (
    <ListGroupSection
      id="worktree-cleanup"
      title="Worktree cleanup"
      count={data.length}
      icon={<Brush size={14} className="shrink-0" aria-hidden />}
      actions={
        isPending(cleanup) ? (
          <RefreshIndicator label="Refreshing worktree cleanup" />
        ) : undefined
      }
    >
      {error ? (
        <ErrorNote message={error} onRetry={onReload} className="m-1" />
      ) : null}
      <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-1 py-1">
        <ToggleGroup
          size="sm"
          spacing={0}
          variant="outline"
          aria-label="Show worktrees"
          value={[filter]}
          onValueChange={(next) => {
            const value = next[0] as CleanupFilter | undefined;
            if (value) setFilter(value);
          }}
        >
          {CLEANUP_FILTERS.map((value) => (
            <ToggleGroupItem
              key={value}
              value={value}
              aria-label={`${cleanupFilterLabel(value)} (${counts[value]})`}
              className="text-xs"
            >
              {FILTER_SHORT[value]}
              <span className="text-muted-foreground tabular-nums">
                {counts[value]}
              </span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {rows.length === 0 ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">
          No worktrees are {cleanupFilterLabel(filter).toLowerCase()}.
        </p>
      ) : null}
      {rows.map((item) => (
        <CleanupRow
          key={item.worktree.id}
          item={item}
          project={projects.get(item.worktree.projectId)}
          now={now}
          density={density}
          onOpen={onOpenWorktree}
          onRemove={onRemoveWorktree}
        />
      ))}
    </ListGroupSection>
  );
}
