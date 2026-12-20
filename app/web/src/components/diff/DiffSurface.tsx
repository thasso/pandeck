/**
 * The shared diff renderer: one @pierre/diffs surface for every diff in the
 * app. Takes full old/new contents when available (Pierre's native context
 * expansion path), or raw unified patch text as a fallback. Display modes come from
 * the remembered diff prefs via {@link diffOptionsFromPrefs}.
 *
 * With a `comments` config, review-comment threads render as annotations
 * on the additions side. Native text selection arms the route's Add-comment
 * action. Pass `comments.refOid` when the new side shows committed content.
 *
 * Import lazily (`React.lazy`) — this module pulls the pierre + Shiki stack
 * into its own chunk.
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { getSingularPatch, type FileDiffMetadata } from "@pierre/diffs";
import type { DocumentLineAnchor } from "@assistant/shared/documentTargets";
import {
  FileDiff as PierreFileDiff,
  MultiFileDiff,
  type DiffLineAnnotation,
} from "@pierre/diffs/react";
import type { Prefs } from "../../hooks/usePrefs.ts";
import { diffOptionsFromPrefs } from "./diffOptions.ts";
import {
  DiffWorkerProvider,
  useDiffWorkerCompletionVersion,
  useDiffWorkerReady,
} from "./DiffWorkerProvider.tsx";
import { PlainPatch } from "./PlainSurface.tsx";
import {
  useLineCommentComposer,
  type LineCommentsConfig,
} from "./comments.tsx";
import { useDiffScrollRestoration } from "./useDiffScrollRestoration.ts";
import { useRevealLineAnchor } from "./anchorSelection.ts";
import { DocumentRangeNotice } from "../DocumentAnchorRegion.tsx";

type AnnotationMeta = { node: ReactNode };

export interface DiffSurfaceProps {
  prefs: Prefs;
  /** Raw unified diff text; fallback when full old/new contents are unavailable. */
  patch?: string;
  /** Full before/after contents; preferred because native context expansion works. */
  oldFile?: { name: string; contents: string };
  newFile?: { name: string; contents: string };
  /** Worker/highlight cache key; change it whenever the rendered content/patch changes. */
  cacheKey?: string;
  /** Review comments for the new side of the displayed diff. */
  comments?: LineCommentsConfig | undefined;
  /** 1-based current-side line or inclusive range addressed by the route. */
  lineAnchor?: DocumentLineAnchor | undefined;
}

export function DiffSurface(props: DiffSurfaceProps) {
  return (
    <DiffWorkerProvider prefs={props.prefs}>
      <DiffSurfaceContent {...props} />
    </DiffWorkerProvider>
  );
}

/**
 * Pierre re-renders the whole diff whenever the `options`, file or annotation
 * objects it is handed are not the SAME objects as last time: its render effect
 * has no dependency array, and it compares those three by identity (options
 * shallowly, files and annotations by reference). A rebuild replaces the code
 * DOM and re-runs highlighting.
 *
 * Our callers build those objects inline (`oldFile={{ name, contents }}`,
 * `comments={commentsConfigFor(path)}`), and above them sit the socket-fed
 * pages that re-render on every broadcast. So identity is stabilized HERE, by
 * value, rather than asked of every call site: this is the only place that knows
 * what Pierre compares.
 */
function useStableValue<T>(value: T, equal: (a: T, b: T) => boolean): T {
  const held = useRef(value);
  if (held.current !== value && !equal(held.current, value))
    held.current = value;
  return held.current;
}

function sameFile(
  a: { name: string; contents: string } | undefined,
  b: { name: string; contents: string } | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name && a.contents === b.contents;
}

function DiffSurfaceContent({
  prefs,
  patch,
  oldFile: oldFileProp,
  newFile: newFileProp,
  cacheKey,
  comments,
  lineAnchor,
}: DiffSurfaceProps) {
  const oldFile = useStableValue(oldFileProp, sameFile);
  const newFile = useStableValue(newFileProp, sameFile);
  const completionVersion = useDiffWorkerCompletionVersion();
  const workerReady = useDiffWorkerReady();
  const remountVersion = cacheKey ? completionVersion : 0;

  // A light-DOM root for the slotted annotations, without adding a box.
  const [surfaceRoot, setSurfaceRoot] = useState<HTMLDivElement | null>(null);
  useDiffScrollRestoration(surfaceRoot);
  const { entries, selectedLines } = useLineCommentComposer({
    root: surfaceRoot,
    contents: newFile?.contents,
    comments,
    lineAnchor,
    side: "additions",
  });

  // Pierre treats a new annotations ARRAY as changed annotations and re-renders
  // for it, so this may only be rebuilt when the threads themselves changed.
  const lineAnnotations = useMemo<Array<DiffLineAnnotation<AnnotationMeta>>>(
    () => [
      ...(lineAnchor
        ? [
            {
              side: "additions" as const,
              lineNumber: lineAnchor.start,
              metadata: {
                node: (
                  <span
                    data-document-line-anchor
                    className="block h-0 scroll-mt-16"
                  />
                ),
              },
            },
          ]
        : []),
      ...entries.map((entry, index) => ({
        side: "additions" as const,
        lineNumber: entry.lineNumber,
        metadata: { node: <span key={index}>{entry.node}</span> },
      })),
    ],
    [entries, lineAnchor],
  );
  useRevealLineAnchor(surfaceRoot, lineAnchor);

  const parsedPatch = useMemo<FileDiffMetadata | null>(() => {
    if (patch === undefined || !patch.trim()) return null;
    try {
      return { ...getSingularPatch(patch), ...(cacheKey ? { cacheKey } : {}) };
    } catch (err) {
      console.warn(
        "Failed to parse unified diff patch; falling back to full-file diff when available",
        err,
      );
      return null;
    }
  }, [patch, cacheKey]);
  // Comments start from a text selection and the header's comment button,
  // as everywhere else: no Pierre gutter "+" or line-number selection.
  const options = useMemo(
    () => diffOptionsFromPrefs(prefs, prefs.theme),
    [prefs],
  );
  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<AnnotationMeta>) =>
      annotation.metadata.node,
    [],
  );
  const annotationProps = {
    lineAnnotations,
    selectedLines,
    renderAnnotation,
  };

  const wrap = (surface: ReactNode) => (
    <div ref={setSurfaceRoot} className="contents">
      {/* The same sentence every source shows when an address asked for more
          lines than are drawn; the selection above is bounded to match. */}
      <DocumentRangeNotice anchor={lineAnchor} className="px-3 pt-2" />
      {surface}
    </div>
  );

  // Pierre re-parses (and re-diffs) both files whenever these objects change
  // identity, so they are built once per content change, not once per render.
  const pierreOldFile = useMemo(
    () =>
      oldFile
        ? { ...oldFile, ...(cacheKey ? { cacheKey: `${cacheKey}:old` } : {}) }
        : undefined,
    [oldFile, cacheKey],
  );
  const pierreNewFile = useMemo(
    () =>
      newFile
        ? { ...newFile, ...(cacheKey ? { cacheKey: `${cacheKey}:new` } : {}) }
        : undefined,
    [newFile, cacheKey],
  );

  // Before the pool can draw, the raw patch at once; Pierre takes over (and
  // highlights in the background) the moment it is ready.
  if (!workerReady && patch !== undefined && patch.trim())
    return <PlainPatch patch={patch} />;
  if (oldFile && newFile && pierreOldFile && pierreNewFile) {
    return wrap(
      <MultiFileDiff<AnnotationMeta>
        key={`${cacheKey ?? `${oldFile.name}:${newFile.name}`}:${remountVersion}`}
        className="app-diff-host"
        oldFile={pierreOldFile}
        newFile={pierreNewFile}
        options={options}
        {...annotationProps}
      />,
    );
  }
  if (patch !== undefined && parsedPatch) {
    return wrap(
      <PierreFileDiff<AnnotationMeta>
        key={`${cacheKey ?? parsedPatch.name}:${remountVersion}`}
        className="app-diff-host"
        fileDiff={parsedPatch}
        options={options}
        {...annotationProps}
      />,
    );
  }
  return (
    <div className="p-4 text-sm text-muted-foreground">Nothing to diff.</div>
  );
}
