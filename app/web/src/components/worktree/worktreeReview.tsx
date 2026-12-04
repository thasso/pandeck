/**
 * The worktree side of a REVIEW: the adapter into the domain-neutral review shape
 * (`../review/`) and the submit sheet with this domain's wording.
 *
 * Deliberately free of the `diff/` stack: the lazy worktree page consumes the
 * pending-id projection while `App.tsx` owns only the submit sheet. Importing
 * `diff/` here would pull Pierre + Shiki into the main bundle.
 */
import type {
  SessionListItem,
  WorktreeComment,
  WorktreeRecord,
} from "@assistant/shared";
import type { ArchivedTargetsRead } from "../schedules/ScheduleTargetPicker.tsx";
import {
  SessionTargetSheet,
  type SendCommentsTarget,
} from "../review/SessionTargetSheet.tsx";
import { useRoutePrimaryAction } from "../shell/RoutePrimaryAction.tsx";
import {
  firstLineOf,
  pendingReviewThreadIds,
  type ReviewThreadView,
} from "../review/reviewThread.ts";

/**
 * Project worktree threads into the domain-neutral review shape. A worktree
 * anchor is `path:line` on the additions side, and `attachedSessionId` is this
 * domain's record of having been handed to an agent — which is what "pending"
 * reads.
 */
export function worktreeReviewThreads(
  comments: WorktreeComment[],
  onOpenLocation?: (path: string) => void,
): ReviewThreadView[] {
  const roots = comments.filter((comment) => !comment.parentId);
  return roots.map((root) => {
    const orphaned = root.anchorState === "orphaned" || !root.current;
    return {
      id: root.id,
      state: root.resolvedAt === undefined ? "open" : "resolved",
      orphaned,
      moved: root.anchorState === "moved",
      firstLine: firstLineOf(root.body),
      anchorLabel: root.current
        ? `${root.current.path}:${root.current.line}`
        : `${root.anchor?.path ?? "?"} · gone`,
      author: root.author.kind === "agent" ? "agent" : "you",
      replies: comments.filter((comment) => comment.parentId === root.id)
        .length,
      sent: root.attachedSessionId != null,
      ...(onOpenLocation && root.current
        ? { locate: () => onOpenLocation(root.current!.path) }
        : {}),
    };
  });
}

/** The review in progress on this worktree: open comments never handed over. */
export function pendingWorktreeReviewIds(
  comments: WorktreeComment[] | undefined,
): string[] {
  return pendingReviewThreadIds(worktreeReviewThreads(comments ?? []));
}

/**
 * Submitting a worktree review. ONE component, because every route-level submit
 * uses the same wording — a new
 * session here stages an editable draft on the new-session page, which is what
 * the labels have to say.
 */
export function WorktreeReviewSubmitSheet({
  worktree,
  commentIds,
  sessions,
  archived,
  onRequestArchived,
  onClose,
  onSubmit,
}: {
  worktree: WorktreeRecord;
  commentIds: string[];
  sessions: SessionListItem[];
  archived: ArchivedTargetsRead;
  onRequestArchived: () => void;
  onClose: () => void;
  onSubmit: (commentIds: string[], target: SendCommentsTarget) => void;
}) {
  // Read here rather than taken as a prop, for the same reason the Knowledge
  // sheet does: every way in owes the reader the action the slot displaced.
  const primary = useRoutePrimaryAction();
  return (
    <SessionTargetSheet
      count={commentIds.length}
      intro="The session can reply to, edit and resolve the threads you send."
      sessions={sessions}
      suggested={worktreeSendSessions(worktree, sessions)}
      // The server only hands a worktree's threads to sessions running in it.
      offerOthers={false}
      newDetail="A draft in this worktree, to pick the model and edit the prompt"
      archived={archived}
      onRequestArchived={onRequestArchived}
      onClose={onClose}
      onNew={() => onSubmit(commentIds, { kind: "new" })}
      onSend={(sessionId, message) =>
        onSubmit(commentIds, {
          kind: "existing",
          sessionId,
          ...(message ? { additionalPrompt: message } : {}),
        })
      }
      startWithout={
        primary ? { label: primary.label, onRun: primary.onRun } : undefined
      }
    />
  );
}

/** Sessions running in this worktree, most recently active first. */
function worktreeSendSessions(
  worktree: WorktreeRecord,
  sessions: SessionListItem[],
) {
  return sessions
    .filter((session) => worktree.sessionIds.includes(session.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((session) => ({
      sessionId: session.id,
      detail: "Runs in this worktree",
    }));
}
