/**
 * @component SubmoduleMark
 * @purpose Marks a git submodule root, or a file inside one, on worktree
 * surfaces: a `FolderGit2` glyph plus the words saying which submodule, how
 * its pointer moved, and that the worktree's own Commit does not include the
 * changes inside it.
 * @useWhen A change list, file tree, diff header or file header shows a path
 * that is a submodule root or lies inside one (`WorktreeChangeFile.submodule`,
 * `WorktreeSubmoduleChange`, `WorktreeTreeEntry.submodule`).
 * @avoidWhen Anything that is not a git submodule; ordinary folders keep the
 * plain folder glyph.
 * @intent One wording for every surface (`submoduleDescription`), read as a
 * native tooltip and as the accessible name, so a dense navigator row and a
 * section header say exactly the same thing.
 * @related WorktreeFileNavigator.tsx, WorktreeChangesetList.tsx,
 * docs/worktree-submodules.md
 */
import { useId } from "react";
import { FolderGit2 } from "lucide-react";
import type {
  WorktreeSubmoduleChange,
  WorktreeSubmoduleFallback,
} from "@assistant/shared";
import { Badge } from "../ui/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";

/** What a surface knows about a submodule root: a change, or a tree entry. */
export type SubmoduleInfo = WorktreeSubmoduleChange | { checkedOut: boolean };

/** The submodule glyph, for rows that draw their own icon. */
export const SUBMODULE_ICON = FolderGit2;

const FALLBACK_WORDS: Record<WorktreeSubmoduleFallback, string> = {
  "not-checked-out": "it is not checked out",
  unverified: "its checkout could not be verified",
  "commits-missing": "its commits are not available locally",
  added: "it was added",
  deleted: "it was removed",
  conflicted: "it is conflicted",
  "type-changed": "it changed type",
  renamed: "it was moved",
  "too-many-files": "too many files changed inside it",
  "too-many-submodules": "too many submodules changed",
  "too-deep": "it is nested too deep",
};

const INNER_NOT_COMMITTED =
  "Changes inside this submodule aren't included in this worktree's Commit; commit them inside the submodule. Only its pointer can be committed here.";

const short = (oid: string) => oid.slice(0, 7);

/** Every surface's words for a submodule root at `path`. */
export function submoduleDescription(
  path: string,
  info?: SubmoduleInfo,
): string {
  const lines = [`Submodule ${path}.`];
  if (info && "checkedOut" in info) {
    if (!info.checkedOut) lines.push("Not checked out.");
    lines.push(INNER_NOT_COMMITTED);
    return lines.join(" ");
  }
  if (info?.oldOid && info.newOid && info.oldOid !== info.newOid)
    lines.push(`Pointer ${short(info.oldOid)} → ${short(info.newOid)}.`);
  if (info?.checkoutOid && info.checkoutOid !== (info.newOid ?? info.oldOid))
    lines.push(`Checked out at ${short(info.checkoutOid)}.`);
  if (info?.dirty) lines.push("Uncommitted changes inside.");
  if (info?.unexpanded)
    lines.push(
      `Changes inside this submodule aren't listed: ${FALLBACK_WORDS[info.unexpanded]}. A pointer change, if any, is what this worktree's Commit records.`,
    );
  else lines.push(INNER_NOT_COMMITTED);
  return lines.join(" ");
}

/**
 * The header chip: the glyph and the innermost submodule's path (glyph only
 * on a phone), named after the submodule, with the full description as its
 * tooltip and accessible description.
 */
export function SubmoduleMark({
  path,
  info,
  forFile = false,
}: {
  path: string;
  info?: SubmoduleInfo | undefined;
  /** On an open file's header: also say why History and comments are gone. */
  forFile?: boolean;
}) {
  const descriptionId = useId();
  const description = forFile
    ? `${submoduleDescription(path, info)} File history and comments aren't available inside a submodule.`
    : submoduleDescription(path, info);
  // A focusable `note` named by its submodule and DESCRIBED by the full text
  // (a hidden node, so a heading or button around it never reads it as its
  // own text). On a phone only the glyph shows, leaving the row its width.
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant="outline"
            tabIndex={0}
            role="note"
            aria-label={`Submodule ${path}`}
            aria-describedby={descriptionId}
            className="ml-1.5 max-w-48 font-normal text-muted-foreground"
          />
        }
      >
        <FolderGit2 aria-hidden />
        <span className="hidden truncate sm:inline">{path}</span>
        <span id={descriptionId} hidden>
          {description}
        </span>
      </TooltipTrigger>
      <TooltipContent>{description}</TooltipContent>
    </Tooltip>
  );
}
