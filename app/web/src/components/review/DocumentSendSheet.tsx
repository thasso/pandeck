import { useEffect, useMemo, useState } from "react";
import { KNOWLEDGE_WORKTREE_ID, type SessionListItem } from "@assistant/shared";
import type {
  CommentDocument,
  PendingChatComment,
} from "../../lib/chatCommentPrompt.ts";
import { commentSendRequestId } from "../../lib/commentSends.ts";
import { fetchWorktreeFileLog } from "../../lib/worktrees.ts";
import { relativeTime } from "../../lib/sessionRows.ts";
import type { ArchivedTargetsRead } from "../schedules/ScheduleTargetPicker.tsx";
import {
  SessionTargetSheet,
  type SendCommentsTarget,
  type SessionSendResult,
} from "./SessionTargetSheet.tsx";

/**
 * When each session last committed to this document, newest first. The file
 * log names a commit by its author (the session's title at the time), so this
 * matches titles for now — a server-side session id on the entry replaces it.
 */
function useDocumentTouches(
  document: CommentDocument,
  sessions: readonly SessionListItem[],
): Map<string, number> {
  const [log, setLog] = useState<{ author: string; at: number }[]>([]);
  useEffect(() => {
    setLog([]);
    if (document.kind !== "knowledgeFile") return;
    let live = true;
    fetchWorktreeFileLog(KNOWLEDGE_WORKTREE_ID, document.path)
      .then((response) => {
        if (live)
          setLog(
            response.entries.map((entry) => ({
              author: entry.author,
              at: entry.authoredAt,
            })),
          );
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [document.kind, document.path]);
  return useMemo(() => {
    const byTitle = new Map<string, SessionListItem>();
    for (const session of sessions) {
      const title = session.title.trim();
      if (!title) continue;
      const known = byTitle.get(title);
      if (!known || known.updatedAt < session.updatedAt)
        byTitle.set(title, session);
    }
    const touches = new Map<string, number>();
    for (const entry of log) {
      const session = byTitle.get(entry.author.trim());
      if (!session) continue;
      if ((touches.get(session.id) ?? 0) < entry.at)
        touches.set(session.id, entry.at);
    }
    return touches;
  }, [log, sessions]);
}

/** "Edited this entry 3d ago", or "… on Nov 21" once the age is a date. */
function editedLabel(at: number): string {
  const age = relativeTime(at);
  if (age === "now") return "Edited this entry just now";
  return /^\d+[mhd]$/.test(age)
    ? `Edited this entry ${age} ago`
    : `Edited this entry on ${age}`;
}

/**
 * @component DocumentSendSheet
 * @purpose Send a document's comment tray through `SessionTargetSheet`,
 *   suggesting the sessions that edited this document, newest edit first.
 * @intent Send waits for the server. Its request id is derived from the
 *   recipient, message and comment versions, so a retry of the same bundle
 *   (here, after reopening, or in another tab) is queued once; anything
 *   changed is a new request.
 */
export function DocumentSendSheet({
  count,
  document,
  comments,
  sessions,
  currentId,
  archived,
  onRequestArchived,
  onClose,
  onSend,
  onSubmit,
}: {
  count: number;
  document: CommentDocument;
  /** The tray as it stands; Send sends these versions. */
  comments: readonly PendingChatComment[];
  sessions: readonly SessionListItem[];
  currentId: string | null;
  archived: ArchivedTargetsRead;
  onRequestArchived: () => void;
  onClose: () => void;
  /** Move the comments into a composer (the only way into a new session). */
  onSend: (target: SendCommentsTarget) => void;
  /** Send the comments to an existing session as its next prompt. */
  onSubmit: (
    sessionId: string,
    message: string,
    comments: readonly PendingChatComment[],
    clientRequestId: string,
  ) => Promise<SessionSendResult>;
}) {
  const touches = useDocumentTouches(document, sessions);
  const suggested = useMemo(
    () =>
      [...touches]
        .sort(([, a], [, b]) => b - a)
        .map(([sessionId, at]) => ({ sessionId, detail: editedLabel(at) })),
    [touches],
  );
  return (
    <SessionTargetSheet
      count={count}
      intro="Send the comments now, or move them into a session's composer to add to them first."
      sessions={sessions}
      suggested={suggested}
      currentId={currentId}
      newDetail="Starts with these comments staged"
      archived={archived}
      onRequestArchived={onRequestArchived}
      onClose={onClose}
      onNew={() => onSend({ kind: "new" })}
      onSend={(sessionId, message) => {
        const snapshot = [...comments];
        return onSubmit(
          sessionId,
          message,
          snapshot,
          commentSendRequestId(sessionId, message, snapshot),
        );
      }}
      onMoveToComposer={(sessionId) => onSend({ kind: "existing", sessionId })}
    />
  );
}
