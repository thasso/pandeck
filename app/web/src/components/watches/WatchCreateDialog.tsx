import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import type { WatchCommand } from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import {
  GITHUB_WATCH_EVENT_LABEL,
  githubWatchFields,
  slackWatchFields,
  WATCH_FREQUENCY_LABEL,
  watchAuthorFields,
  type GithubWatchDraft,
  type SlackWatchDraft,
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
  FieldError,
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

type CreateCommand = Extract<WatchCommand, { kind: "create" }>;
/** One source's create fields; the session is the caller's. */
export type WatchCreateFields = CreateCommand extends infer C
  ? C extends CreateCommand
    ? Omit<C, "sessionId">
    : never
  : never;

type SourceKind = "jira" | "slack" | "github";
type SlackField = "channel" | "thread" | "actor";
type GithubField = "repo" | "number" | "start";

/** Each source's own text fields, saved while another source is shown. */
const SOURCE_FIELDS = {
  jira: ["issue", "anchor"],
  slack: ["channel", "thread", "actor"],
  github: ["repo", "number"],
} as const;

const GITHUB_START_HELP = {
  now: "Only a change after you start the Watch counts. GitHub is checked about every five minutes, so a change undone between checks isn't seen.",
  includeCurrent:
    "If the pull request is already in this state, the Watch prompts the session right away.",
} as const;

const SLACK_START_HELP: Record<SlackWatchDraft["start"], string> = {
  now: "Only replies posted after you start the Watch count.",
  afterRoot:
    "Replies already in the thread count too, so the first check can prompt the session right away.",
};

/**
 * @component WatchCreateDialog
 * @purpose The one Watch create form (`docs/watches.md`): a Jira issue or a
 *   Slack thread by hand from the inspector, or after a posted Jira comment
 *   with its source fixed.
 * @useWhen Adding a Watch to the session on screen.
 * @intent With `origin`, the issue and starting comment are the card's and
 *   can't be edited; the server reads the card again. Only the chosen
 *   source's fields are sent, and a refusal shows only while that source is
 *   chosen. Nothing is created until **Start Watch**.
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
  const [kind, setKind] = useState<SourceKind>("jira");
  const source: SourceKind = origin ? "jira" : kind;
  const [drafts, setDrafts] = useState({
    issue: "",
    anchor: "",
    channel: "",
    thread: "",
    actor: "",
    repo: "",
    number: "",
  });
  // The source a sent create was for: its refusal belongs to that form only.
  const [sentFor, setSentFor] = useState<SourceKind>();
  const [author, setAuthor] = useState<WatchAuthorChoice>({
    kind: "any",
    query: "",
  });
  const [authorError, setAuthorError] = useState<string>();
  const [slackStart, setSlackStart] = useState<SlackWatchDraft["start"]>("now");
  const [slackError, setSlackError] = useState<{
    field: SlackField;
    error: string;
  }>();
  const [githubEvent, setGithubEvent] =
    useState<GithubWatchDraft["event"]>("merged");
  const [githubStart, setGithubStart] =
    useState<GithubWatchDraft["start"]>("now");
  const [githubError, setGithubError] = useState<{
    field: GithubField;
    error: string;
  }>();
  const close = () => {
    if (!busy) onClose();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || busy) return;
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? "").trim();
    const expires = field("expiry");
    const settings = {
      kind: "create" as const,
      name: field("name"),
      prompt: field("prompt"),
      frequency:
        field("frequency") === "continuous"
          ? ("continuous" as const)
          : ("once" as const),
      ...(expires ? { expiresAtMs: new Date(expires).getTime() } : {}),
    };
    if (source === "github") {
      const github = githubWatchFields({
        repo: field("repo"),
        number: field("number"),
        event: githubEvent,
        start: githubStart,
      });
      if ("error" in github) {
        setGithubError(github);
        return;
      }
      setGithubError(undefined);
      setSentFor("github");
      onCreate({ ...settings, ...github });
      return;
    }
    if (source === "slack") {
      const slack = slackWatchFields({
        channelId: field("channel"),
        threadTs: field("thread"),
        actorUserId: field("actor"),
        start: slackStart,
      });
      if ("error" in slack) {
        setSlackError(slack);
        return;
      }
      setSlackError(undefined);
      setSentFor("slack");
      onCreate({ ...settings, ...slack });
      return;
    }
    const chosen = watchAuthorFields(author, origin?.site);
    if ("error" in chosen) {
      setAuthorError(chosen.error);
      return;
    }
    setAuthorError(undefined);
    const afterCommentId = origin ? origin.commentId : field("anchor");
    const site = origin?.site ?? chosen.site;
    setSentFor("jira");
    onCreate({
      ...settings,
      issueKey: origin ? origin.issueKey : field("issue"),
      ...(chosen.authorAccountId
        ? { authorAccountId: chosen.authorAccountId }
        : {}),
      ...(afterCommentId ? { afterCommentId } : {}),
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
  const slackInvalid = (name: SlackField) =>
    slackError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": `${id}-${name}-error`,
        }
      : {};
  const slackFieldError = (name: SlackField) =>
    slackError?.field === name ? (
      <FieldError id={`${id}-${name}-error`}>{slackError.error}</FieldError>
    ) : null;
  const githubInvalid = (name: GithubField) =>
    githubError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": `${id}-gh-${name}-error`,
        }
      : {};
  const githubFieldError = (name: GithubField) =>
    githubError?.field === name ? (
      <FieldError id={`${id}-gh-${name}-error`}>{githubError.error}</FieldError>
    ) : null;
  return (
    <DialogOverlay onClose={close}>
      <DialogHeader
        title={origin ? "Watch for replies" : "Add Watch"}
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
            ) : (
              <Field className="min-w-0">
                <FieldLabel htmlFor={`${id}-source`}>Source</FieldLabel>
                <NativeSelect
                  id={`${id}-source`}
                  value={kind}
                  onChange={(event) => {
                    const fields = new FormData(event.currentTarget.form!);
                    // Save only the subtree that's mounted. Restore all of its
                    // fields together, including the filter and backfill start.
                    const draft = { ...drafts };
                    for (const field of SOURCE_FIELDS[kind])
                      draft[field] = String(fields.get(field) ?? "");
                    setDrafts(draft);
                    const next = event.target.value;
                    setKind(
                      next === "slack" || next === "github" ? next : "jira",
                    );
                    setAuthorError(undefined);
                    setSlackError(undefined);
                    setGithubError(undefined);
                    setSentFor(undefined);
                  }}
                >
                  <NativeSelectOption value="jira">
                    Jira issue comments
                  </NativeSelectOption>
                  <NativeSelectOption value="slack">
                    Slack thread replies
                  </NativeSelectOption>
                  <NativeSelectOption value="github">
                    GitHub pull request state
                  </NativeSelectOption>
                </NativeSelect>
              </Field>
            )}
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
            {source === "github" ? (
              <Fragment key="github">
                <Field>
                  <FieldLabel htmlFor={`${id}-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-repo`}
                    name="repo"
                    defaultValue={drafts.repo}
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...githubInvalid("repo")}
                  />
                  <FieldDescription>
                    The pull request’s base repository on GitHub.com, as
                    owner/repo.
                  </FieldDescription>
                  {githubFieldError("repo")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-number`}>
                    Pull request number
                  </FieldLabel>
                  <Input
                    id={`${id}-number`}
                    name="number"
                    defaultValue={drafts.number}
                    placeholder="42"
                    required
                    maxLength={16}
                    inputMode="numeric"
                    autoComplete="off"
                    {...githubInvalid("number")}
                  />
                  {githubFieldError("number")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-event`}>Event</FieldLabel>
                  <NativeSelect
                    id={`${id}-event`}
                    value={githubEvent}
                    aria-describedby={`${id}-event-help`}
                    onChange={(event) => {
                      const next = event.target.value;
                      setGithubEvent(
                        next === "closed" || next === "reopened"
                          ? next
                          : "merged",
                      );
                      if (next === "reopened") setGithubStart("now");
                      setGithubError(undefined);
                    }}
                  >
                    {(["merged", "closed", "reopened"] as const).map(
                      (value) => (
                        <NativeSelectOption key={value} value={value}>
                          {GITHUB_WATCH_EVENT_LABEL[value]}
                        </NativeSelectOption>
                      ),
                    )}
                  </NativeSelect>
                  <FieldDescription id={`${id}-event-help`}>
                    {githubEvent === "reopened"
                      ? "Counts only after a check has seen the pull request closed."
                      : "A merge ends the Watch, whichever event it waits for."}
                  </FieldDescription>
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-gh-start`}>Start</FieldLabel>
                  <NativeSelect
                    id={`${id}-gh-start`}
                    value={githubStart}
                    aria-describedby={`${id}-gh-start-help`}
                    onChange={(event) => {
                      setGithubStart(
                        event.target.value === "includeCurrent"
                          ? "includeCurrent"
                          : "now",
                      );
                      setGithubError(undefined);
                    }}
                    {...githubInvalid("start")}
                  >
                    <NativeSelectOption value="now">
                      Changes from now
                    </NativeSelectOption>
                    {githubEvent === "reopened" ? null : (
                      <NativeSelectOption value="includeCurrent">
                        Include its current state
                      </NativeSelectOption>
                    )}
                  </NativeSelect>
                  <FieldDescription id={`${id}-gh-start-help`}>
                    {GITHUB_START_HELP[githubStart]}
                  </FieldDescription>
                  {githubFieldError("start")}
                </Field>
              </Fragment>
            ) : source === "slack" ? (
              <Fragment key="slack">
                <Field>
                  <FieldLabel htmlFor={`${id}-channel`}>
                    Slack conversation ID
                  </FieldLabel>
                  <Input
                    id={`${id}-channel`}
                    name="channel"
                    defaultValue={drafts.channel}
                    placeholder="C0123ABCD"
                    required
                    maxLength={40}
                    autoComplete="off"
                    spellCheck={false}
                    {...slackInvalid("channel")}
                  />
                  <FieldDescription>
                    In Slack, use <strong>Copy link</strong> on the thread’s
                    first message. The ID follows <code>/archives/</code> and
                    starts with C, G or D (for a DM).
                  </FieldDescription>
                  {slackFieldError("channel")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-thread`}>
                    Thread timestamp
                  </FieldLabel>
                  <Input
                    id={`${id}-thread`}
                    name="thread"
                    defaultValue={drafts.thread}
                    placeholder="1717426730.000100"
                    required
                    maxLength={40}
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    {...slackInvalid("thread")}
                  />
                  <FieldDescription>
                    The same link ends in <code>p</code> and 16 digits. Enter
                    them with a dot before the last six:{" "}
                    <code>p1717426730000100</code> is{" "}
                    <code>1717426730.000100</code>.
                  </FieldDescription>
                  {slackFieldError("thread")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-actor`}>
                    Slack member ID (optional)
                  </FieldLabel>
                  <Input
                    id={`${id}-actor`}
                    name="actor"
                    defaultValue={drafts.actor}
                    placeholder="U0123ABCD"
                    maxLength={40}
                    autoComplete="off"
                    spellCheck={false}
                    {...slackInvalid("actor")}
                  />
                  <FieldDescription>
                    Only this person’s replies wake the Watch. Copy it from
                    their Slack profile. Leave empty for anyone but you.
                  </FieldDescription>
                  {slackFieldError("actor")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-start`}>Start</FieldLabel>
                  <NativeSelect
                    id={`${id}-start`}
                    value={slackStart}
                    aria-describedby={`${id}-start-help`}
                    onChange={(event) =>
                      setSlackStart(
                        event.target.value === "afterRoot"
                          ? "afterRoot"
                          : "now",
                      )
                    }
                  >
                    <NativeSelectOption value="now">
                      New replies only
                    </NativeSelectOption>
                    <NativeSelectOption value="afterRoot">
                      Include existing replies
                    </NativeSelectOption>
                  </NativeSelect>
                  <FieldDescription id={`${id}-start-help`}>
                    {SLACK_START_HELP[slackStart]}
                  </FieldDescription>
                </Field>
              </Fragment>
            ) : (
              <Fragment key="jira">
                {origin ? null : (
                  <Field>
                    <FieldLabel htmlFor={`${id}-issue`}>
                      Jira issue key
                    </FieldLabel>
                    <Input
                      id={`${id}-issue`}
                      name="issue"
                      defaultValue={drafts.issue}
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
                      defaultValue={drafts.anchor}
                      inputMode="numeric"
                      maxLength={32}
                    />
                    <FieldDescription>
                      Leave blank to start with new comments only.
                    </FieldDescription>
                  </Field>
                )}
              </Fragment>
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
        {error && sentFor === source ? <ErrorNote message={error} /> : null}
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
