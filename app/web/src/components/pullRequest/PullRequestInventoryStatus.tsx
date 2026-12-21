import type { PullRequestInventoryNotice } from "../../hooks/usePullRequestInventory.ts";
import { ErrorNote } from "../common/load.tsx";
import { Alert, AlertAction, AlertDescription } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";

export interface PullRequestRefreshProps {
  notice: PullRequestInventoryNotice | undefined;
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
  if (refresh?.notice === "failed") {
    return (
      <ErrorNote
        message={
          hasSnapshot
            ? "Could not refresh all pull requests. Showing the saved results."
            : "Could not load pull requests from providers."
        }
        onRetry={refresh.onRefresh}
        retryLabel="Refresh"
        retryBusy={refresh.refreshing}
      />
    );
  }
  if (readError) return <ErrorNote message={readError} onRetry={onReload} />;
  if (!refresh?.notice) return null;
  return (
    <Alert role="status">
      <AlertDescription>
        {refresh.notice === "idle"
          ? "Pull requests have not been loaded yet."
          : hasSnapshot
            ? "Automatic pull request refresh is off. Showing the saved results."
            : "Automatic pull request refresh is off."}
      </AlertDescription>
      <AlertAction>
        <Button
          size="xs"
          variant="outline"
          busy={refresh.refreshing}
          onClick={refresh.onRefresh}
        >
          Refresh
        </Button>
      </AlertAction>
    </Alert>
  );
}
