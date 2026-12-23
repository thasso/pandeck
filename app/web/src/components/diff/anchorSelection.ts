import { useEffect } from "react";
import type { SelectedLineRange } from "@pierre/diffs";
import type { DocumentLineAnchor } from "@assistant/shared/documentTargets";
import { shownAnchorRange } from "../../lib/documentRange.ts";

/**
 * The `#L…` anchor as a pierre selection, bounded like every other source: a
 * `#L1-L500000` address selects (and so draws) at most
 * `MAX_DOCUMENT_ANCHOR_LINES` lines from the first addressed one. Both
 * surfaces call this, so the file and diff views cannot answer the same
 * address differently (`docs/document-presentation.md`).
 */
export function anchorSelection(
  anchor: DocumentLineAnchor | undefined,
  side?: "additions",
): SelectedLineRange | null {
  const shown = shownAnchorRange(anchor);
  if (!shown) return null;
  return {
    start: shown.start,
    end: shown.end,
    ...(side ? { side } : {}),
  };
}

/** Reveal the line marker even if Pierre slots it after the first render. */
export function useRevealLineAnchor(
  root: HTMLElement | null,
  anchor: DocumentLineAnchor | undefined,
) {
  useEffect(() => {
    if (!anchor || !root) return;
    const reveal = () => {
      const marker = root.querySelector<HTMLElement>(
        "[data-document-line-anchor]",
      );
      marker?.scrollIntoView({ block: "center" });
      return Boolean(marker);
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => observer.disconnect(), 2_000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [anchor, root]);
}
