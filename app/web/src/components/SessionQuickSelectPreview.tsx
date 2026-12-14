import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  useAssistant,
  type AssistantActions,
  type UIState,
} from "../hooks/useAssistant.ts";
import type { SessionChatHost } from "../hooks/useSessionChat.tsx";
import { Skeleton, Spinner } from "./common/load.tsx";
import { UnavailableSessionPanel } from "./SessionStage.tsx";
import {
  PanelChatHeader,
  PanelSessionChat,
} from "./shell/PanelSessionChat.tsx";

/** How long a moved selection rests before its session is loaded. */
const SETTLE_MS = 80;

interface PreviewConnection {
  state: UIState;
  actions: AssistantActions;
}

const PreviewConnectionContext = createContext<PreviewConnection | null>(null);

/**
 * The preview's own connection (the server binds one viewed session per
 * connection, as for `SessionPanel`). Opened ahead of or with the dialog's
 * first open and kept, so later opens skip the connect. It views a session only
 * while a `SessionQuickSelectPreview` asks for one: viewing marks it read.
 */
export function SessionPreviewConnection({
  children,
}: {
  children: ReactNode;
}) {
  const { state, actions } = useAssistant({ isolated: true, preview: true });
  const value = useMemo(() => ({ state, actions }), [state, actions]);
  return (
    <PreviewConnectionContext.Provider value={value}>
      {children}
    </PreviewConnectionContext.Provider>
  );
}

/**
 * The quick-select dialog's look at the selected session: its transcript,
 * without a composer. Until the selected session arrives, its title and a
 * transcript placeholder stand in — never the previous session's rows.
 */
export function SessionQuickSelectPreview({
  sessionId,
  host,
}: {
  sessionId: string;
  host: SessionChatHost;
}) {
  const connection = useContext(PreviewConnectionContext);
  // The first selection loads at once; arrowing through the list should not
  // load every session it passes.
  const [shownId, setShownId] = useState(sessionId);
  useEffect(() => {
    if (sessionId === shownId) return;
    const timer = setTimeout(() => setShownId(sessionId), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [sessionId, shownId]);

  const connected = connection?.state.connected ?? false;
  const actions = connection?.actions;
  // Each request is paired with its own release: moving on, closing the
  // dialog, a search with no results and a window too narrow for the preview
  // all unmount or move this, and none may leave the session viewed — even
  // when its snapshot has not arrived yet (release cancels a pending load).
  useEffect(() => {
    if (!connected || !actions || !shownId) return;
    actions.loadSession(shownId);
    return () => actions.releaseSessionView(shownId);
  }, [connected, actions, shownId]);

  const row = host.sessions.find((session) => session.id === sessionId);
  const title = row?.title.trim() || "Untitled session";
  const session = connection?.state.session;
  const unavailable = connection?.state.unopenableSessions[sessionId];

  if (unavailable && session?.sessionId !== sessionId)
    return <UnavailableSessionPanel title={title} message={unavailable} />;

  if (!connection || !session || session.sessionId !== sessionId)
    return (
      <div className="flex h-full min-h-0 flex-col" role="status">
        <PanelChatHeader
          title={
            <span className="truncate px-2 text-sm font-medium">{title}</span>
          }
        >
          <Spinner size="sm" className="mr-2 text-muted-foreground" />
        </PanelChatHeader>
        <span className="sr-only">Opening session…</span>
        <TranscriptSkeleton />
      </div>
    );

  return (
    <PanelSessionChat
      state={connection.state}
      actions={connection.actions}
      session={session}
      host={host}
      visible
      preview
      draftStorageKey={`assistant.composerDraft.preview:${session.sessionId}`}
      title={<span className="truncate px-2 text-sm font-medium">{title}</span>}
      onOpenInMain={() => host.onOpenSession(session.sessionId)}
    />
  );
}

/** A transcript's silhouette: a user prompt, then an answer, twice. */
function TranscriptSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 overflow-hidden px-4 py-6">
      {[0, 1].map((turn) => (
        <div key={turn} className="flex flex-col gap-3">
          <Skeleton className="ml-auto h-9 w-2/5" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      ))}
    </div>
  );
}
