import { useEffect, useMemo } from "react";
import { FolderKanban, GitBranch, Network } from "lucide-react";
import {
  isShelvedSession,
  type ProjectSummary,
  type SessionListItem,
  type WorktreeRecord,
} from "@assistant/shared";
import { projectColor } from "../lib/projectDisplay.ts";
import { classifySessionStatus } from "../lib/sessionInbox.ts";
import { relativeTime } from "../lib/sessionRows.ts";
import { AGENT_TYPE_DISPLAY } from "./agentTypeDisplay.ts";
import { Spinner } from "./ui/spinner.tsx";
import { QuickSelect, type QuickSelectItem } from "./common/QuickSelect.tsx";

type Shelf = "attention" | "settled" | "archived";

function shelfOf(session: SessionListItem): Shelf {
  if (session.archived) return "archived";
  return isShelvedSession(session) ? "settled" : "attention";
}

/** A peer a coordinator still owns, i.e. one the user has not taken over. */
function isPeer(session: SessionListItem): boolean {
  return session.spawnOwnership === "coordinator";
}

const SHELF_BOOST: Record<Shelf, number> = {
  attention: 10,
  settled: 5,
  archived: 0,
};
/** Larger than any shelf difference: the user's own sessions always lead. */
const OWN_BOOST = 15;

const SHELF_RANK: Record<Shelf, number> = {
  attention: 0,
  settled: 1,
  archived: 2,
};

function titleOf(session: SessionListItem | undefined): string {
  return session?.title.trim() || "Untitled session";
}

/**
 * Ctrl/⌘+P: jump to any loaded session by title. Own sessions rank above
 * peers a coordinator still owns, and attention above settled above archived;
 * a peer names its coordinator chain before its title.
 */
export function SessionQuickSelect({
  open,
  onOpenChange,
  sessions,
  archivedSessionsLoaded,
  onLoadArchivedSessions,
  projects,
  worktrees,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: readonly SessionListItem[];
  /** Known Projects; an unknown id is shown as itself. */
  projects: readonly ProjectSummary[] | undefined;
  worktrees: readonly WorktreeRecord[] | null;
  archivedSessionsLoaded: boolean;
  onLoadArchivedSessions: () => void;
  onSelect: (id: string) => void;
}) {
  useEffect(() => {
    if (open && !archivedSessionsLoaded) onLoadArchivedSessions();
  }, [open, archivedSessionsLoaded, onLoadArchivedSessions]);

  const items = useMemo<QuickSelectItem[]>(() => {
    if (!open) return [];
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const projectsById = new Map(
      (projects ?? []).map((project) => [project.id, project]),
    );
    const worktreesById = new Map(
      (worktrees ?? []).map((worktree) => [worktree.id, worktree]),
    );
    const ancestors = (session: SessionListItem): string[] => {
      const chain: string[] = [];
      const seen = new Set([session.id]);
      let parentId = session.spawnedBySessionId;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        chain.unshift(titleOf(parent));
        parentId = parent.spawnedBySessionId;
      }
      return chain;
    };
    const ordered = [...sessions].sort(
      (a, b) =>
        Number(isPeer(a)) - Number(isPeer(b)) ||
        SHELF_RANK[shelfOf(a)] - SHELF_RANK[shelfOf(b)] ||
        b.updatedAt - a.updatedAt,
    );
    return ordered.map((session) => {
      const shelf = shelfOf(session);
      const peer = isPeer(session);
      const chain = ancestors(session);
      const title = titleOf(session);
      const agent =
        AGENT_TYPE_DISPLAY[session.agentType ?? "assistant"] ??
        AGENT_TYPE_DISPLAY.assistant;
      const AgentIcon = agent.Icon;
      const worktree = session.worktreeId
        ? worktreesById.get(session.worktreeId)
        : undefined;
      const projectId = session.projectId?.trim() || worktree?.projectId;
      const projectRecord = projectId ? projectsById.get(projectId) : undefined;
      const project = projectId
        ? {
            key: projectRecord?.key.trim().toUpperCase() || projectId,
            name: projectRecord?.name ?? projectId,
            color: projectColor(projectRecord ?? projectId).dot,
          }
        : null;
      const running = classifySessionStatus(session) === "running";
      return {
        id: session.id,
        label: title,
        boost: (peer ? 0 : OWN_BOOST) + SHELF_BOOST[shelf],
        // Wrapped: the selected row recolors its direct svg children.
        icon: (
          <span className="flex shrink-0" title={agent.label}>
            <AgentIcon
              className={peer ? "text-muted-foreground" : agent.activeColor}
              aria-label={agent.label}
            />
          </span>
        ),
        content: (
          <>
            {chain.length > 0 ? (
              <span className="max-w-[40%] shrink truncate text-muted-foreground">
                {chain.join(" › ")} ›
              </span>
            ) : null}
            <span
              className={`min-w-0 truncate ${peer ? "text-muted-foreground italic" : ""}`}
            >
              {title}
            </span>
            {peer ? (
              <Network
                className="size-3! text-muted-foreground"
                aria-label="Coordinator-owned sub-agent session"
              />
            ) : null}
          </>
        ),
        detail: (
          <span className="flex items-center gap-2">
            {project ? (
              <span
                className="flex items-center gap-1"
                title={project.name}
              >
                <FolderKanban
                  className="size-3.5!"
                  style={{ color: project.color }}
                  aria-hidden
                />
                {project.key}
              </span>
            ) : null}
            {worktree ? (
              <span
                className="flex max-w-40 min-w-0 items-center gap-1"
                title={worktree.branch}
              >
                <GitBranch className="size-3.5!" aria-hidden />
                <span className="truncate">{worktree.branch}</span>
              </span>
            ) : null}
            {running ? (
              <Spinner className="size-3.5" aria-label="Running" />
            ) : (
              <span>
                {shelf === "attention" ? "" : `${shelf} · `}
                {relativeTime(session.updatedAt)}
              </span>
            )}
          </span>
        ),
      };
    });
  }, [open, sessions, projects, worktrees]);

  return (
    <QuickSelect
      open={open}
      onOpenChange={onOpenChange}
      items={items}
      title="Go to session"
      placeholder="Go to session…"
      emptyLabel="No matching sessions."
      onSelect={onSelect}
    />
  );
}
