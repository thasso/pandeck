import { useEffect, useId, useState, type FormEvent } from "react";
import { Eye, Pause, Play, Plus, Trash2 } from "lucide-react";
import {
  jiraCommentHref,
  type SessionWatch,
  type WatchCommand,
} from "@assistant/shared/watches";
import type { AssistantActions } from "../hooks/useAssistant.ts";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../lib/loadState.ts";
import {
  DialogAction,
  DialogHeader,
  DialogOverlay,
  useDialogs,
} from "./common/dialogs.tsx";
import { IconButton } from "./common/IconButton.tsx";
import { ListRow } from "./common/ListRow.tsx";
import { EmptyBox, ErrorNote, RefreshIndicator } from "./common/load.tsx";
import { InspectorSection } from "./shell/Inspector.tsx";
import { useOnScreen } from "./shell/onScreen.tsx";
import { Button } from "./ui/button.tsx";
import { DialogFooter } from "./ui/dialog.tsx";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "./ui/field.tsx";
import { Input } from "./ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "./ui/native-select.tsx";
import { Textarea } from "./ui/textarea.tsx";

type WatchActions = Pick<
  AssistantActions,
  "requestWatches" | "changeWatch" | "claimWatchControls"
>;

const stamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const STATE = {
  active: "Active",
  paused: "Paused",
  completed: "Completed",
  expired: "Expired",
};
const DELIVERY = {
  pending: "Waiting to prompt this session",
  delivering: "Turn in progress",
  delivered: "Turn completed",
  interrupted: "Delivery interrupted",
  failed: "Turn did not complete",
  uncertain: "Admission uncertain",
  expired: "Expired before delivery",
};

export function SessionWatchesSection({
  sessionId,
  connected,
  list,
  mutation,
  requestWatches,
  changeWatch,
  claimWatchControls,
}: WatchActions & {
  sessionId: string;
  connected: boolean;
  list: LoadState<SessionWatch[]> | undefined;
  mutation: { requestId: string; load: LoadState<true> } | undefined;
}) {
  const onScreen = useOnScreen();
  const [form, setForm] = useState<{ requestId?: string } | null>(null);
  const dialogs = useDialogs();
  useEffect(() => {
    if (connected && onScreen) requestWatches(sessionId);
  }, [connected, onScreen, requestWatches, sessionId]);
  useEffect(() => {
    claimWatchControls(sessionId, onScreen);
    return () => claimWatchControls(sessionId, false);
  }, [claimWatchControls, onScreen, sessionId]);

  const items = list && dataOf(list);
  const readError = list && errorOf(list);
  const busy = mutation !== undefined && isPending(mutation.load);
  const formMutation =
    mutation?.requestId === form?.requestId ? mutation?.load : undefined;
  // Consume this form's acknowledgment before a later row action replaces it.
  if (formMutation?.status === "ready") setForm(null);
  const mutationError = mutation && errorOf(mutation.load);
  const remove = async (id: string, name: string) => {
    if (
      await dialogs.confirm({
        title: `Remove ${name}?`,
        body: "This stops future checks and drops any match that hasn't reached the chat. A turn already in chat stays there.",
        danger: true,
        confirmLabel: "Remove Watch",
      })
    )
      changeWatch(sessionId, { kind: "delete", id });
  };
  return (
    <>
      <InspectorSection
        id="watches"
        storageScope={`session:${sessionId}`}
        title="Watches"
        icon={<Eye size={13} />}
        summary={items?.length ? String(items.length) : undefined}
        actions={
          <IconButton
            label="Add Watch"
            size="icon-sm"
            onClick={() => setForm({})}
            disabled={!connected || busy}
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
        {connected && (!list || isPending(list)) ? (
          <RefreshIndicator
            label={items ? "Refreshing Watches" : "Loading Watches"}
          />
        ) : null}
        {readError ? (
          <ErrorNote
            message={readError}
            onRetry={connected ? () => requestWatches(sessionId) : undefined}
          />
        ) : null}
        {items?.length === 0 ? (
          <EmptyBox variant="inline">
            Add a Watch to prompt this session when a Jira comment arrives.
          </EmptyBox>
        ) : null}
        {items?.map((row) => {
          const { source, delivery, lastMatch } = row;
          const paused = row.state === "paused";
          const canToggle = paused || row.state === "active";
          return (
            <ListRow
              key={row.id}
              interaction="content"
              rowProps={{ "data-list-row-id": row.id }}
            >
              <div className="flex w-full min-w-0 flex-col gap-1 px-1 py-1 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1">
                  <span
                    className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                    title={row.name}
                  >
                    {row.name}
                  </span>
                  {canToggle ? (
                    <IconButton
                      label={`${paused ? "Resume" : "Pause"} ${row.name}`}
                      size="icon-sm"
                      disabled={!connected || busy}
                      onClick={() =>
                        changeWatch(sessionId, {
                          kind: "setPaused",
                          id: row.id,
                          paused: !paused,
                        })
                      }
                    >
                      {paused ? <Play /> : <Pause />}
                    </IconButton>
                  ) : null}
                  <IconButton
                    label={`Remove ${row.name}`}
                    size="icon-sm"
                    disabled={!connected || busy}
                    onClick={() => void remove(row.id, row.name)}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
                <div className="flex flex-wrap justify-between gap-x-2">
                  <span>
                    {source.issueKey} /{" "}
                    {row.frequency === "once" ? "Once" : "Continuous"}
                  </span>
                  <span className="font-medium text-foreground">
                    {STATE[row.state]}
                  </span>
                </div>
                <p>
                  {row.lastCheckedAtMs === undefined
                    ? "Not checked yet"
                    : `Checked ${stamp.format(row.lastCheckedAtMs)}`}
                </p>
                {row.expiresAtMs !== undefined ? (
                  <p>Expires {stamp.format(row.expiresAtMs)}</p>
                ) : null}
                {lastMatch ? (
                  <div className="flex flex-wrap gap-x-2">
                    <span>
                      {lastMatch.count}{" "}
                      {lastMatch.count === 1 ? "match" : "matches"}
                    </span>
                    {lastMatch.comments.map((ref) => {
                      const href = jiraCommentHref(ref);
                      return href ? (
                        <a
                          key={ref.commentId}
                          className="text-primary underline"
                          href={href}
                          target="_blank"
                          rel="noreferrer"
                        >
                          #{ref.commentId}
                        </a>
                      ) : null;
                    })}
                  </div>
                ) : null}
                {delivery ? (
                  <p title={stamp.format(delivery.atMs)}>
                    {DELIVERY[delivery.state]}
                  </p>
                ) : null}
                {delivery?.detail ? <p>{delivery.detail}</p> : null}
                <p
                  className="line-clamp-2 break-words"
                  title={row.reaction.prompt}
                >
                  Prompt: {row.reaction.prompt}
                </p>
                {source.authorAccountId ||
                source.start.kind === "afterComment" ? (
                  <p className="break-all">
                    {source.authorAccountId
                      ? `Author ${source.authorAccountId}`
                      : "Any other Jira author"}
                    {source.start.kind === "afterComment"
                      ? ` / After #${source.start.commentId}`
                      : ""}
                  </p>
                ) : null}
                {row.checkError ? <ErrorNote message={row.checkError} /> : null}
              </div>
            </ListRow>
          );
        })}
      </InspectorSection>
      {mutationError && !form ? <ErrorNote message={mutationError} /> : null}
      {form ? (
        <WatchForm
          busy={busy}
          disabled={!connected}
          error={formMutation && errorOf(formMutation)}
          onClose={() => setForm(null)}
          onCreate={(command) => {
            const requestId = changeWatch(sessionId, command);
            if (requestId) setForm({ requestId });
          }}
        />
      ) : null}
    </>
  );
}

function WatchForm({
  busy,
  disabled,
  error,
  onCreate,
  onClose,
}: {
  busy: boolean;
  disabled: boolean;
  error: string | undefined;
  onCreate: (command: Extract<WatchCommand, { kind: "create" }>) => void;
  onClose: () => void;
}) {
  const id = useId();
  const close = () => {
    if (!busy) onClose();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || busy) return;
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? "").trim();
    const authorAccountId = field("author");
    const afterCommentId = field("anchor");
    const expires = field("expiry");
    onCreate({
      kind: "create",
      name: field("name"),
      issueKey: field("issue"),
      prompt: field("prompt"),
      frequency: field("frequency") === "continuous" ? "continuous" : "once",
      ...(authorAccountId ? { authorAccountId } : {}),
      ...(afterCommentId ? { afterCommentId } : {}),
      ...(expires ? { expiresAtMs: new Date(expires).getTime() } : {}),
    });
  };
  return (
    <DialogOverlay onClose={close}>
      <DialogHeader title="Add Jira Watch" onClose={close} />
      <form
        className="grid max-h-80 gap-3 overflow-y-auto p-1 sm:max-h-96"
        onSubmit={submit}
      >
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
            <Input
              id={`${id}-name`}
              name="name"
              placeholder="QA reply"
              required
              maxLength={120}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-issue`}>Jira issue key</FieldLabel>
            <Input
              id={`${id}-issue`}
              name="issue"
              placeholder="PROJECT-42"
              required
              maxLength={100}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-author`}>
              Author account ID (optional)
            </FieldLabel>
            <Input id={`${id}-author`} name="author" maxLength={128} />
            <FieldDescription>
              Leave blank to match any author except the connected Jira account.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-anchor`}>
              After comment ID (optional)
            </FieldLabel>
            <Input
              id={`${id}-anchor`}
              name="anchor"
              inputMode="numeric"
              maxLength={32}
            />
            <FieldDescription>
              Leave blank to start with new comments only.
            </FieldDescription>
          </Field>
          <Field className="min-w-0">
            <FieldLabel htmlFor={`${id}-frequency`}>Run</FieldLabel>
            <NativeSelect
              id={`${id}-frequency`}
              name="frequency"
              defaultValue="once"
            >
              <NativeSelectOption value="once">
                On the first match
              </NativeSelectOption>
              <NativeSelectOption value="continuous">
                On new matches
              </NativeSelectOption>
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-expiry`}>Expiry (optional)</FieldLabel>
            <Input id={`${id}-expiry`} name="expiry" type="datetime-local" />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-prompt`}>
              Prompt for this session
            </FieldLabel>
            <Textarea
              id={`${id}-prompt`}
              name="prompt"
              required
              maxLength={8000}
              placeholder="Assess the reply and tell me what it changes."
            />
          </Field>
        </FieldGroup>
        {error ? <ErrorNote message={error} /> : null}
        <DialogFooter className="mx-0 mb-0">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={close}
          >
            Cancel
          </Button>
          <DialogAction submit busy={busy} disabled={disabled}>
            Start Watch
          </DialogAction>
        </DialogFooter>
      </form>
    </DialogOverlay>
  );
}
