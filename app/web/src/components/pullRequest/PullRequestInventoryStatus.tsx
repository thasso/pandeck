import type { PullRequestInventoryNotice } from "../../hooks/usePullRequestInventory.ts";
import { ErrorNote } from "../common/load.tsx";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";

export interface PullRequestRefreshProps {
  notice: PullRequestInventoryNotice | undefined;
  /** Why, for a `failed` notice (`usePullRequestInventory`). */
  detail?: string | undefined;
  /**
   * What the answered lists could not read, whatever the notice: a failure
   * elsewhere or sync being off does not make it less true.
   */
  limitation?: string | undefined;
  refreshing: boolean;
  onRefresh: () => void;
}

/** The active inbox surface owns this note, even when both panes are visible. */
export function PullRequestInventoryStatus({
  refresh,
  hasSnapshot,
  readError,
  onReload,
}: {
  refresh: PullRequestRefreshProps | undefined;
  hasSnapshot: boolean;
  readError: string | undefined;
  onReload: () => void;
}) {
  const note = inventoryNote(refresh, hasSnapshot, readError, onReload);
  if (!refresh?.limitation) return note;
  return (
    <>
      {note}
      <Alert role="status">
        <AlertDescription>{refresh.limitation}</AlertDescription>
      </Alert>
    </>
  );
}

function inventoryNote(
  refresh: PullRequestRefreshProps | undefined,
  hasSnapshot: boolean,
  readError: string | undefined,
  onReload: () => void,
) {
  if (refresh?.notice === "failed") {
    return (
      <ErrorNote
        message={
          <NoticeAction
            message={withDetail(
              hasSnapshot
                ? "Could not refresh all pull requests. Showing the saved results."
                : "Could not load pull requests from providers.",
              refresh.detail,
            )}
            label="Refresh"
            busy={refresh.refreshing}
            onAction={refresh.onRefresh}
          />
        }
      />
    );
  }
  if (readError) {
    return (
      <ErrorNote
        message={
          <NoticeAction message={readError} label="Retry" onAction={onReload} />
        }
      />
    );
  }
  if (!refresh?.notice) return null;
  return (
    <Alert role="status">
      <AlertDescription>
        <NoticeAction
          message={
            refresh.notice === "idle"
              ? "Pull requests have not been loaded yet."
              : hasSnapshot
                ? "Automatic pull request refresh is off. Showing the saved results."
                : "Automatic pull request refresh is off."
          }
          label="Refresh"
          busy={refresh.refreshing}
          onAction={refresh.onRefresh}
        />
      </AlertDescription>
    </Alert>
  );
}

function withDetail(message: string, detail: string | undefined): string {
  return detail ? `${message} ${detail}` : message;
}

/** Let the copy wrap beside the button at its actual width, spinner included. */
function NoticeAction({
  message,
  label,
  busy = false,
  onAction,
}: {
  message: string;
  label: string;
  busy?: boolean;
  onAction: () => void;
}) {
  return (
    <div className="flex items-start gap-2">
      <span className="min-w-0 flex-1 self-center">{message}</span>
      <Button size="xs" variant="outline" busy={busy} onClick={onAction}>
        {label}
      </Button>
    </div>
  );
}
