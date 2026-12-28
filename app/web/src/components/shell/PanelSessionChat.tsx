import { MessageSquareQuote, SquareArrowOutUpRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { ModelOption } from "@assistant/shared";
import type { AssistantActions, UIState } from "../../hooks/useAssistant.ts";
import {
  useBackgroundStopPending,
  useComposerDictation,
  useSessionChat,
  useTranscriptPin,
  type SessionChatHost,
} from "../../hooks/useSessionChat.tsx";
import { useTranscriptFocus } from "../../hooks/useTranscriptFocus.ts";
import { visibleModels } from "../../lib/models.ts";
import { startedModelDisabled } from "../../lib/sessionCapabilities.ts";
import { sessionPath } from "../../lib/sessionRoutes.ts";
import { IconButton } from "../common/IconButton.tsx";
import { useSelectionCommentShortcut } from "../review/CommentActuation.tsx";
import { SessionChat } from "../SessionChat.tsx";

/** Width-clamped transcript content measures the panel, not the main pane. */
/** How many of the latest messages a preview draws. */
const PREVIEW_MESSAGES = 12;

const PANEL_WIDTH_STYLE = { "--shell-main-width": "100cqw" } as CSSProperties;

/**
 * @component PanelChatHeader
 * @purpose The compact row over a panel's chat: what it shows, then its actions.
 * @useWhen A right-panel surface shows a session, with or without a chat under it.
 */
export function PanelChatHeader({
  title,
  children,
}: {
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border px-2">
      <div className="min-w-0 flex-1">{title}</div>
      {children}
    </div>
  );
}

/**
 * @component PanelSessionChat
 * @purpose `SessionChat` for a session a right-panel connection is viewing, with
 * the panel's header over it.
 * @useWhen A panel owns an isolated `useAssistant` and its session has arrived.
 * @intent The connection's state answers for the session; the lists come from
 * `host`, and everything a transcript opens lands in the main pane, because a
 * panel exists to stay beside what the main pane shows.
 */
export function PanelSessionChat({
  state,
  actions,
  session,
  host,
  visible,
  draftStorageKey,
  title,
  onOpenInMain,
  pinned = false,
  preview = false,
}: {
  state: UIState;
  actions: AssistantActions;
  session: NonNullable<UIState["session"]>;
  host: SessionChatHost;
  visible: boolean;
  draftStorageKey: string;
  title: ReactNode;
  onOpenInMain: () => void;
  /** This panel shows one session, so nothing may take its connection away. */
  pinned?: boolean;
  /** A read-only look: no composer and no header actions. */
  preview?: boolean;
}) {
  const { sessionId } = session;
  const { onNavigate, onPanelSessionChange, credentialProfiles } = host;
  const sessionRow = host.sessions.find((row) => row.id === sessionId);
  const transcriptPin = useTranscriptPin();
  const focus = useTranscriptFocus({
    actions,
    sessionId,
    onOpenDocument: onNavigate,
  });
  const { setMessageFocus } = focus;
  const [backgroundLedgeOpen, setBackgroundLedgeOpen] = useState(false);
  const backgroundStrip = useMemo(
    () => ({
      open: backgroundLedgeOpen,
      onToggle: () => setBackgroundLedgeOpen((value) => !value),
    }),
    [backgroundLedgeOpen],
  );
  const models = useMemo(
    () => visibleModels(state.models, state.settings),
    [state.models, state.settings],
  );
  // A preview is a glance at where the session stands: its latest turns.
  const previewMessages = useMemo(
    () =>
      preview && state.messages.length > PREVIEW_MESSAGES
        ? state.messages.slice(-PREVIEW_MESSAGES)
        : state.messages,
    [preview, state.messages],
  );
  const chat = useSessionChat({
    state,
    actions,
    host,
    surface:
      session.agentType === "personal-assistant" ? "assistant" : "session",
    session,
    sessionRow,
    messages: previewMessages,
    streaming: state.streaming,
    // A preview is fixed at its latest turns: it offers no earlier history.
    hasOlderMessages: !preview && state.timelineStart > 0,
    draftStorageKey,
    models,
    backgroundStrip,
    backgroundStopPending: useBackgroundStopPending(state),
    dictation: useComposerDictation(state),
    focus,
    transcriptPin,
    onForkSession: host.onForkSession,
    canCreateDrafts: !pinned && !preview,
  });

  // This connection holds what only its chat reads: the ledge's rows while it is
  // expanded, and the library the composer's `/<skill>` rows describe.
  const readsSkills = (session.activeSkills?.length ?? 0) > 0;
  useEffect(() => {
    actions.setTopics([
      ...(backgroundLedgeOpen ? (["background"] as const) : []),
      ...(readsSkills ? (["skills"] as const) : []),
    ]);
  }, [actions, backgroundLedgeOpen, readsSkills]);

  // An unselected tab draws its note where nobody can read it, so only the
  // panel on screen is a home for this session's failures.
  // A preview claims nothing: it draws no failure notes, and the one slot is
  // the right panel's. Its session's failures arrive as toasts instead.
  useEffect(() => {
    if (!visible || preview) return;
    onPanelSessionChange(sessionId);
    return () => onPanelSessionChange(null);
  }, [visible, preview, sessionId, onPanelSessionChange]);

  // A jump this connection resolved lands here when it is to this session; any
  // other session is the main pane's to open.
  const revealToken = state.messageReveal?.token;
  const revealSessionId = state.messageReveal?.sessionId;
  const revealEntryId = state.messageReveal?.entryId;
  useEffect(() => {
    if (revealToken === undefined || !revealSessionId || !revealEntryId) return;
    if (revealSessionId === sessionId)
      setMessageFocus({
        sessionId: revealSessionId,
        entryId: revealEntryId,
        token: revealToken,
      });
    else
      onNavigate(
        `${sessionPath(revealSessionId)}#m-${encodeURIComponent(revealEntryId)}`,
      );
  }, [
    revealToken,
    revealSessionId,
    revealEntryId,
    sessionId,
    setMessageFocus,
    onNavigate,
  ]);

  const openPaObject = useCallback(
    (link: { objectType: string; id: string; href: string }) => {
      if (link.objectType === "approval") actions.revealApproval(link.id);
      else onNavigate(link.href);
    },
    [actions, onNavigate],
  );

  const started = state.messages.some((message) => message.role === "user");
  const account = credentialProfiles.find(
    (profile) =>
      !chat.driveRefusal && profile.id === sessionRow?.credentialProfileId,
  );
  // The bound account's models, once its list is known; none listed reads as
  // unknown, so the server's refusal stays the only gate then.
  const accountModels = useMemo(() => {
    const offered = host.accountModels.filter(
      (model) => model.credentialProfileId === account?.id,
    );
    return offered.length > 0 ? offered : undefined;
  }, [host.accountModels, account?.id]);
  const isModelDisabled = useCallback(
    (model: ModelOption) =>
      startedModelDisabled(
        { harness: session.harness, started, account, accountModels },
        model,
      ),
    [session.harness, started, account, accountModels],
  );
  const commentSelection = chat.commentSelection;
  useSelectionCommentShortcut(Boolean(commentSelection), () =>
    commentSelection?.onComment(),
  );
  return (
    <div
      className="@container flex h-full min-h-0 flex-col"
      style={PANEL_WIDTH_STYLE}
    >
      <PanelChatHeader title={title}>
        {preview ? null : (
          <>
            <IconButton
              label="Add comment"
              title={
                commentSelection ? "Add comment" : "Select text to comment"
              }
              size="icon"
              // Keep the transcript selection the comment anchors to.
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => commentSelection?.onComment()}
              data-comment-actuation
              disabled={!commentSelection}
            >
              <MessageSquareQuote />
            </IconButton>
            <IconButton
              label="Open in main pane"
              size="icon"
              onClick={onOpenInMain}
            >
              <SquareArrowOutUpRight />
            </IconButton>
          </>
        )}
      </PanelChatHeader>
      <SessionChat
        chat={chat}
        showComposer={!preview}
        // A hidden tab keeps its transcript, but nobody sees its card.
        onScheduleChangeCardShown={
          visible ? host.onScheduleChangeCardShown : undefined
        }
        composer={{
          isModelDisabled,
          accountName: account?.name,
        }}
        transcript={{
          onOpenPaObject: openPaObject,
          turnStatsSeed: state.turnStatsSeed,
        }}
      />
    </div>
  );
}
