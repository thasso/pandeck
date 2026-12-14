import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Network } from "lucide-react";
import {
  isShelvedSession,
  type ProjectSummary,
  type SessionListItem,
  type WorktreeRecord,
} from "@assistant/shared";
import { projectColor } from "../lib/projectDisplay.ts";
import {
  classifySessionStatus,
  sessionCardAge,
  sessionCardMeta,
  type SessionCardRelations,
} from "../lib/sessionInbox.ts";
import type { SessionChatHost } from "../hooks/useSessionChat.tsx";
import { MetaItem } from "./ActiveSessionCard.tsx";
import { useShortcuts, type ShortcutGroup } from "./common/shortcuts.tsx";
import { ErrorNote } from "./common/load.tsx";
import { useNow } from "../hooks/useNow.ts";
import {
  SessionPreviewConnection,
  SessionQuickSelectPreview,
} from "./SessionQuickSelectPreview.tsx";
import { SessionTitleRow } from "./SessionTitleRow.tsx";
import { ListRowContent } from "./common/ListRow.tsx";
import {
  PREVIEW_MEDIA_QUERY,
  QuickSelect,
  type QuickSelectItem,
} from "./common/QuickSelect.tsx";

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
/** The shortcut that opens it; the setter is stable, so is the group's shape. */
function quickSelectShortcuts(
  setOpen: (update: (open: boolean) => boolean) => void,
): ShortcutGroup {
  return {
    title: "Navigation",
    shortcuts: [
      {
        keys: ["primary+p"],
        label: "Go to session",
        allowInInput: true,
        run: () => setOpen((open) => !open),
      },
    ],
  };
}

/** How often an open dialog's ages move, as the attention list's idle tick. */
const AGE_TICK_MS = 60_000;
/** A closed dialog draws no ages; its clock barely runs. */
const CLOSED_TICK_MS = 3_600_000;

/** After boot settles: the connection must not compete with first paint. */
const PREWARM_DELAY_MS = 3_000;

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
export const SessionQuickSelect = memo(function SessionQuickSelect({
  sessions,
  archivedSessionsLoaded,
  archivedReadPending,
  archivedReadError,
  onLoadArchivedSessions,
  projects,
  worktrees,
  onSelect,
  chatHost,
}: {
  /** The main pane's chat host; the preview's transcript opens into it. */
  chatHost: SessionChatHost;
  sessions: readonly SessionListItem[];
  /** Known Projects; an unknown id is shown as itself. */
  projects: readonly ProjectSummary[] | undefined;
  worktrees: readonly WorktreeRecord[] | null;
  archivedSessionsLoaded: boolean;
  /** The archive read is queued or in flight. */
  archivedReadPending: boolean;
  archivedReadError: string | null;
  onLoadArchivedSessions: () => void;
  onSelect: (id: string) => void;
}) {
  // Open state lives here, not in the app: toggling it must re-render this
  // dialog only, never the whole shell.
  const [open, onOpenChange] = useState(false);
  useShortcuts(quickSelectShortcuts(onOpenChange));
  // The archive only matters to a search (an empty query lists the working
  // set first, and only a page of it), and loading thousands of rows
  // re-renders the whole app: fetch it on the first typed character.
  const [searching, setSearching] = useState(false);
  const onQueryChange = useCallback(
    (query: string) => setSearching(query.trim() !== ""),
    [],
  );
  useEffect(() => {
    if (open && searching && !archivedSessionsLoaded) onLoadArchivedSessions();
  }, [open, searching, archivedSessionsLoaded, onLoadArchivedSessions]);

  // Ranking data only, for every session (thousands with the archive): the
  // rich row is built for the few rows actually drawn, in `renderItem`.
  const items = useMemo<QuickSelectItem[]>(() => {
    if (!open) return [];
    return [...sessions]
      .sort(
        (a, b) =>
          Number(isPeer(a)) - Number(isPeer(b)) ||
          SHELF_RANK[shelfOf(a)] - SHELF_RANK[shelfOf(b)] ||
          b.updatedAt - a.updatedAt,
      )
      .map((session) => ({
        id: session.id,
        label: titleOf(session),
        boost:
          (isPeer(session) ? 0 : OWN_BOOST) + SHELF_BOOST[shelfOf(session)],
      }));
  }, [open, sessions]);

  const lookups = useMemo(
    () => ({
      // Closed, nothing is drawn: skip the joins.
      sessions: !open
        ? new Map<string, SessionListItem>()
        : new Map(sessions.map((session) => [session.id, session])),
      projects: new Map(
        (projects ?? []).map((project) => [project.id, project]),
      ),
      worktrees: new Map(
        (worktrees ?? []).map((worktree) => [worktree.id, worktree]),
      ),
    }),
    [open, sessions, projects, worktrees],
  );

  // Ages tick like the attention cards'; only while the dialog shows them.
  const now = useNow(open ? AGE_TICK_MS : CLOSED_TICK_MS);

  // Until the archive answers, a search's results are partial: say so rather
  // than claim no match. A failed read says that, with its retry.
  const archivePending =
    open &&
    searching &&
    !archivedSessionsLoaded &&
    (archivedReadPending || !archivedReadError);
  const archiveNotice =
    open && searching && !archivedSessionsLoaded && archivedReadError ? (
      <ErrorNote
        message={`Archived sessions could not be loaded: ${archivedReadError}`}
        onRetry={onLoadArchivedSessions}
        retryLabel="Retry"
      />
    ) : null;

  const renderItem = useCallback(
    (id: string) => {
      const session = lookups.sessions.get(id);
      if (!session) return null;
      const worktree = session.worktreeId
        ? lookups.worktrees.get(session.worktreeId)
        : undefined;
      const project = lookups.projects.get(
        session.projectId?.trim() || worktree?.projectId || "",
      );
      return (
        <SessionQuickSelectRow
          session={session}
          now={now}
          chain={ancestorTitles(session, lookups.sessions)}
          projectId={project?.id}
          projectKey={project?.key.trim().toUpperCase()}
          projectName={project?.name}
          projectColor={project ? projectColor(project).dot : undefined}
          worktreeBranch={worktree?.branch}
        />
      );
    },
    [lookups, now],
  );

  const renderPreview = useCallback(
    (id: string) => (
      <SessionQuickSelectPreview sessionId={id} host={chatHost} />
    ),
    [chatHost],
  );

  // The preview connection opens ahead of the first open, once the app is
  // idle and only where a preview fits, so the first Ctrl/⌘+P skips the
  // connect. An earlier open still opens it at once (set during render, so the
  // first committed open already holds it). Either way it then stays.
  const [warm, setWarm] = useState(false);
  if (open && !warm) setWarm(true);
  useEffect(() => {
    if (warm || !window.matchMedia(PREVIEW_MEDIA_QUERY).matches) return;
    const timer = setTimeout(() => setWarm(true), PREWARM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [warm]);

  const dialog = (
    <QuickSelect
      open={open}
      onOpenChange={onOpenChange}
      items={items}
      title="Go to session"
      placeholder="Go to session…"
      emptyLabel="No matching sessions."
      onSelect={onSelect}
      pendingLabel={archivePending ? "Loading archived sessions…" : undefined}
      notice={archiveNotice}
      onQueryChange={onQueryChange}
      renderItem={renderItem}
      renderPreview={renderPreview}
    />
  );
  return warm ? (
    <SessionPreviewConnection>{dialog}</SessionPreviewConnection>
  ) : (
    dialog
  );
});

/** The coordinator chain above a peer, outermost first. */
function ancestorTitles(
  session: SessionListItem,
  byId: ReadonlyMap<string, SessionListItem>,
): string {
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
  return chain.join(" › ");
}

/**
 * One result: the top two lines of the attention card — its context items
 * (project, worktree) and age over its title row — plus a peer's coordinator
 * chain and the shelf a put-down session sits on.
 */
const SessionQuickSelectRow = memo(function SessionQuickSelectRow({
  session,
  now,
  chain,
  projectId,
  projectKey,
  projectName,
  projectColor: color,
  worktreeBranch,
}: {
  session: SessionListItem;
  /** The dialog's shared clock; a row never reads one of its own. */
  now: number;
  chain: string;
  projectId: string | undefined;
  projectKey: string | undefined;
  projectName: string | undefined;
  projectColor: string | undefined;
  worktreeBranch: string | undefined;
}) {
  const shelf = shelfOf(session);
  const status = classifySessionStatus(session);
  const age = sessionCardAge(session, status, now);
  // The attention card's own relations and context items, minus the joins
  // (Task, Initiative, diff) a picker does not need.
  const relations: SessionCardRelations = {
    ...(projectId && projectKey
      ? {
          projectId,
          projectKey,
          ...(projectName ? { projectName } : {}),
          ...(color ? { projectColor: color } : {}),
        }
      : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
  };
  const meta = sessionCardMeta(session, relations);
  return (
    <ListRowContent
      density="tight"
      context={
        <>
          {chain ? (
            <span
              className="flex min-w-0 max-w-1/2 shrink items-center gap-1"
              title={chain}
            >
              <Network size={12} className="shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{chain}</span>
            </span>
          ) : null}
          {meta.map((item, index) => (
            <MetaItem
              key={`${item.kind}:${item.label}`}
              item={item}
              first={index === 0 && !chain}
            />
          ))}
          {shelf === "attention" ? null : (
            <span className="shrink-0 capitalize">{shelf}</span>
          )}
        </>
      }
      age={age.label}
      ageTitle={age.title}
      identity={<SessionTitleRow session={session} status={status} />}
    />
  );
});
