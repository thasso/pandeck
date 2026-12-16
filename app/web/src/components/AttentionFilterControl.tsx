import { useMemo, type ReactNode } from "react";
import {
  Archive,
  ArrowDownUp,
  Bell,
  Check,
  Circle,
  CircleHelp,
  FolderTree,
  Layers,
  ListFilter,
  Activity,
} from "lucide-react";
import type {
  ProjectRecord,
  SessionListItem,
  WorkflowRunSummary,
  WorktreeRecord,
} from "@assistant/shared";
import {
  ATTENTION_FILTER_STATUSES,
  ATTENTION_GROUP_BYS,
  ATTENTION_SORTS,
  attentionFilterCount,
  attentionProjectsBySession,
  DEFAULT_ATTENTION_FILTERS,
  type AttentionFilters,
  type AttentionFilterStatus,
  type AttentionGroupBy,
  type AttentionSort,
} from "../lib/attentionFilters.ts";
import {
  BacklogProjectFilterPicker,
  buildBacklogProjectFilterOptions,
} from "./BacklogFilters.tsx";
import { ListFilterPopover } from "./common/ListFilterPopover.tsx";
import { PROPERTY_TRIGGER, PropertyLabel } from "./common/PropertyList.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/** Each attention state's name and icon, shared by the filter and the bands. */
export const ATTENTION_STATUS_META = {
  "needs-you": {
    label: "Needs you",
    Icon: CircleHelp,
    title: "Questions, approvals and decisions waiting for you",
  },
  attention: {
    label: "Updates / issues",
    Icon: Bell,
    title: "Unread replies, failures, interruptions or stalled work",
  },
  working: {
    label: "Working",
    Icon: Activity,
    title: "Work currently running",
  },
  active: {
    label: "Idle",
    Icon: Circle,
    title: "Unsettled work that is currently idle",
  },
  settled: { label: "Settled", Icon: Check, title: "Work you have put down" },
  archived: {
    label: "Archived",
    Icon: Archive,
    title: "Archived sessions, loaded when the shelf opens",
  },
} as const;

const GROUP_LABELS: Record<AttentionGroupBy, string> = {
  none: "None",
  project: "By Project",
  attention: "By attention",
};

const SORT_META: Record<AttentionSort, { label: string; title: string }> = {
  manual: {
    label: "Manual",
    title: "Where you dragged each card, else newest first. Cards hold still.",
  },
  activity: {
    label: "Recent activity",
    title: "Latest activity first. Cards move as work happens.",
  },
};

/** One single-choice row of the panel: a trigger naming the choice. */
function ChoiceProperty<T extends string>({
  ariaLabel,
  icon,
  value,
  fallback,
  options,
  disabled = false,
  onChange,
}: {
  ariaLabel: string;
  icon: ReactNode;
  value: T;
  /** The value that reads muted, as an unset property does. */
  fallback: T;
  options: { value: T; label: string; title?: string }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const label = options.find((option) => option.value === value)?.label;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={ariaLabel}
            className={`${PROPERTY_TRIGGER} min-w-0 cursor-pointer justify-start`}
          />
        }
      >
        {icon}
        <span
          className={`min-w-0 truncate ${value === fallback ? "text-muted-foreground" : ""}`}
        >
          {label}
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as T)}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              title={option.title}
              className="cursor-pointer touch-ui:min-h-11"
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Attention uses the same filter panel and Project picker as Tasks. */
export function AttentionFilterControl({
  filters,
  onChange,
  projects,
  projectsLoaded,
  sessions,
  worktrees,
  workflowRuns,
}: {
  filters: AttentionFilters;
  onChange: (filters: AttentionFilters) => void;
  projects: ProjectRecord[];
  projectsLoaded: boolean;
  sessions: SessionListItem[];
  worktrees: WorktreeRecord[] | null;
  workflowRuns: WorkflowRunSummary[] | null;
}) {
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const options = useMemo(() => {
    const sessionProjects = attentionProjectsBySession(sessions, worktrees);
    const ids = [
      ...sessionProjects.values(),
      ...(workflowRuns ?? []).map((run) => run.projectId),
      null,
    ];
    return buildBacklogProjectFilterOptions(
      ids.map((projectId) => ({ projectId: projectId ?? "" })),
      projects,
      projectsById,
    );
  }, [sessions, worktrees, workflowRuns, projects, projectsById]);
  const active = attentionFilterCount(filters);
  const chosen = ATTENTION_FILTER_STATUSES.filter((status) =>
    filters.statuses.includes(status),
  );
  const filteredStatus =
    chosen.length > 0 && chosen.length < ATTENTION_FILTER_STATUSES.length;
  const selectStatus = (status: AttentionFilterStatus, checked: boolean) =>
    onChange({
      ...filters,
      statuses: checked
        ? [...chosen, status]
        : chosen.filter((item) => item !== status),
    });
  return (
    <ListFilterPopover active={active} label="Attention filters">
      <PropertyLabel>Project</PropertyLabel>
      <BacklogProjectFilterPicker
        filter={filters.project}
        options={options}
        projectsById={projectsById}
        disabled={!projectsLoaded || worktrees === null}
        onChange={(project) => onChange({ ...filters, project })}
        className={`${PROPERTY_TRIGGER} min-w-0 justify-start`}
      />
      <PropertyLabel>Status</PropertyLabel>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label="Filter by status"
              className={`${PROPERTY_TRIGGER} min-w-0 cursor-pointer justify-start`}
            />
          }
        >
          <ListFilter className="shrink-0 text-muted-foreground" />
          <span
            className={`min-w-0 truncate ${filteredStatus ? "" : "text-muted-foreground"}`}
          >
            {filteredStatus
              ? chosen
                  .map((status) => ATTENTION_STATUS_META[status].label)
                  .join(", ")
              : "All statuses"}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {ATTENTION_FILTER_STATUSES.map((status) => {
            const { label, Icon, title } = ATTENTION_STATUS_META[status];
            return (
              <DropdownMenuCheckboxItem
                key={status}
                checked={chosen.includes(status)}
                closeOnClick={false}
                onCheckedChange={(checked) => selectStatus(status, checked)}
                title={title}
                className="cursor-pointer touch-ui:min-h-11"
              >
                <Icon aria-hidden />
                {label}
              </DropdownMenuCheckboxItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <PropertyLabel>Group</PropertyLabel>
      <ChoiceProperty
        ariaLabel="Group by"
        icon={
          filters.groupBy === "attention" ? (
            <Layers className="shrink-0 text-muted-foreground" />
          ) : (
            <FolderTree className="shrink-0 text-muted-foreground" />
          )
        }
        value={filters.groupBy}
        fallback="none"
        options={ATTENTION_GROUP_BYS.map((value) => ({
          value,
          label: GROUP_LABELS[value],
        }))}
        disabled={!projectsLoaded || worktrees === null}
        onChange={(groupBy) => onChange({ ...filters, groupBy })}
      />
      <PropertyLabel>Sort</PropertyLabel>
      <ChoiceProperty
        ariaLabel="Sort by"
        icon={<ArrowDownUp className="shrink-0 text-muted-foreground" />}
        value={filters.sort}
        fallback="manual"
        options={ATTENTION_SORTS.map((value) => ({
          value,
          ...SORT_META[value],
        }))}
        onChange={(sort) => onChange({ ...filters, sort })}
      />
      {active ? (
        <Button
          variant="ghost"
          size="sm"
          className="col-span-2 cursor-pointer justify-start"
          onClick={() =>
            onChange({
              ...DEFAULT_ATTENTION_FILTERS,
              groupBy: filters.groupBy,
              sort: filters.sort,
            })
          }
        >
          Clear filters
        </Button>
      ) : null}
    </ListFilterPopover>
  );
}
