/**
 * @component WorktreeChangesetList
 * @purpose The Review tab's "All files" mode: every changed file's diff stacked
 * in one scroll, with sticky per-file headers, per-file viewed tracking, and
 * lazy rendering so large changesets don't lock up the pierre stack.
 * @useWhen The worktree Review tab is in changeset mode (mobile default).
 * @avoidWhen Rendering a single selected file's diff (by-file mode uses
 * DiffSurface directly in WorktreeDetailPage).
 * @intent Each file section mounts its diff only when scrolled near the
 * viewport AND expanded; large/binary/viewed files start collapsed. Sections
 * register their elements with the parent for jump-to-file navigation.
 */
import { createElement, useEffect, useRef, useState } from "react";
import type {
  WorktreeChangeFile,
  WorktreeDiffScope,
  WorktreeFileDiffResponse,
  WorktreeSubmoduleChange,
} from "@assistant/shared";
import type { Prefs } from "../../hooks/usePrefs.ts";
import { DiffSurface } from "../diff/DiffSurface.tsx";
import type { LineCommentsConfig } from "../diff/comments.tsx";
import type { DocumentLineAnchor } from "@assistant/shared/documentTargets";
import { fetchWorktreeFileDiff, hashContent } from "../../lib/worktrees.ts";
import { useNearViewport } from "../common/useNearViewport.ts";
import { Spinner } from "../common/load.tsx";
import { ListGroupSection } from "../ListGroupSection.tsx";
import { fileIconFor } from "./WorktreeFileNavigator.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { SUBMODULE_ICON, SubmoduleMark } from "./SubmoduleMark.tsx";

/** Diffs beyond this many changed lines start collapsed. */
const LARGE_DIFF_LINES = 600;

export interface WorktreeChangesetListProps {
  worktreeId: string;
  scope: WorktreeDiffScope;
  files: WorktreeChangeFile[];
  /** The response's submodules: who a file belongs to, a gitlink row's why. */
  submodules?: readonly WorktreeSubmoduleChange[];
  prefs: Prefs;
  refreshToken: number;
  /** Comment config for a file: `current` = new side shows the working tree. */
  commentsConfigFor: (
    path: string,
    current: boolean,
    refOid?: string,
  ) => LineCommentsConfig | undefined;
  viewedPaths: ReadonlySet<string>;
  onToggleViewed: (path: string) => void;
  /** Section element registry for jump-to-file scrolling (null unregisters). */
  registerSection: (path: string, el: HTMLElement | null) => void;
  /** The addressed file's lines (a document link's `#L…`). */
  lineAnchor?: { path: string; anchor: DocumentLineAnchor } | undefined;
  /** A file to open and bring into view however far down or folded it is (a
   * followed comment); a new nonce asks again. */
  reveal?: { path: string; nonce: number } | undefined;
}

export function WorktreeChangesetList({
  worktreeId,
  scope,
  files,
  submodules,
  prefs,
  refreshToken,
  commentsConfigFor,
  viewedPaths,
  onToggleViewed,
  registerSection,
  lineAnchor,
  reveal,
}: WorktreeChangesetListProps) {
  const roots = new Map((submodules ?? []).map((entry) => [entry.path, entry]));
  if (files.length === 0) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        No changes in this scope.
      </div>
    );
  }
  return (
    <div className="border-b border-border/60">
      {files.map((file) => (
        <ChangesetFileSection
          key={file.path}
          worktreeId={worktreeId}
          scope={scope}
          file={file}
          // The innermost submodule holding the file, or the submodule this
          // gitlink row stands for when its inner files are not listed.
          submodule={
            roots.get(file.path) ??
            (file.submodule ? roots.get(file.submodule) : undefined)
          }
          prefs={prefs}
          refreshToken={refreshToken}
          commentsConfigFor={commentsConfigFor}
          viewed={viewedPaths.has(file.path)}
          onToggleViewed={() => onToggleViewed(file.path)}
          registerSection={registerSection}
          lineAnchor={
            lineAnchor?.path === file.path ? lineAnchor.anchor : undefined
          }
          revealNonce={reveal?.path === file.path ? reveal.nonce : undefined}
        />
      ))}
    </div>
  );
}

function splitPath(path: string): { dir: string; name: string } {
  const index = path.lastIndexOf("/");
  if (index < 0) return { dir: "", name: path };
  return { dir: path.slice(0, index), name: path.slice(index + 1) };
}

function ChangesetFileSection({
  worktreeId,
  scope,
  file,
  submodule,
  prefs,
  refreshToken,
  commentsConfigFor,
  viewed,
  onToggleViewed,
  registerSection,
  lineAnchor,
  revealNonce,
}: {
  worktreeId: string;
  scope: WorktreeDiffScope;
  file: WorktreeChangeFile;
  submodule: WorktreeSubmoduleChange | undefined;
  prefs: Prefs;
  refreshToken: number;
  commentsConfigFor: (
    path: string,
    current: boolean,
    refOid?: string,
  ) => LineCommentsConfig | undefined;
  viewed: boolean;
  onToggleViewed: () => void;
  registerSection: (path: string, el: HTMLElement | null) => void;
  lineAnchor: DocumentLineAnchor | undefined;
  revealNonce: number | undefined;
}) {
  const large = file.additions + file.deletions > LARGE_DIFF_LINES;
  const [collapsed, setCollapsed] = useState(viewed || large || file.binary);
  const [diff, setDiff] = useState<WorktreeFileDiffResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const sectionRef = useRef<HTMLDivElement | null>(null);
  // Shared latch: mounted diffs stay mounted (rebuilding them is the expensive
  // part), only the initial render is deferred until the section is near view.
  const nearViewport = useNearViewport(sectionRef);

  // Register for jump-to-file scrolling; unregister on unmount/path change.
  useEffect(() => {
    registerSection(file.path, sectionRef.current);
    return () => registerSection(file.path, null);
  }, [file.path, registerSection]);

  // An addressed line or a followed comment opens the file wherever it is:
  // folded, or far below the lazily loaded range. The diff then scrolls to the
  // line or the thread itself.
  const addressed = lineAnchor !== undefined || revealNonce !== undefined;
  // Keyed on the lines, not the anchor object a render may rebuild.
  const anchorStart = lineAnchor?.start;
  const anchorEnd = lineAnchor?.end;
  useEffect(() => {
    if (anchorStart === undefined && revealNonce === undefined) return;
    setCollapsed(false);
    sectionRef.current?.scrollIntoView({ block: "start" });
  }, [anchorStart, anchorEnd, revealNonce]);

  const shouldLoad = (nearViewport || addressed) && !collapsed && !file.binary;
  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;
    setFailed(false);
    fetchWorktreeFileDiff(worktreeId, file.path, scope, {
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
      status: file.status,
    })
      .then((payload) => {
        if (!cancelled) setDiff(payload);
      })
      .catch(() => {
        // The file can drop out of the scope between the list and this fetch
        // (live edits); show a soft failure instead of blanking the section.
        if (!cancelled) {
          setDiff(null);
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    shouldLoad,
    worktreeId,
    file.path,
    file.oldPath,
    file.status,
    scope,
    refreshToken,
  ]);

  const toggleViewed = () => {
    // Marking viewed collapses the section (GitHub behavior); unmarking reopens.
    setCollapsed(!viewed);
    onToggleViewed();
  };

  const parts = splitPath(file.path);
  // This row IS a submodule root (its inner files are not listed), or sits
  // inside one.
  const gitlinkRow = submodule !== undefined && submodule.path === file.path;
  const markRoot = gitlinkRow ? file.path : file.submodule;
  const current = scope.kind === "workingTree" || !scope.to;
  const cacheKey = diff
    ? `${worktreeId}:${diff.path}:${hashContent(diff.diff)}`
    : "";

  return (
    <div ref={sectionRef} className={collapsed ? "" : "min-h-24"}>
      <ListGroupSection
        id={`changeset-file:${file.path}`}
        open={!collapsed}
        onOpenChange={(open) => setCollapsed(!open)}
        // `createElement`: the glyph is looked up, not a component of ours.
        icon={createElement(
          gitlinkRow ? SUBMODULE_ICON : fileIconFor(file.path),
          {
            size: 14,
            "aria-hidden": true,
            className: "shrink-0 opacity-70",
          },
        )}
        title={parts.name}
        detail={
          parts.dir ? (
            <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">
              {parts.dir}
            </span>
          ) : null
        }
        actions={
          <>
            {/* Beside the header button, never inside it: a focusable chip
              (and its description) inside the trigger would nest an
              interactive element and swell every file's accessible name. */}
            {markRoot ? (
              <SubmoduleMark path={markRoot} info={submodule} />
            ) : null}
            <span className="shrink-0 whitespace-nowrap font-mono text-xs">
              {file.additions > 0 ? (
                <span className="text-success">+{file.additions}</span>
              ) : null}
              {file.deletions > 0 ? (
                <span className="ml-1 text-destructive">−{file.deletions}</span>
              ) : null}
            </span>
            <label
              className="flex cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground"
              title={viewed ? "Mark as not viewed" : "Mark as viewed"}
            >
              Viewed
              <Checkbox checked={viewed} onCheckedChange={toggleViewed} />
            </label>
          </>
        }
      >
        {collapsed ? null : file.binary ? (
          <div className="p-4 text-sm text-muted-foreground">Binary file.</div>
        ) : failed ? (
          <div className="p-4 text-sm text-muted-foreground">
            This file is no longer changed in this scope.
          </div>
        ) : !diff ? (
          // Inline rather than a centred `PaneLoading`: the section already
          // reserves `min-h-24`, and this row sits where the diff's first line
          // will be. The deferral above it is the perf contract, untouched.
          <div
            role="status"
            className="flex items-center gap-2 p-4 text-sm text-muted-foreground"
          >
            <Spinner size="sm" /> Loading diff…
          </div>
        ) : (
          <DiffSurface
            prefs={prefs}
            patch={diff.diff}
            oldFile={{
              name: diff.oldPath ?? diff.path,
              contents: diff.oldContent,
            }}
            newFile={{ name: diff.path, contents: diff.newContent }}
            cacheKey={cacheKey}
            comments={
              // Comment anchoring is the superproject's: none inside a submodule.
              file.submodule
                ? undefined
                : commentsConfigFor(diff.path, current, diff.newOid)
            }
            lineAnchor={lineAnchor}
          />
        )}
      </ListGroupSection>
    </div>
  );
}
