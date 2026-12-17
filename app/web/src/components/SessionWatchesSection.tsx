import { useId, useMemo, useState, type FormEvent } from "react";
import { Eye, Plus } from "lucide-react";
import type { WatchCommand, WatchSummary } from "@assistant/shared/watches";
import type { UIState } from "../hooks/useAssistant.ts";
import { watchPath } from "../hooks/useSessionRouting.ts";
import { WATCH_STATE_LABEL, WATCH_FREQUENCY_LABEL } from "../lib/watches.ts";
import {
  DialogAction,
  DialogHeader,
  DialogOverlay,
} from "./common/dialogs.tsx";
import { IconButton } from "./common/IconButton.tsx";
import { ListRow } from "./common/ListRow.tsx";
import { EmptyBox, ErrorNote, RefreshIndicator } from "./common/load.tsx";
import { openInApp } from "./schedules/scheduleLinks.ts";
import { InspectorSection } from "./shell/Inspector.tsx";
import { Button } from "./ui/button.tsx";
import { DialogFooter } from "./ui/dialog.tsx";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from "./ui/field.tsx";
import { Input } from "./ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "./ui/native-select.tsx";
import { Textarea } from "./ui/textarea.tsx";
import {
  useWatchControls,
  type WatchControlActions,
} from "./watches/useWatchControls.ts";
import { useRemoveWatch, WatchRowControls } from "./watches/WatchesPage.tsx";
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
            Add a Watch to prompt this session when a Jira comment arrives.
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
                    {row.source.issueKey} /{" "}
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
        <WatchForm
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
  onCreate: (
    command: Omit<Extract<WatchCommand, { kind: "create" }>, "sessionId">,
  ) => void;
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
        {/* Locked while the create is pending: success closes the dialog, so
            text typed meanwhile would be lost. A refusal unlocks it intact. */}
        <FieldSet disabled={busy} className="min-w-0">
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
                Leave blank to match any author except the connected Jira
                account.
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
                  {WATCH_FREQUENCY_LABEL.once}
                </NativeSelectOption>
                <NativeSelectOption value="continuous">
                  {WATCH_FREQUENCY_LABEL.continuous}
                </NativeSelectOption>
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-expiry`}>
                Expiry (optional)
              </FieldLabel>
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
        </FieldSet>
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
