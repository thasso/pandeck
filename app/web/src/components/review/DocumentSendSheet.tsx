import { useEffect, useMemo, useState } from "react";
import {
  MessagesSquare,
  Plus,
  Search,
  SendHorizontal,
  Sparkles,
} from "lucide-react";
import { Textarea } from "../ui/textarea.tsx";
import {
  KNOWLEDGE_WORKTREE_ID,
  type SessionListItem,
} from "@assistant/shared";
import type { CommentDocument } from "../../lib/chatCommentPrompt.ts";
import { fetchWorktreeFileLog } from "../../lib/worktrees.ts";
import { relativeTime } from "../../lib/sessionRows.ts";
import { EdgeSheet } from "../common/EdgeSheet.tsx";
import { ListRow } from "../common/ListRow.tsx";
import { ListGroupSection } from "../ListGroupSection.tsx";
import { SessionRowContent } from "../SessionRow.tsx";
import { useMobileLayout } from "../shell/useMobileLayout.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "../ui/input-group.tsx";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group.tsx";
import type { SendCommentsTarget } from "./SendCommentsSheet.tsx";

type Scope = "attention" | "all";

const RECENT_LIMIT = 30;

/** The new-session row's selection key; session ids never collide with it. */
const NEW = "\u0000new";

/** In the Attention list: not archived and not put down. */
function inAttention(session: SessionListItem): boolean {
  return !session.archived && session.settledAt === undefined;
}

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

/**
 * @component DocumentSendSheet
 * @purpose Pick where a document's comment tray goes: a new session, or one of
 *   the user's sessions drawn with the shared session rows.
 * @intent Sessions that worked on this document come first, newest touch on
 *   top; the rest follow by recency. By default only the Attention list is
 *   offered (nothing settled or archived); one toggle shows every session.
 */
export function DocumentSendSheet({
  count,
  document,
  sessions,
  currentId,
  onClose,
  onSend,
  onSubmit,
}: {
  count: number;
  document: CommentDocument;
  sessions: readonly SessionListItem[];
  currentId: string | null;
  onClose: () => void;
  /** Move the comments into a composer (the only way into a new session). */
  onSend: (target: SendCommentsTarget) => void;
  /** Send the comments to an existing session as its next prompt. */
  onSubmit: (sessionId: string, message: string) => void;
}) {
  const mobile = useMobileLayout();
  const [scope, setScope] = useState<Scope>("attention");
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const [showAllRecent, setShowAllRecent] = useState(false);
  const touches = useDocumentTouches(document, sessions);

  const { touched, recent, hiddenByScope } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matchesQuery = (session: SessionListItem) =>
      !needle || (session.title || session.id).toLowerCase().includes(needle);
    const searched = sessions.filter(matchesQuery);
    const visible = searched.filter(
      (session) => scope === "all" || inAttention(session),
    );
    const touched = visible
      .filter((session) => touches.has(session.id))
      .sort((a, b) => touches.get(b.id)! - touches.get(a.id)!);
    const recent = visible
      .filter((session) => !touches.has(session.id))
      .sort(
        (a, b) =>
          Number(b.id === currentId) - Number(a.id === currentId) ||
          b.updatedAt - a.updatedAt,
      );
    return {
      touched,
      recent,
      hiddenByScope: searched.length - visible.length,
    };
  }, [sessions, scope, query, touches, currentId]);

  const [picked, setPicked] = useState<string | null>(null);
  // A pick hidden by the search or the scope no longer counts.
  const isListed = (id: string) =>
    id === NEW ||
    touched.some((session) => session.id === id) ||
    recent.some((session) => session.id === id);
  const selected =
    (picked && isListed(picked) ? picked : null) ?? touched[0]?.id ?? NEW;

  const send = (target: SendCommentsTarget) => {
    onSend(target);
    onClose();
  };

  const recentShown = showAllRecent ? recent : recent.slice(0, RECENT_LIMIT);
  const label = `${count} comment${count === 1 ? "" : "s"}`;

  const row = (session: SessionListItem, detail?: string) => (
    <ListRow
      key={session.id}
      active={selected === session.id}
      onOpen={() => setPicked(session.id)}
      onDoubleClick={() => {
        setPicked(session.id);
        onSend({ kind: "existing", sessionId: session.id });
        onClose();
      }}
    >
      <SessionRowContent session={session} density="tight" details={detail} />
    </ListRow>
  );

  const body = (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        The comments move into that session&apos;s composer, where you add a
        message and send them.
      </p>
      <div className="flex items-center gap-2">
        <InputGroup className="flex-1">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus={!mobile}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a session"
            aria-label="Find a session"
          />
        </InputGroup>
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label="Which sessions"
          value={[scope]}
          onValueChange={(next) => {
            const value = next[0] as Scope | undefined;
            if (value) setScope(value);
          }}
        >
          <ToggleGroupItem value="attention" title="Unsettled sessions only">
            Attention
          </ToggleGroupItem>
          <ToggleGroupItem value="all" title="Include settled and archived">
            All
          </ToggleGroupItem>
        </ToggleGroup>
      </div>

      <div className="flex max-h-[min(28rem,60vh)] flex-col overflow-y-auto rounded-lg border border-border *:shrink-0">
        <ListGroupSection
          id="send-sheet-suggested"
          title="Suggested"
          icon={<Sparkles size={14} className="shrink-0" aria-hidden />}
        >
          <ListRow
            active={selected === NEW}
            onOpen={() => setPicked(NEW)}
            onDoubleClick={() => send({ kind: "new" })}
            leading={<Plus />}
            title="New session"
            details="Starts with these comments staged"
          />
          {touched.map((session) =>
            row(session, editedLabel(touches.get(session.id)!)),
          )}
        </ListGroupSection>

        {recentShown.length > 0 ? (
          <ListGroupSection
            id="send-sheet-recent"
            title={touched.length > 0 ? "Other sessions" : "Recent sessions"}
            icon={<MessagesSquare size={14} className="shrink-0" aria-hidden />}
            count={recent.length}
          >
            {recentShown.map((session) =>
              row(
                session,
                session.id === currentId ? "Open now" : undefined,
              ),
            )}
            {recent.length > recentShown.length ? (
              <Button
                variant="ghost"
                size="sm"
                className="self-start"
                onClick={() => setShowAllRecent(true)}
              >
                Show {recent.length - recentShown.length} more
              </Button>
            ) : null}
          </ListGroupSection>
        ) : null}

        {touched.length === 0 && recent.length === 0 ? (
          <p className="px-2 py-4 text-sm text-muted-foreground">
            No {scope === "attention" ? "unsettled " : ""}sessions
            {query.trim() ? ` match “${query.trim()}”` : ""}.
          </p>
        ) : null}

        {scope === "attention" && hiddenByScope > 0 ? (
          <Button
            variant="link"
            size="sm"
            className="self-start text-muted-foreground"
            onClick={() => setScope("all")}
          >
            {hiddenByScope} settled or archived hidden — show all
          </Button>
        ) : null}
      </div>

      {selected !== NEW ? (
        <Textarea
          rows={2}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          placeholder="Add a message to send with the comments (optional)"
          aria-label="Message to send with the comments"
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" className="mr-auto" onClick={onClose}>
          Cancel
        </Button>
        {selected === NEW ? (
          <Button onClick={() => send({ kind: "new" })}>
            Continue to new session
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              title="Open the session with the comments in its composer"
              onClick={() => send({ kind: "existing", sessionId: selected })}
            >
              Move to composer
            </Button>
            <Button
              title="Send now, or right after its current turn"
              onClick={() => {
                onSubmit(selected, message);
                onClose();
              }}
            >
              <SendHorizontal data-icon="inline-start" />
              Send
            </Button>
          </>
        )}
      </div>
    </div>
  );

  if (mobile) {
    return (
      <EdgeSheet open title={`Send ${label}`} onClose={onClose}>
        {body}
      </EdgeSheet>
    );
  }
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent showCloseButton={false} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Send {label}</DialogTitle>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}

/** "Edited this entry 3d ago", or "… on Nov 21" once the age is a date. */
function editedLabel(at: number): string {
  const age = relativeTime(at);
  if (age === "now") return "Edited this entry just now";
  return /^\d+[mhd]$/.test(age)
    ? `Edited this entry ${age} ago`
    : `Edited this entry on ${age}`;
}
