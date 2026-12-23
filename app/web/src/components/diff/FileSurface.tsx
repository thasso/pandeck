/**
 * The shared plain-file renderer: a @pierre/diffs `<File>` surface with the
 * same theme/wrap prefs and the same line-comment machinery as
 * {@link DiffSurface}, so file views and diff views look and behave alike.
 *
 * Import lazily — this module pulls the pierre + Shiki stack into its chunk.
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { File, type LineAnnotation } from "@pierre/diffs/react";
import type { DocumentLineAnchor } from "@assistant/shared/documentTargets";
import type { Prefs } from "../../hooks/usePrefs.ts";
import { codeOptionsFromPrefs } from "./diffOptions.ts";
import {
  DiffWorkerProvider,
  useDiffWorkerCompletionVersion,
  useDiffWorkerReady,
} from "./DiffWorkerProvider.tsx";
import { PlainFile } from "./PlainSurface.tsx";
import {
  useLineCommentComposer,
  type LineCommentsConfig,
} from "./comments.tsx";
import { useDiffScrollRestoration } from "./useDiffScrollRestoration.ts";
import { useRevealLineAnchor } from "./anchorSelection.ts";
import { DocumentRangeNotice } from "../DocumentAnchorRegion.tsx";

type AnnotationMeta = { node: ReactNode };

export interface FileSurfaceProps {
  prefs: Prefs;
  name: string;
  contents: string;
  /** Worker/highlight cache key; change it whenever the contents change. */
  cacheKey?: string;
  /** Review comments for this file. */
  comments?: LineCommentsConfig | undefined;
  lineAnchor?: DocumentLineAnchor | undefined;
}

export function FileSurface(props: FileSurfaceProps) {
  return (
    <DiffWorkerProvider prefs={props.prefs}>
      <FileSurfaceContent {...props} />
    </DiffWorkerProvider>
  );
}

function FileSurfaceContent({
  prefs,
  name,
  contents,
  cacheKey,
  comments,
  lineAnchor,
}: FileSurfaceProps) {
  const completionVersion = useDiffWorkerCompletionVersion();
  const workerReady = useDiffWorkerReady();
  const remountVersion = cacheKey ? completionVersion : 0;

  // A light-DOM root for the slotted annotations, without adding a box.
  const [surfaceRoot, setSurfaceRoot] = useState<HTMLDivElement | null>(null);
  useDiffScrollRestoration(surfaceRoot);
  const { entries, selectedLines } = useLineCommentComposer({
    root: surfaceRoot,
    contents,
    comments,
    lineAnchor,
  });

  const lineAnnotations = useMemo<Array<LineAnnotation<AnnotationMeta>>>(
    () => [
      ...(lineAnchor
        ? [
            {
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
        lineNumber: entry.lineNumber,
        metadata: { node: <span key={index}>{entry.node}</span> },
      })),
    ],
    [entries, lineAnchor],
  );
  useRevealLineAnchor(surfaceRoot, lineAnchor);

  // Pierre compares the file, options and annotation objects it was handed by
  // identity on every render and rebuilds the surface when any of them is new,
  // so all three are memoized — see the note in `DiffSurface`.
  const file = useMemo(
    () => ({ name, contents, ...(cacheKey ? { cacheKey } : {}) }),
    [name, contents, cacheKey],
  );
  // Comments start from a text selection and the header's comment button,
  // as everywhere else: no Pierre gutter "+" or line-number selection.
  const options = useMemo(
    () => codeOptionsFromPrefs(prefs, prefs.theme),
    [prefs],
  );
  const renderAnnotation = useCallback(
    (annotation: LineAnnotation<AnnotationMeta>) => annotation.metadata.node,
    [],
  );

  // Before the pool can draw, the raw text at once; Pierre takes over (and
  // highlights in the background) the moment it is ready.
  if (!workerReady) return <PlainFile contents={contents} />;
  return (
    <div ref={setSurfaceRoot} className="contents">
      {/* The same sentence every source shows when an address asked for more
          lines than are drawn; the selection above is bounded to match. */}
      <DocumentRangeNotice anchor={lineAnchor} className="px-3 pt-2" />
      <File<AnnotationMeta>
        key={`${cacheKey ?? name}:${remountVersion}`}
        className="app-diff-host"
        file={file}
        options={options}
        lineAnnotations={lineAnnotations}
        selectedLines={selectedLines}
        renderAnnotation={renderAnnotation}
      />
    </div>
  );
}
