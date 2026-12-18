import { useMemo, useState } from "react";
import { Eye, Pause, Play, Trash2 } from "lucide-react";
import { watchEnded, type WatchSummary } from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import { useListScroll } from "../../hooks/useListScroll.ts";
import { watchPath } from "../../hooks/useSessionRouting.ts";
import { sessionPath } from "../../lib/sessionRoutes.ts";
import {
  visibleWatches,
  WATCH_FREQUENCY_LABEL,
  WATCH_STATE_LABEL,
  watchSourceLabel,
  type WatchFilter,
} from "../../lib/watches.ts";
import { useDialogs } from "../common/dialogs.tsx";
import { IconButton } from "../common/IconButton.tsx";
import { ListRow } from "../common/ListRow.tsx";
import { EmptyBox, ErrorNote, PaneLoading } from "../common/load.tsx";
import { PageHeader, type PageHeaderBack } from "../PageHeader.tsx";
import { openInApp } from "../schedules/scheduleLinks.ts";
import { useScheduleSessionTitles } from "../schedules/useScheduleSessionTitles.ts";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group.tsx";
import {
  useWatchControls,
  type WatchControlActions,
} from "./useWatchControls.ts";
import { WatchStatus } from "./WatchStatus.tsx";

const WATCH_REMOVE_COPY =
  "This stops future checks and drops any match that hasn't reached the chat. A turn already in chat stays there.";

/** Ask, then remove. Shared by the inspector, the page and the detail. */
export function useRemoveWatch(
  send: ReturnType<typeof useWatchControls>["send"],
) {
  const dialogs = useDialogs();
  return async (watch: Pick<WatchSummary, "id" | "name">) => {
    const confirmed = await dialogs.confirm({
      title: `Remove ${watch.name}?`,
      body: WATCH_REMOVE_COPY,
      danger: true,
      confirmLabel: "Remove Watch",
    });
    return confirmed && send({ kind: "delete", id: watch.id }) !== undefined;
  };
}

/** Pause/resume and remove, as the page and the inspector draw them. */
export function WatchRowControls({
  watch,
  connected,
  controls,
  onRemove,
}: {
  watch: WatchSummary;
  connected: boolean;
  controls: ReturnType<typeof useWatchControls>;
  onRemove: (watch: WatchSummary) => void;
}) {
  const paused = watch.state === "paused";
  const busy = controls.busy(watch.id);
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {watchEnded(watch) ? null : (
        <IconButton
          label={`${paused ? "Resume" : "Pause"} ${watch.name}`}
          size="icon-sm"
          disabled={!connected || busy}
          aria-busy={busy || undefined}
          onClick={() =>
            controls.send({ kind: "setPaused", id: watch.id, paused: !paused })
          }
        >
          {paused ? <Play /> : <Pause />}
        </IconButton>
      )}
      <IconButton
        label={`Remove ${watch.name}`}
        size="icon-sm"
        disabled={!connected || busy}
        onClick={() => onRemove(watch)}
      >
        <Trash2 />
      </IconButton>
    </span>
  );
}

/**
 * @component WatchesPage
 * @purpose Every live Watch across sessions (`/watches`), Current or Ended,
 *   with its session, status, pause/resume and remove (`docs/watches.md`).
 * @useWhen The Watches route without an id, reached from the Schedules
 *   section; on a phone it is an object screen whose Back is the section.
 * @intent The list is the `watches` topic itself: summaries only, so prompts
 *   and history stay on each Watch's detail. Writes need no open session.
 */
export function WatchesPage({
  back,
  watches,
  answered,
  listError,
  onRetry,
  connected,
  mutations,
  actions,
  onOpen,
}: {
  back?: PageHeaderBack | undefined;
  watches: readonly WatchSummary[];
  /** The `watches` topic has answered: an empty list is then really empty. */
  answered: boolean;
  listError: string | null;
  onRetry: () => void;
  connected: boolean;
  mutations: UIState["watchMutations"];
  actions: WatchControlActions;
  onOpen: (path: string) => void;
}) {
  const scrollRef = useListScroll({ listKey: "watches" });
  const [filter, setFilter] = useState<WatchFilter>("current");
  const rows = useMemo(
    () => visibleWatches(watches, filter),
    [watches, filter],
  );
  const titleOf = useScheduleSessionTitles(
    useMemo(() => rows.map((row) => row.sessionId), [rows]),
  );
  // A refusal shows on its row, so only drawn rows claim theirs.
  const homes = useMemo(() => rows.map((row) => row.id), [rows]);
  const controls = useWatchControls("page", mutations, actions, homes);
  const remove = useRemoveWatch(controls.send);
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader back={back} icon={<Eye size={16} />} title="Watches" />
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            A Watch prompts its session when a matching Jira comment, Slack
            reply, GitHub pull request change or CI outcome arrives. Add one
            from a session&apos;s inspector.
          </p>
          {listError ? (
            <ErrorNote message={listError} onRetry={onRetry} />
          ) : null}
          <ToggleGroup
            size="sm"
            variant="outline"
            aria-label="Watches"
            value={[filter]}
            onValueChange={(next) => {
              const picked = next[0];
              if (picked === "current" || picked === "ended") setFilter(picked);
            }}
          >
            <ToggleGroupItem value="current">Current</ToggleGroupItem>
            <ToggleGroupItem value="ended">Ended</ToggleGroupItem>
          </ToggleGroup>
          {!answered ? (
            listError ? null : (
              <PaneLoading className="flex-none p-6" />
            )
          ) : rows.length === 0 ? (
            <EmptyBox>
              {filter === "ended" ? "No ended Watches." : "No current Watches."}
            </EmptyBox>
          ) : (
            <div className="flex flex-col">
              {rows.map((watch) => {
                const href = watchPath(watch.id);
                const title = titleOf(watch.sessionId);
                const session = sessionPath(watch.sessionId);
                const error = controls.errorFor(watch.id);
                return (
                  <ListRow
                    key={watch.id}
                    interaction="content"
                    rowProps={{ "data-list-row-id": watch.id }}
                  >
                    <div className="flex w-full min-w-0 flex-col gap-1 py-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-sm">
                        <a
                          href={href}
                          onClick={(event) => openInApp(event, href, onOpen)}
                          className="min-w-0 basis-full truncate font-medium hover:underline sm:flex-1 sm:basis-auto"
                        >
                          {watch.name}
                        </a>
                        <span className="text-muted-foreground">
                          {watchSourceLabel(watch.source)}
                        </span>
                        <a
                          href={session}
                          onClick={(event) => openInApp(event, session, onOpen)}
                          className="max-w-60 truncate hover:underline"
                        >
                          {title?.existence === "missing"
                            ? "Deleted session"
                            : (title?.title ?? "Session")}
                        </a>
                        <span className="text-muted-foreground">
                          {WATCH_FREQUENCY_LABEL[watch.frequency]}
                        </span>
                        <span className="font-medium">
                          {WATCH_STATE_LABEL[watch.state]}
                        </span>
                        <WatchRowControls
                          watch={watch}
                          connected={connected}
                          controls={controls}
                          onRemove={(target) => void remove(target)}
                        />
                      </div>
                      <WatchStatus watch={watch} />
                      {error ? <ErrorNote message={error} /> : null}
                    </div>
                  </ListRow>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
