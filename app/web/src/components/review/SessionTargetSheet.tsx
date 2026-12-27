import { useEffect, useMemo, useRef, useState } from "react";
import {
  MessagesSquare,
  Plus,
  Search,
  SendHorizontal,
  Sparkles,
} from "lucide-react";
import { isHarness, type SessionListItem } from "@assistant/shared";
import { EdgeSheet } from "../common/EdgeSheet.tsx";
import { ErrorNote, PaneLoading } from "../common/load.tsx";
import { ListRow } from "../common/ListRow.tsx";
import { ListGroupSection } from "../ListGroupSection.tsx";
import type { ArchivedTargetsRead } from "../schedules/ScheduleTargetPicker.tsx";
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

/** Where a bundle of review comments is being sent. */
export type SendCommentsTarget =
  | { kind: "new" }
  /** `additionalPrompt` is the caller's opt-in extra instruction for that session. */
  | { kind: "existing"; sessionId: string; additionalPrompt?: string };

/** What an awaited Send answered: the sheet closes on ok, else shows `error`. */
export type SessionSendResult = { ok: true } | { ok: false; error: string };

/** A session offered first, with why. Order is the caller's. */
export interface SuggestedSessionTarget {
  sessionId: string;
  detail?: string;
}

/**
 * The first suggested session in the opening (Attention, unsearched) list,
 * else New session: the recipient selected when the sheet opens, and the one
 * suggestions arriving later may still select ONCE (see `defaultOpen`).
 */
function openingTarget(
  sessions: readonly SessionListItem[],
  suggested: readonly SuggestedSessionTarget[],
): string {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  for (const item of suggested) {
    const session = byId.get(item.sessionId);
    if (session && isHarness(session.harness) && inAttention(session))
      return session.id;
  }
  return NEW;
}

/**
 * @component SessionTargetSheet
 * @purpose Pick where a bundle of comments goes — a new session, or one of the
 *   user's sessions drawn with the shared session rows — and send it.
 * @useWhen Sending document comments or submitting a worktree review.
 * @intent One picker for every comment hand-off. A "Suggested" group holds New
 *   session and the caller's suggested sessions; the rest follow by recency
 *   when `offerOthers`. Attention (nothing settled or archived) by default,
 *   one toggle for all, which reads the archive. A new session always goes
 *   through its composer so it can be configured; an existing one gets Send,
 *   plus Move to composer when the caller can do that. The recipient is the
 *   reader's pick, never the list's current top row: a pick the search or the
 *   scope hides leaves nothing selected rather than falling to another row.
 */
export function SessionTargetSheet({
  count,
  intro,
  sessions,
  suggested,
  offerOthers = true,
  currentId = null,
  newDetail,
  archived,
  onRequestArchived,
  onClose,
  onNew,
  onSend,
  onMoveToComposer,
  startWithout,
}: {
  count: number;
  intro: string;
  /** Every row the browser holds, archived ones once `archived` loaded. */
  sessions: readonly SessionListItem[];
  suggested: readonly SuggestedSessionTarget[];
  /** List every other session below the suggested ones. */
  offerOthers?: boolean;
  currentId?: string | null;
  /** The New session row's second line. */
  newDetail: string;
  /** The archive read All waits on; its rows arrive through `sessions`. */
  archived?: ArchivedTargetsRead | undefined;
  onRequestArchived?: (() => void) | undefined;
  onClose: () => void;
  onNew: () => void;
  /**
   * Deliver to an existing session now, or after its running turn. A promise
   * keeps the sheet open and busy until it answers: ok closes it, a failure
   * stays with its error and everything the reader set, ready to retry.
   */
  onSend: (
    sessionId: string,
    message: string,
  ) => void | Promise<SessionSendResult>;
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
  const [picked, setPicked] = useState(() =>
    openingTarget(sessions, suggested),
  );
  // Suggestions may arrive after the sheet opens (a document's file log). Until
  // the reader does anything, the untouched New session default may still
  // become the first suggestion — once, and only from New, so a re-sort or a
  // later batch never moves Send from one session to another.
  const [defaultOpen, setDefaultOpen] = useState(() => picked === NEW);
  const suggestedTarget = defaultOpen
    ? openingTarget(sessions, suggested)
    : NEW;
  useEffect(() => {
    if (suggestedTarget === NEW) return;
    setPicked(suggestedTarget);
    setDefaultOpen(false);
  }, [suggestedTarget]);
  const touched = () => setDefaultOpen(false);
  const choose = (id: string) => {
    touched();
    setPicked(id);
  };
  const listRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Which send may still act on this sheet: bumped per send and on unmount, so
  // an answer arriving after the sheet went (or was replaced) closes nothing.
  const sendGeneration = useRef(0);
  useEffect(
    () => () => {
      sendGeneration.current += 1;
    },
    [],
  );
  // Nothing closes the sheet under a send in flight: its answer decides.
  const close = () => {
    if (!busy) onClose();
  };

  const { picks, recent, hiddenByScope } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = (session: SessionListItem) =>
      !needle || (session.title || session.id).toLowerCase().includes(needle);
    const shown = (session: SessionListItem) =>
      matches(session) && (scope === "all" || inAttention(session));
    // Only rows All would show: a row the search hides is not the scope's.
    let hidden = 0;
    const countHidden = (session: SessionListItem) => {
      if (scope === "attention" && matches(session) && !inAttention(session))
        hidden += 1;
    };
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const suggestedIds = new Set(suggested.map((item) => item.sessionId));
    const picks: { session: SessionListItem; detail?: string }[] = [];
    for (const item of suggested) {
      const session = byId.get(item.sessionId);
      if (!session || !isHarness(session.harness)) continue;
      if (shown(session))
        picks.push({
          session,
          ...(item.detail !== undefined ? { detail: item.detail } : {}),
        });
      else countHidden(session);
    }
    const recent = offerOthers
      ? sessions
          .filter((session) => {
            if (suggestedIds.has(session.id) || !isHarness(session.harness))
              return false;
            if (shown(session)) return true;
            countHidden(session);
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

  const recentShown = showAllRecent ? recent : recent.slice(0, RECENT_LIMIT);
  // The rows on show, in order: arrow keys walk them, and a pick that is not
  // among them selects nothing.
  const order = [
    NEW,
    ...picks.map((item) => item.session.id),
    ...recentShown.map((session) => session.id),
  ];
  const selected = order.includes(picked) ? picked : null;
  const focusable = selected ?? NEW;

  const pickSibling = (from: string, delta: 1 | -1) => {
    const index = order.indexOf(from);
    const next = order[Math.min(order.length - 1, Math.max(0, index + delta))];
    if (next === undefined) return;
    choose(next);
    for (const element of listRef.current?.querySelectorAll<HTMLElement>(
      "[data-target-id]",
    ) ?? [])
      if (element.dataset.targetId === next) element.focus();
  };

  const radio = (id: string) => ({
    role: "radio",
    "aria-checked": selected === id,
    tabIndex: focusable === id ? 0 : -1,
    rowProps: { "data-target-id": id },
    active: selected === id,
    ...(busy ? { "aria-disabled": true } : {}),
    onOpen: () => {
      if (!busy) choose(id);
    },
    onFocusSibling: (delta: 1 | -1) => {
      if (!busy) pickSibling(id, delta);
    },
  });

  const chooseScope = (next: Scope) => {
    touched();
    setScope(next);
    if (next === "all" && archived && !archived.loaded && !archived.pending)
      onRequestArchived?.();
  };
  const archiveLoading =
    scope === "all" &&
    archived !== undefined &&
    !archived.loaded &&
    (archived.pending || archived.error === null);
  const archiveError =
    scope === "all" &&
    archived !== undefined &&
    !archived.loaded &&
    !archived.pending
      ? archived.error
      : null;

  const done = (run: () => void) => {
    run();
    onClose();
  };
  const send = (sessionId: string) => {
    const answer = onSend(sessionId, message.trim());
    if (!answer) {
      onClose();
      return;
    }
    const generation = ++sendGeneration.current;
    setBusy(true);
    setSendError(null);
    void answer.then(
      (result) => {
        if (generation !== sendGeneration.current) return;
        setBusy(false);
        if (result.ok) onClose();
        else setSendError(result.error);
      },
      (err: unknown) => {
        if (generation !== sendGeneration.current) return;
        setBusy(false);
        setSendError(err instanceof Error ? err.message : String(err));
      },
    );
  };

  const label = `${count} comment${count === 1 ? "" : "s"}`;

  const row = (session: SessionListItem, detail?: string) => (
    <ListRow key={session.id} {...radio(session.id)}>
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
            disabled={busy}
            value={query}
            onChange={(event) => {
              touched();
              setQuery(event.target.value);
            }}
            placeholder="Find a session"
            aria-label="Find a session"
          />
        </InputGroup>
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label="Which sessions"
          disabled={busy}
          value={[scope]}
          onValueChange={(next) => {
            const value = next[0] as Scope | undefined;
            if (value) chooseScope(value);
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

      <div
        ref={listRef}
        role="radiogroup"
        aria-label="Send to"
        className="flex max-h-96 flex-col overflow-y-auto rounded-lg border border-border *:shrink-0"
      >
        <ListGroupSection
          id="send-sheet-suggested"
          collapsible={false}
          title="Suggested"
          icon={<Sparkles size={14} className="shrink-0" aria-hidden />}
        >
          <ListRow
            {...radio(NEW)}
            onDoubleClick={() => {
              if (!busy) done(onNew);
            }}
            leading={<Plus />}
            title="New session"
            details={newDetail}
          />
          {picks.map((item) => row(item.session, item.detail))}
        </ListGroupSection>

        {recentShown.length > 0 ? (
          <ListGroupSection
            id="send-sheet-recent"
            collapsible={false}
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

        {archiveLoading ? (
          <PaneLoading
            label="Loading archived sessions…"
            className="flex-none p-3"
          />
        ) : null}
        {archiveError !== null ? (
          <ErrorNote
            message={archiveError}
            onRetry={onRequestArchived}
            className="m-2"
          />
        ) : null}

        {query.trim() &&
        !archiveLoading &&
        picks.length === 0 &&
        recent.length === 0 ? (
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
            onClick={() => chooseScope("all")}
          >
            {hiddenByScope} settled or archived hidden — show all
          </Button>
        ) : null}
      </div>

      {selected !== NEW ? (
        <Textarea
          rows={2}
          disabled={busy}
          value={message}
          onChange={(event) => {
            touched();
            setMessage(event.target.value);
          }}
          placeholder="Add a message to send with the comments (optional)"
          aria-label="Message to send with the comments"
        />
      ) : null}

      {sendError !== null ? <ErrorNote message={sendError} /> : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {startWithout ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => done(startWithout.onRun)}
          >
            {startWithout.label}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          className="mr-auto"
          disabled={busy}
          onClick={onClose}
        >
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
                disabled={selected === null || busy}
                onClick={() => {
                  if (selected !== null) done(() => onMoveToComposer(selected));
                }}
              >
                Move to composer
              </Button>
            ) : null}
            <Button
              title={
                selected === null
                  ? "Pick a session first"
                  : "Send now, or right after its current turn"
              }
              disabled={selected === null}
              busy={busy}
              onClick={() => {
                if (selected !== null) send(selected);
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
      <EdgeSheet open title={`Send ${label}`} onClose={close}>
        {body}
      </EdgeSheet>
    );
  }
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent showCloseButton={false} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Send {label}</DialogTitle>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
