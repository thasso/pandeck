import { useMemo, useState } from "react";
import {
  MessagesSquare,
  Plus,
  Search,
  SendHorizontal,
  Sparkles,
} from "lucide-react";
import type { SessionListItem } from "@assistant/shared";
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
import { Textarea } from "../ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group.tsx";

type Scope = "attention" | "all";

const RECENT_LIMIT = 30;

/** The new-session row's selection key; session ids never collide with it. */
const NEW = "\u0000new";

/** In the Attention list: not archived and not put down. */
function inAttention(session: SessionListItem): boolean {
  return !session.archived && session.settledAt === undefined;
}

/** A session offered first, with why. Order is the caller's. */
export interface SuggestedSessionTarget {
  sessionId: string;
  detail?: string;
}

/**
 * @component SessionTargetSheet
 * @purpose Pick where a bundle of comments goes — a new session, or one of the
 *   user's sessions drawn with the shared session rows — and send it.
 * @useWhen Sending document comments or submitting a worktree review.
 * @intent One picker for every comment hand-off. A "Suggested" group holds New
 *   session and the caller's suggested sessions; the rest follow by recency
 *   when `offerOthers`. Attention (nothing settled or archived) by default,
 *   one toggle for all. A new session always goes through its composer so it
 *   can be configured; an existing one gets Send, plus Move to composer when
 *   the caller can do that.
 */
export function SessionTargetSheet({
  count,
  intro,
  sessions,
  suggested,
  offerOthers = true,
  currentId = null,
  newDetail,
  onClose,
  onNew,
  onSend,
  onMoveToComposer,
  startWithout,
}: {
  count: number;
  intro: string;
  sessions: readonly SessionListItem[];
  suggested: readonly SuggestedSessionTarget[];
  /** List every other session below the suggested ones. */
  offerOthers?: boolean;
  currentId?: string | null;
  /** The New session row's second line. */
  newDetail: string;
  onClose: () => void;
  onNew: () => void;
  /** Deliver to an existing session now, or after its running turn. */
  onSend: (sessionId: string, message: string) => void;
  /** Open the session with the comments in its composer, when possible. */
  onMoveToComposer?: (sessionId: string) => void;
  /** The route's own action, kept reachable while comments are pending. */
  startWithout?: { label: string; onRun: () => void } | undefined;
}) {
  const mobile = useMobileLayout();
  const [scope, setScope] = useState<Scope>("attention");
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const [showAllRecent, setShowAllRecent] = useState(false);

  const { picks, recent, hiddenByScope } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const shown = (session: SessionListItem) =>
      (!needle ||
        (session.title || session.id).toLowerCase().includes(needle)) &&
      (scope === "all" || inAttention(session));
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const suggestedIds = new Set(suggested.map((item) => item.sessionId));
    let hidden = 0;
    const picks: { session: SessionListItem; detail?: string }[] = [];
    for (const item of suggested) {
      const session = byId.get(item.sessionId);
      if (!session) continue;
      if (shown(session)) picks.push({ session, detail: item.detail });
      else if (scope === "attention") hidden += 1;
    }
    const recent = offerOthers
      ? sessions
          .filter((session) => {
            if (suggestedIds.has(session.id)) return false;
            if (shown(session)) return true;
            if (scope === "attention" && !inAttention(session)) hidden += 1;
            return false;
          })
          .sort(
            (a, b) =>
              Number(b.id === currentId) - Number(a.id === currentId) ||
              b.updatedAt - a.updatedAt,
          )
      : [];
    return { picks, recent, hiddenByScope: hidden };
  }, [sessions, suggested, offerOthers, scope, query, currentId]);

  const [picked, setPicked] = useState<string | null>(null);
  // A pick hidden by the search or the scope no longer counts.
  const isListed = (id: string) =>
    id === NEW ||
    picks.some((item) => item.session.id === id) ||
    recent.some((session) => session.id === id);
  const selected =
    (picked && isListed(picked) ? picked : null) ??
    picks[0]?.session.id ??
    NEW;

  const done = (run: () => void) => {
    run();
    onClose();
  };

  const recentShown = showAllRecent ? recent : recent.slice(0, RECENT_LIMIT);
  const label = `${count} comment${count === 1 ? "" : "s"}`;

  const row = (session: SessionListItem, detail?: string) => (
    <ListRow
      key={session.id}
      active={selected === session.id}
      onOpen={() => setPicked(session.id)}
    >
      <SessionRowContent session={session} density="tight" details={detail} />
    </ListRow>
  );

  const body = (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-muted-foreground">{intro}</p>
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
            onDoubleClick={() => done(onNew)}
            leading={<Plus />}
            title="New session"
            details={newDetail}
          />
          {picks.map((item) => row(item.session, item.detail))}
        </ListGroupSection>

        {recentShown.length > 0 ? (
          <ListGroupSection
            id="send-sheet-recent"
            title="Other sessions"
            icon={<MessagesSquare size={14} className="shrink-0" aria-hidden />}
            count={recent.length}
          >
            {recentShown.map((session) =>
              row(session, session.id === currentId ? "Open now" : undefined),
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

        {query.trim() && picks.length === 0 && recent.length === 0 ? (
          <p className="px-2 py-4 text-sm text-muted-foreground">
            No {scope === "attention" ? "unsettled " : ""}sessions match “
            {query.trim()}”.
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
        {startWithout ? (
          <Button variant="ghost" onClick={() => done(startWithout.onRun)}>
            {startWithout.label}
          </Button>
        ) : null}
        <Button variant="ghost" className="mr-auto" onClick={onClose}>
          Cancel
        </Button>
        {selected === NEW ? (
          <Button onClick={() => done(onNew)}>Continue to new session</Button>
        ) : (
          <>
            {onMoveToComposer ? (
              <Button
                variant="outline"
                title="Open the session with the comments in its composer"
                onClick={() => done(() => onMoveToComposer(selected))}
              >
                Move to composer
              </Button>
            ) : null}
            <Button
              title="Send now, or right after its current turn"
              onClick={() => done(() => onSend(selected, message.trim()))}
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
