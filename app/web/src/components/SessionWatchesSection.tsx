import { useMemo, useState } from "react";
import { Eye, Plus } from "lucide-react";
import type { WatchSummary } from "@assistant/shared/watches";
import type { UIState } from "../hooks/useAssistant.ts";
import { watchPath } from "../hooks/useSessionRouting.ts";
import {
  WATCH_STATE_LABEL,
  WATCH_FREQUENCY_LABEL,
  watchSourceLabel,
} from "../lib/watches.ts";
import { IconButton } from "./common/IconButton.tsx";
import { ListRow } from "./common/ListRow.tsx";
import { EmptyBox, ErrorNote, RefreshIndicator } from "./common/load.tsx";
import { openInApp } from "./schedules/scheduleLinks.ts";
import { InspectorSection } from "./shell/Inspector.tsx";
import {
  useWatchControls,
  type WatchControlActions,
} from "./watches/useWatchControls.ts";
import { useRemoveWatch, WatchRowControls } from "./watches/WatchesPage.tsx";
import { WatchCreateDialog } from "./watches/WatchCreateDialog.tsx";
import { WatchStatus } from "./watches/WatchStatus.tsx";

/**
 * @component SessionWatchesSection
 * @purpose A session's Watches in its inspector: add one, see each one's
 *   status, pause, resume or remove it (`docs/watches.md`).
 * @useWhen The session inspector of a user session.
 * @intent Reads the shared `watches` topic, as the Watches page does. The
 *   prompt, filters, edits and history are on the Watch's detail, which each
 *   name links to.
 */
export function SessionWatchesSection({
  sessionId,
  connected,
  watches,
  answered,
  listError,
  onRetry,
  mutations,
  actions,
  onOpen,
}: {
  sessionId: string;
  connected: boolean;
  watches: readonly WatchSummary[];
  /** The `watches` topic has answered. */
  answered: boolean;
  listError: string | null;
  onRetry: () => void;
  mutations: UIState["watchMutations"];
  actions: WatchControlActions;
  onOpen: (path: string) => void;
}) {
  const [form, setForm] = useState<{ requestId?: string } | null>(null);
  const items = useMemo(
    () => watches.filter((watch) => watch.sessionId === sessionId),
    [watches, sessionId],
  );
  const createKey = `create:${sessionId}`;
  // A row shows its own refusal while the section is unfolded; the create
  // dialog, portaled above it, shows creation's while open.
  const [rowsShown, setRowsShown] = useState(true);
  const homes = useMemo(
    () => [
      ...(rowsShown ? items.map((watch) => watch.id) : []),
      ...(form ? [createKey] : []),
    ],
    [items, form, createKey, rowsShown],
  );
  const controls = useWatchControls(
    `inspector:${sessionId}`,
    mutations,
    actions,
    homes,
  );
  const remove = useRemoveWatch(controls.send);
  const creating = controls.busy(createKey);
  // Consume this form's acknowledgment before a later attempt replaces it.
  if (form?.requestId && controls.savedBy(createKey, form.requestId))
    setForm(null);
  return (
    <>
      <InspectorSection
        id="watches"
        storageScope={`session:${sessionId}`}
        title="Watches"
        icon={<Eye size={13} />}
        summary={items.length ? String(items.length) : undefined}
        onOpenChange={setRowsShown}
        actions={
          <IconButton
            label="Add Watch"
            size="icon-sm"
            onClick={() => setForm({})}
            disabled={!connected || creating}
          >
            <Plus />
          </IconButton>
        }
      >
        {!connected ? (
          <p className="px-1 text-xs text-muted-foreground">
            Connect to the server to manage Watches.
          </p>
        ) : null}
        {connected && !answered && !listError ? (
          <RefreshIndicator label="Loading Watches" />
        ) : null}
        {listError ? (
          <ErrorNote
            message={listError}
            onRetry={connected ? onRetry : undefined}
          />
        ) : null}
        {answered && items.length === 0 ? (
          <EmptyBox variant="inline">
            Add a Watch to prompt this session when a Jira comment, Slack reply,
            GitHub pull request change or CI outcome arrives.
          </EmptyBox>
        ) : null}
        {items.map((row) => {
          const href = watchPath(row.id);
          const error = controls.errorFor(row.id);
          return (
            <ListRow
              key={row.id}
              interaction="content"
              rowProps={{ "data-list-row-id": row.id }}
            >
              <div className="flex w-full min-w-0 flex-col gap-1 px-1 py-1 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1">
                  <a
                    href={href}
                    onClick={(event) => openInApp(event, href, onOpen)}
                    className="min-w-0 flex-1 truncate text-sm font-medium text-foreground hover:underline"
                    title={row.name}
                  >
                    {row.name}
                  </a>
                  <WatchRowControls
                    watch={row}
                    connected={connected}
                    controls={controls}
                    onRemove={(watch) => void remove(watch)}
                  />
                </div>
                <div className="flex flex-wrap justify-between gap-x-2">
                  <span>
                    {watchSourceLabel(row.source)} /{" "}
                    {WATCH_FREQUENCY_LABEL[row.frequency]}
                  </span>
                  <span className="font-medium text-foreground">
                    {WATCH_STATE_LABEL[row.state]}
                  </span>
                </div>
                <WatchStatus watch={row} />
                {error ? <ErrorNote message={error} /> : null}
              </div>
            </ListRow>
          );
        })}
      </InspectorSection>
      {form ? (
        <WatchCreateDialog
          busy={creating}
          disabled={!connected}
          error={
            form.requestId && mutations[createKey]?.requestId === form.requestId
              ? controls.errorFor(createKey)
              : undefined
          }
          onClose={() => setForm(null)}
          onCreate={(fields) => {
            const requestId = controls.send({ ...fields, sessionId });
            if (requestId) setForm({ requestId });
          }}
        />
      ) : null}
    </>
  );
}
