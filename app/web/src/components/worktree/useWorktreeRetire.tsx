/**
 * Removing a worktree: the END of a branch's life, and its consent ladder.
 *
 * It is the worktree's only removal. It refreshes the merge target, VERIFIES
 * the branch is contained in it, settles the sessions working there, and only
 * then deletes the checkout and the branch. The server still calls the flow
 * "retire" (`retireWorktree`, `POST /api/worktrees/:id/retire`); the user only
 * ever sees Remove.
 *
 * The ladder is the reason this is a hook rather than a button. A refusal is
 * the server's answer to a verification it actually ran, and ONLY a refusal
 * `force` can answer is escalated: a `refusalKind: "sessions"` one is dropped
 * rather than remembered, because force does not override a running or waiting
 * session, and leaving it on screen would offer a consent that buys nothing.
 *
 * EVERY piece of that state is bound to a worktree ID, and that is the rule
 * this module exists to hold. A refusal is consent-bearing: shown under another
 * branch it would enable a FORCED retirement there, on the strength of a check
 * that ran somewhere else. So the state is keyed, exactly as the surface this
 * moved from keyed it — an unkeyed `useState` in a panel that survives
 * navigation is how that leak happens, and it is silent.
 *
 * It used to live in the Worktrees inbox, which is gone. The capability did not
 * go with it: it moved here, to the worktree's own inspector, with the same
 * dialog, the same escalation rule and the same words.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  SessionListItem,
  WorktreeGitStatus,
  WorktreeRecord,
} from "@assistant/shared";
import { RemoveWorktreeDialog } from "./WorktreeDialogs.tsx";
import { retireWorktree } from "../../lib/worktrees.ts";
import {
  retireOutcomeMessage,
  retireRefusalEscalatable,
} from "../../lib/worktreeRetire.ts";
import { showToast } from "../../lib/toast.ts";

export interface WorktreeRetire {
  /** Open the confirmation. The act itself never runs without it. */
  open: () => void;
  /** A retirement is in flight; the initiating action busies on it (R5). */
  busy: boolean;
  /** Render once, anywhere in the host. */
  dialog: ReactNode;
}

/** Everything one worktree's retirement remembers, and nothing another's may see. */
interface RetireState {
  /** The worktree this state is ABOUT. A mismatch is not this worktree's state. */
  id: string;
  open: boolean;
  busy: boolean;
  /** The last refusal `force` could answer, or a transport failure to retry. */
  error?: string;
  /** Whether that error may be escalated from (a delivery/containment refusal). */
  escalatable: boolean;
}

const NO_RETIRE: RetireState = {
  id: "",
  open: false,
  busy: false,
  escalatable: false,
};

/** A removal's error whose dialog is gone: the one place left is a toast. */
function announceLost(branch: string | undefined, error: string): void {
  showToast(`Removing ${branch ?? "the worktree"}: ${error}`, {
    tone: "error",
  });
}

/**
 * How many sessions the removal will settle — or `undefined` when this browser
 * cannot say.
 *
 * Only LIVE ones count: an archived or settled session is already done with
 * the checkout and the removal will not move it. The ACT is never gated on this —
 * the server recounts under the removal hold and that recount is what protects
 * a running or waiting session — but the NUMBER is consent text, and a count
 * taken from a list that is not authoritative for this socket episode can
 * promise "settles 0 sessions" while the run settles four. So a stale list
 * yields no number and the dialog says it generically instead.
 */
function liveSessionCount(
  worktree: Pick<WorktreeRecord, "id">,
  sessions: SessionListItem[],
  sessionsFresh: boolean,
): number | undefined {
  if (!sessionsFresh) return undefined;
  return sessions.filter(
    (session) =>
      session.worktreeId === worktree.id &&
      (session.isStreaming || !(session.archived || session.settledAt)),
  ).length;
}

export function useWorktreeRetire({
  worktree,
  status,
  sessions,
  sessionsFresh,
  merged,
  canRemove,
  onRetired,
  onDismiss,
}: {
  worktree:
    Pick<WorktreeRecord, "id" | "branch" | "baseBranch" | "path"> | undefined;
  status?: WorktreeGitStatus | undefined;
  sessions: SessionListItem[];
  /** The session list answered in the CURRENT socket episode (`sessionListFresh`). */
  sessionsFresh: boolean;
  /** The pull request for this branch was merged upstream, when that is known. */
  merged: boolean;
  /** The report host checks freshness again before opening and submitting. */
  canRemove?: () => boolean;
  /** Removal succeeded while this host was still mounted. */
  onRetired?: (() => void) | undefined;
  /** The dialog closed, cancelled or after a removal that succeeded. */
  onDismiss?: (() => void) | undefined;
}): WorktreeRetire {
  const [state, setState] = useState<RetireState>(NO_RETIRE);
  const id = worktree?.id;
  // The whole identity guard, in one place: state that is not about THIS
  // worktree is not this worktree's state, so navigating A → B shows B a fresh
  // dialog rather than A's consent-bearing refusal.
  const mine = id !== undefined && state.id === id ? state : NO_RETIRE;
  const branch = worktree?.branch;

  // Every surface that hosts this hook unmounts when the worktree leaves the
  // list, and a removal can fail AFTER its row is gone: a checkout removed but
  // whose branch cleanup failed, or whose folder kept files another user owns,
  // tombstones the row and then reports the error. The HTTP answer and the
  // list broadcast race, in either order or in one React batch:
  // - an answer after the unmount has no inline place left, so it is toasted;
  // - an answer that lands inline is UNREAD until the user dismisses the dialog
  //   or tries again, and an unmount that finds it unread toasts it.
  // `unread` is written when the answer arrives and cleared on dismissal, never
  // derived from a commit: an unmount batched with the answer, or with the
  // Cancel that closes the parent, must see exactly what happened.
  const mounted = useRef(true);
  const unread = useRef<{ branch: string | undefined; error: string }>(
    undefined,
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const left = unread.current;
      unread.current = undefined;
      if (left) announceLost(left.branch, left.error);
    };
  }, []);
  const failed = useCallback(
    (next: RetireState & { error: string }, about: string | undefined) => {
      if (!mounted.current) {
        announceLost(about, next.error);
        return;
      }
      unread.current = { branch: about, error: next.error };
      setState(next);
    },
    [],
  );

  const open = useCallback(() => {
    if (!id || canRemove?.() === false) return;
    setState((current) =>
      current.id === id
        ? { ...current, open: true }
        : { id, open: true, busy: false, escalatable: false },
    );
  }, [id, canRemove]);

  const close = useCallback(() => {
    if (!id) return;
    // Closing keeps the ladder — the refusal is what a reopened dialog
    // escalates from — but retires the transport error it was shown with.
    unread.current = undefined;
    setState((current) =>
      current.id === id ? { ...current, open: false } : current,
    );
    onDismiss?.();
  }, [id, onDismiss]);

  const runRetire = useCallback(
    async (options: { deleteBranch: boolean; force: boolean }) => {
      if (!id || canRemove?.() === false) return;
      unread.current = undefined;
      setState({ id, open: true, busy: true, escalatable: false });
      try {
        const result = await retireWorktree(id, options);
        if (result.status === "refused") {
          // The refusal stays INLINE on the dialog that asked for it: the
          // object is on screen and this control is the retry
          // (`docs/messaging.md`). Only an answerable one enables force — an
          // unanswerable one must not leave a consent that cannot apply.
          failed(
            {
              id,
              open: true,
              busy: false,
              error: result.refusal,
              escalatable: retireRefusalEscalatable(result.refusalKind),
            },
            branch,
          );
          return;
        }
        setState(NO_RETIRE);
        // Only a host still mounted is the surface this dialog belongs to: a
        // success arriving after the row's removal unmounted it must not
        // dismiss whatever the parent shows NOW (a New worktree dialog, say).
        if (mounted.current) {
          onDismiss?.();
          onRetired?.();
        }
        // The success toast, and the sanctioned reason for it: this worktree's
        // own surfaces are going away with the checkout, so the outcome has no
        // object left to sit on and the message NAMES what it happened to. The
        // sentence itself is the shared seam's, because the Pull Requests
        // view's cleanup reports the same run and must not word it differently
        // (`lib/worktreeRetire.ts`).
        showToast(retireOutcomeMessage(result, { forced: options.force }), {
          tone: "success",
        });
      } catch (err) {
        // A transport failure is not a refusal: nothing was verified, so it
        // enables no consent. It is shown where the retry is, when there is
        // still one.
        failed(
          {
            id,
            open: true,
            busy: false,
            error: err instanceof Error ? err.message : String(err),
            escalatable: false,
          },
          branch,
        );
      }
    },
    [id, branch, canRemove, onRetired, onDismiss, failed],
  );

  return {
    open,
    busy: mine.busy,
    dialog:
      mine.open && worktree ? (
        <RemoveWorktreeDialog
          worktree={worktree}
          {...(status !== undefined ? { status } : {})}
          sessionCount={liveSessionCount(worktree, sessions, sessionsFresh)}
          merged={merged}
          // Only an escalatable refusal reaches the consent block; a transport
          // failure is rendered as an error and buys no force.
          {...(mine.escalatable && mine.error ? { refusal: mine.error } : {})}
          busy={mine.busy}
          {...(mine.error !== undefined ? { error: mine.error } : {})}
          onRemove={(options) => void runRetire(options)}
          onClose={close}
        />
      ) : null,
  };
}
