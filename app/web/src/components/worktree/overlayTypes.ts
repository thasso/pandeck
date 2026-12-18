/**
 * Narrow prop types for the worktree overlays, so the lazy overlay chunk does
 * not depend on the full UIState shape.
 */
import type {
  AppSettings,
  ProjectRecord,
  SessionListItem,
  WorktreeGitStatus,
  WorktreeMergePhase,
  WorktreeRecord,
} from "@assistant/shared";

export type { ProjectRecord };

export interface UIStateWorktreeSlice {
  worktrees: WorktreeRecord[] | null;
  worktreeStatuses: Record<string, WorktreeGitStatus>;
  worktreeNameProposal: { requestId: string; name: string } | null;
  worktreeMerge: Record<
    string,
    {
      phase: WorktreeMergePhase;
      message?: string;
      conflictPaths?: string[];
      agentSessionId?: string;
    }
  >;
  settings: AppSettings;
  /** For the removal dialog's count of the sessions it settles. */
  sessions: SessionListItem[];
  sessionListFresh: boolean;
}
