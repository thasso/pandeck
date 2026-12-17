import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import type { WatchCommand } from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import {
  WATCH_FREQUENCY_LABEL,
  watchAuthorFields,
  type WatchAuthorChoice,
  type WatchReplySeed,
} from "../../lib/watches.ts";
import {
  DialogAction,
  DialogHeader,
  DialogOverlay,
} from "../common/dialogs.tsx";
import { ErrorNote } from "../common/load.tsx";
import { Button } from "../ui/button.tsx";
import { DialogFooter } from "../ui/dialog.tsx";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "../ui/native-select.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { JiraAuthorPicker } from "./JiraAuthorPicker.tsx";
import {
  useWatchControls,
  type WatchControlActions,
} from "./useWatchControls.ts";

export type WatchCreateFields = Omit<
  Extract<WatchCommand, { kind: "create" }>,
  "sessionId"
>;

/**
 * @component WatchCreateDialog
 * @purpose The one Watch create form (`docs/watches.md`): by hand from the
 *   inspector, or after a posted Jira comment with its source fixed.
 * @useWhen Adding a Watch to the session on screen.
 * @intent With `origin`, the issue and starting comment are the card's and
 *   can't be edited; the server reads the card again. Nothing is created
 *   until **Start Watch**.
 */
export function WatchCreateDialog({
  busy,
  disabled,
  error,
  origin,
  onCreate,
  onClose,
  searchPeople,
}: {
  busy: boolean;
  disabled: boolean;
  error: string | undefined;
  /** The posted comment this Watch starts after. */
  origin?: WatchReplySeed | undefined;
  onCreate: (command: WatchCreateFields) => void;
  onClose: () => void;
  /** The people search, replaceable in tests. */
  searchPeople?: Parameters<typeof JiraAuthorPicker>[0]["search"];
}) {
  const id = useId();
  const [author, setAuthor] = useState<WatchAuthorChoice>({
    kind: "any",
    query: "",
  });
  const [authorError, setAuthorError] = useState<string>();
  const close = () => {
    if (!busy) onClose();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || busy) return;
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? "").trim();
    const chosen = watchAuthorFields(author, origin?.site);
    if ("error" in chosen) {
      setAuthorError(chosen.error);
      return;
    }
    setAuthorError(undefined);
    const afterCommentId = origin ? origin.commentId : field("anchor");
    const expires = field("expiry");
    const site = origin?.site ?? chosen.site;
    onCreate({
      kind: "create",
      name: field("name"),
      issueKey: origin ? origin.issueKey : field("issue"),
      prompt: field("prompt"),
      frequency: field("frequency") === "continuous" ? "continuous" : "once",
      ...(chosen.authorAccountId
        ? { authorAccountId: chosen.authorAccountId }
        : {}),
      ...(afterCommentId ? { afterCommentId } : {}),
      ...(expires ? { expiresAtMs: new Date(expires).getTime() } : {}),
      ...(site ? { site } : {}),
      ...(origin
        ? {
            postedComment: {
              approvalId: origin.approvalId,
              itemIndex: origin.itemIndex,
            },
          }
        : {}),
    });
  };
  return (
    <DialogOverlay onClose={close}>
      <DialogHeader
        title={origin ? "Watch for replies" : "Add Jira Watch"}
        onClose={close}
      />
      <form
        className="grid max-h-80 gap-3 overflow-y-auto p-1 sm:max-h-96"
        onSubmit={submit}
      >
        {/* Locked while the create is pending: success closes the dialog, so
            text typed meanwhile would be lost. A refusal unlocks it intact. */}
        <FieldSet disabled={busy} className="min-w-0">
          <FieldGroup className="gap-3">
            {origin ? (
              <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-sm">
                <p>
                  <span className="text-muted-foreground">Issue </span>
                  <span className="font-mono text-foreground">
                    {origin.issueKey}
                  </span>
                  <span className="text-muted-foreground">
                    {" "}
                    on {origin.site}
                  </span>
                </p>
                <p>
                  <span className="text-muted-foreground">Starts after </span>
                  the comment you posted (
                  <span className="font-mono">{origin.commentId}</span>)
                </p>
                <p className="text-xs text-muted-foreground">
                  Replies posted since then count too.
                </p>
              </div>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                name="name"
                placeholder="QA reply"
                required
                maxLength={120}
                defaultValue={origin ? `Replies on ${origin.issueKey}` : ""}
              />
            </Field>
            {origin ? null : (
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
            )}
            <Field>
              <JiraAuthorPicker
                id={id}
                value={author}
                onChange={(next) => {
                  setAuthor(next);
                  setAuthorError(undefined);
                }}
                originSite={origin?.site}
                error={authorError}
                {...(searchPeople ? { search: searchPeople } : {})}
              />
            </Field>
            {origin ? null : (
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
            )}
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

/**
 * @component WatchReplyDialog
 * @purpose The create form a Jira card's **Watch for replies** opens, sent
 *   on the chat's own connection for the session the card belongs to.
 * @intent Claims its create's refusal while open, like the inspector's form;
 *   it closes once that create is acknowledged.
 */
export function WatchReplyDialog({
  seed,
  connected,
  mutations,
  actions,
  onClose,
  searchPeople,
}: {
  seed: WatchReplySeed;
  connected: boolean;
  mutations: UIState["watchMutations"];
  actions: WatchControlActions;
  onClose: () => void;
  searchPeople?: Parameters<typeof JiraAuthorPicker>[0]["search"];
}) {
  const createKey = `create:${seed.sessionId}`;
  const [requestId, setRequestId] = useState<string>();
  const homes = useMemo(() => [createKey], [createKey]);
  const controls = useWatchControls(
    `reply:${seed.sessionId}`,
    mutations,
    actions,
    homes,
  );
  const saved = controls.savedBy(createKey, requestId);
  useEffect(() => {
    if (saved) onClose();
  }, [saved, onClose]);
  return (
    <WatchCreateDialog
      busy={controls.busy(createKey)}
      disabled={!connected}
      error={
        requestId && mutations[createKey]?.requestId === requestId
          ? controls.errorFor(createKey)
          : undefined
      }
      origin={seed}
      onClose={onClose}
      onCreate={(fields) => {
        const sent = controls.send({ ...fields, sessionId: seed.sessionId });
        if (sent) setRequestId(sent);
      }}
      {...(searchPeople ? { searchPeople } : {})}
    />
  );
}
