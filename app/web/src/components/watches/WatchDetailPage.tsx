import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Eye, Pause, Play, Trash2 } from "lucide-react";
import {
  githubActionsRunHref,
  githubActionsRunLocator,
  githubActionsWorkflowHref,
  githubCommitHref,
  githubIssueHref,
  githubPullRequestHref,
  githubReviewCommentHref,
  jiraIssueHref,
  isGithubActionsWorkflowFile,
  isGmailThreadId,
  githubWatchRepo,
  slackThreadHref,
  watchEnded,
  watchHasPendingMatch,
  type WatchDetail,
  type WatchSummary,
} from "@assistant/shared/watches";
import type { AssistantActions, UIState } from "../../hooks/useAssistant.ts";
import { WATCHES_PATH } from "../../hooks/useSessionRouting.ts";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../../lib/loadState.ts";
import { sessionPath } from "../../lib/sessionRoutes.ts";
import {
  formatWatchTime,
  GITHUB_ACTIONS_RUN_RULES,
  GITHUB_ACTIONS_WORKFLOW_EVENT_HELP,
  GITHUB_ACTIONS_WORKFLOW_RULES,
  githubActionsWorkflowEventLabel,
  GITHUB_CI_EVENT_LABEL,
  GITHUB_COMMENT_AUTHORS_HELP,
  GITHUB_ISSUE_COMMENT_RULES,
  GITHUB_REVIEW_REQUEST_RECIPIENT_HELP,
  GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL,
  GITHUB_REVIEW_REQUEST_RULES,
  GITHUB_ISSUE_EVENT_HELP,
  GITHUB_ISSUE_RULES,
  GITHUB_PULL_REQUEST_COMMENT_RULES,
  GITHUB_REVIEW_EVENT_LABEL,
  GITHUB_REVIEW_RULES,
  GITHUB_THREAD_REPLY_RULES,
  GITHUB_THREAD_RESOLUTION_RULES,
  GITHUB_WATCH_EVENT_LABEL,
  githubCommentAuthorsLabel,
  githubIssueEventLabel,
  githubIssueLocator,
  githubPullRequestCommentLocator,
  githubThreadReplyLocator,
  githubThreadResolutionLocator,
  githubWatchLocator,
  GMAIL_THREAD_RULES,
  WATCH_DELIVERY_LABEL,
  WATCH_FREQUENCY_LABEL,
  WATCH_STATE_LABEL,
  watchEditOf,
  watchSourceLabel,
} from "../../lib/watches.ts";
import { EmptyBox, ErrorNote, PaneLoading } from "../common/load.tsx";
import { PageHeader, type PageHeaderBack } from "../PageHeader.tsx";
import { openInApp } from "../schedules/scheduleLinks.ts";
import { useScheduleSessionTitles } from "../schedules/useScheduleSessionTitles.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Field, FieldGroup, FieldLabel } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "../ui/native-select.tsx";
import { Textarea } from "../ui/textarea.tsx";
import {
  useWatchControls,
  type WatchControlActions,
} from "./useWatchControls.ts";
import { useRemoveWatch } from "./WatchesPage.tsx";
import { useWatchEdit } from "./useWatchEdit.ts";
import { WatchMatchLinks, WatchStatus } from "./WatchStatus.tsx";

type DetailActions = WatchControlActions &
  Pick<AssistantActions, "loadWatchDetail" | "releaseWatchDetail">;

function NotFound({ onOpen }: { onOpen: (path: string) => void }) {
  return (
    <EmptyBox
      action={
        <Button
          size="sm"
          variant="outline"
          render={
            <a
              href={WATCHES_PATH}
              onClick={(event) => openInApp(event, WATCHES_PATH, onOpen)}
            />
          }
        >
          Back to Watches
        </Button>
      }
    >
      Watch not found
    </EmptyBox>
  );
}

/**
 * @component WatchDetailPage
 * @purpose One Watch (`/watches/:id`): status, session and Jira links, the
 *   editable name, prompt, run and expiry, the fixed source, and its bounded
 *   history (`docs/watches.md`).
 * @useWhen The Watches route with an id.
 * @intent The prompt, filters and history are a read held only while this
 *   page is open, re-read whenever the Watch's topic revision moves. An edit
 *   names the version it was made from, so the server refuses a stale one.
 */
export function WatchDetailPage({
  back,
  id,
  watch,
  revision,
  answered,
  listError,
  onRetry,
  detail,
  connected,
  mutations,
  actions,
  onOpen,
}: {
  back?: PageHeaderBack | undefined;
  id: string;
  watch: WatchSummary | undefined;
  /** The topic revision of this Watch; a change re-reads the detail. */
  revision: number | undefined;
  answered: boolean;
  listError: string | null;
  onRetry: () => void;
  detail: LoadState<WatchDetail | null> | undefined;
  connected: boolean;
  mutations: UIState["watchMutations"];
  actions: DetailActions;
  onOpen: (path: string) => void;
}) {
  const { loadWatchDetail, releaseWatchDetail } = actions;
  const exists = watch !== undefined;
  useEffect(() => {
    if (connected && exists) loadWatchDetail(id);
  }, [connected, exists, id, loadWatchDetail, revision]);
  useEffect(() => () => releaseWatchDetail(id), [id, releaseWatchDetail]);

  const loaded = detail ? dataOf(detail) : undefined;
  const editKey = `edit:${id}`;
  // The header shows the Watch's refusals while it exists; the form, its
  // save's while it is drawn.
  const homes = useMemo(
    () => (exists ? [id, ...(loaded ? [editKey] : [])] : []),
    [exists, id, loaded, editKey],
  );
  const controls = useWatchControls("detail", mutations, actions, homes);
  const remove = useRemoveWatch(controls.send);
  const [removing, setRemoving] = useState(false);
  const [reviewRequest, setReviewRequest] = useState<string>();
  const titleOf = useScheduleSessionTitles(watch ? [watch.sessionId] : []);
  const editMutation = mutations[editKey];
  const form = useWatchEdit(loaded, editMutation, {
    ended: watch ? watchEnded(watch) : false,
    owed: watch ? watchHasPendingMatch(watch) : false,
  });

  // A Watch this page removed goes back to the list.
  useEffect(() => {
    if (removing && answered && !exists) onOpen(WATCHES_PATH);
  }, [removing, answered, exists, onOpen]);

  const ids = useId();
  const listNote = listError ? (
    <ErrorNote message={listError} onRetry={onRetry} />
  ) : null;
  if (!watch) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <PageHeader back={back} icon={<Eye size={16} />} title="Watches" />
        <div className="flex flex-col gap-4 p-4">
          {listNote}
          {answered ? (
            <NotFound onOpen={onOpen} />
          ) : listError ? null : (
            <PaneLoading className="flex-none p-6" />
          )}
        </div>
      </div>
    );
  }

  const ended = watchEnded(watch);
  const owed = watchHasPendingMatch(watch);
  const busy = controls.busy(watch.id);
  const saving = controls.busy(editKey);
  const unconfirmed = form.unconfirmedRequestId !== undefined;
  const reviewing = unconfirmed && reviewRequest === form.unconfirmedRequestId;
  const saveError =
    !editMutation?.unconfirmed || unconfirmed
      ? controls.errorFor(editKey)
      : undefined;
  const readError = detail ? errorOf(detail) : undefined;
  const values = reviewing ? form.baseline?.values : form.values;
  const canReview =
    connected &&
    detail?.status === "ready" &&
    loaded?.version === form.baseline?.version;
  const canSave = !unconfirmed && Object.keys(form.sendable).length > 0;
  const heldBack = Object.keys(form.heldBack).length > 0;
  const session = sessionPath(watch.sessionId);
  const title = titleOf(watch.sessionId);
  const source = loaded?.source;
  const locator = watch.source;
  const slack = locator.kind === "slackThreadReply";
  const github = locator.kind === "githubPullRequestState";
  const ci = locator.kind === "githubCi";
  const reviews = locator.kind === "githubPullRequestReview";
  const thread = locator.kind === "githubReviewThreadReply";
  const resolution = locator.kind === "githubReviewThreadResolved";
  const comments = locator.kind === "githubPullRequestComment";
  const issue = locator.kind === "githubIssueState";
  const issueComments = locator.kind === "githubIssueComment";
  const requests = locator.kind === "githubReviewRequest";
  const run = locator.kind === "githubActionsRun";
  const workflow = locator.kind === "githubActionsWorkflow";
  const gmail = locator.kind === "gmailThreadReply";
  // Only a saved repository and file a create could have written link.
  const workflowReadable =
    locator.kind === "githubActionsWorkflow" &&
    !!githubWatchRepo(locator.repo) &&
    isGithubActionsWorkflowFile(locator.workflowFile);
  // A review request Watch names a repository, not one page to link; its
  // matches link each pull request.
  const sourceHref =
    locator.kind === "githubReviewRequest" ||
    locator.kind === "gmailThreadReply"
      ? undefined
      : locator.kind === "githubIssueState" ||
          locator.kind === "githubIssueComment"
        ? githubIssueLocator(locator) &&
          githubIssueHref(locator.repo, locator.number)
        : locator.kind === "githubPullRequestComment"
          ? githubPullRequestCommentLocator(locator) &&
            githubPullRequestHref(locator.repo, locator.number)
          : locator.kind === "githubReviewThreadResolved"
            ? githubThreadResolutionLocator(locator) &&
              githubReviewCommentHref(
                locator.repo,
                locator.number,
                locator.rootCommentId,
              )
            : locator.kind === "githubReviewThreadReply"
              ? githubReviewCommentHref(
                  locator.repo,
                  locator.number,
                  locator.rootCommentId,
                )
              : locator.kind === "githubCi"
                ? locator.sha !== undefined
                  ? githubCommitHref(locator.repo, locator.sha)
                  : githubPullRequestHref(locator.repo, locator.number)
                : locator.kind === "githubPullRequestState" ||
                    locator.kind === "githubPullRequestReview"
                  ? githubPullRequestHref(locator.repo, locator.number)
                  : locator.kind === "slackThreadReply"
                    ? slackThreadHref(locator.channelId, locator.threadTs)
                    : locator.kind === "githubActionsRun"
                      ? githubActionsRunHref(locator.repo, locator.runId)
                      : locator.kind === "githubActionsWorkflow"
                        ? workflowReadable
                          ? githubActionsWorkflowHref(
                              locator.repo,
                              locator.workflowFile,
                            )
                          : undefined
                        : jiraIssueHref(locator.site, locator.issueKey);
  const sourceTitle =
    locator.kind === "gmailThreadReply"
      ? isGmailThreadId(locator.threadId)
        ? locator.threadId
        : "Unreadable saved thread"
      : locator.kind === "githubReviewRequest"
        ? locator.repo || "Unreadable saved repository"
        : locator.kind === "githubIssueState" ||
            locator.kind === "githubIssueComment"
          ? (githubIssueLocator(locator) ?? "Unreadable saved locator")
          : locator.kind === "githubPullRequestComment"
            ? (githubPullRequestCommentLocator(locator) ??
              "Unreadable saved locator")
            : locator.kind === "githubReviewThreadResolved"
              ? (githubThreadResolutionLocator(locator) ??
                "Unreadable saved locator")
              : locator.kind === "githubReviewThreadReply"
                ? (githubThreadReplyLocator(locator) ??
                  "Unreadable saved locator")
                : locator.kind === "githubCi"
                  ? locator.sha !== undefined
                    ? `${locator.repo}@${locator.sha}`
                    : `${locator.repo}#${locator.number}`
                  : locator.kind === "githubPullRequestState" ||
                      locator.kind === "githubPullRequestReview"
                    ? githubWatchLocator(locator)
                    : locator.kind === "slackThreadReply"
                      ? `${locator.channelId} / ${locator.threadTs}`
                      : locator.kind === "githubActionsRun"
                        ? githubActionsRunLocator(locator)
                          ? `${locator.repo} run ${locator.runId}`
                          : "Unreadable saved locator"
                        : locator.kind === "githubActionsWorkflow"
                          ? workflowReadable
                            ? `${locator.workflowFile} in ${locator.repo}`
                            : "Unreadable saved locator"
                          : locator.issueKey;
  // A comment Watch's filter and username come from its loaded detail only,
  // never from the summary.
  const actor =
    source?.kind === "gmailThreadReply"
      ? (source.senderEmail ?? "Any sender")
      : source?.kind === "githubReviewRequest"
        ? (GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL[source.recipient] ?? "…")
        : source?.kind === "githubIssueState"
          ? (githubIssueEventLabel(source.event) ?? "…")
          : source?.kind === "githubPullRequestComment" ||
              source?.kind === "githubIssueComment"
            ? githubCommentAuthorsLabel(source)
            : source?.kind === "githubReviewThreadResolved"
              ? "Resolved, by anyone"
              : source?.kind === "githubReviewThreadReply"
                ? "Direct replies by other accounts"
                : source?.kind === "githubCi"
                  ? (GITHUB_CI_EVENT_LABEL[source.event] ?? "…")
                  : source?.kind === "githubPullRequestState"
                    ? (GITHUB_WATCH_EVENT_LABEL[source.event] ?? "…")
                    : source?.kind === "githubPullRequestReview"
                      ? (GITHUB_REVIEW_EVENT_LABEL[source.event] ?? "…")
                      : source?.kind === "slackThreadReply"
                        ? (source.actorUserId ??
                          "Anyone except the connected Slack account")
                        : source?.kind === "githubActionsRun"
                          ? "Finished, whatever the conclusion"
                          : source?.kind === "githubActionsWorkflow"
                            ? (githubActionsWorkflowEventLabel(source.event) ??
                              "…")
                            : source
                              ? (source.authorAccountId ??
                                "Anyone except the connected Jira account")
                              : "…";
  const starts =
    source?.kind === "gmailThreadReply"
      ? "With messages first seen after it was created"
      : source?.kind === "githubReviewRequest"
        ? "Including requests already pending when the Watch was created"
        : source?.kind === "githubIssueState"
          ? source.start.kind === "includeCurrent"
            ? "Including an issue already closed when the Watch was created"
            : "With changes after it was created"
          : source?.kind === "githubPullRequestComment" ||
              source?.kind === "githubIssueComment"
            ? "With comments first seen after it was created"
            : source?.kind === "githubReviewThreadResolved"
              ? "With a resolution first seen after it was created"
              : source?.kind === "githubReviewThreadReply"
                ? "With replies first seen after it was created"
                : source?.kind === "githubCi"
                  ? source.start.kind === "includeCurrent"
                    ? "Including the outcome when the Watch was created"
                    : "With outcomes after it was created"
                  : source?.kind === "githubPullRequestState"
                    ? source.start.kind === "includeCurrent"
                      ? "Including its state when the Watch was created"
                      : "With changes after it was created"
                    : source?.kind === "githubPullRequestReview"
                      ? "With reviews first seen after it was created"
                      : source?.kind === "slackThreadReply"
                        ? source.start.kind === "afterRoot"
                          ? "After the thread root, including existing replies"
                          : "With replies after it was created"
                        : source?.kind === "githubActionsRun"
                          ? "Including a run already finished when the Watch was created"
                          : source?.kind === "githubActionsWorkflow"
                            ? "With runs finished after it was created"
                            : source
                              ? source.start.kind === "afterComment"
                                ? `After comment #${source.start.commentId}`
                                : "With comments after it was created"
                              : "…";
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || saving || form.version === undefined) return;
    const fields = form.sendable;
    const requestId = controls.send({
      kind: "update",
      id: watch.id,
      version: form.version,
      edit: watchEditOf(fields),
    });
    if (requestId) form.sent(requestId, fields);
  };
  const reload = () => {
    form.discard();
    loadWatchDetail(watch.id);
  };
  const review = () => {
    setReviewRequest(form.unconfirmedRequestId);
    loadWatchDetail(watch.id);
  };
  const section = "flex flex-col gap-2";
  const heading = "text-sm font-medium";
  const fieldsLocked = ended || !connected || reviewing;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        back={back}
        icon={<Eye size={16} />}
        title={watch.name}
        subtitle={`${watchSourceLabel(locator)} · ${WATCH_FREQUENCY_LABEL[watch.frequency]}`}
        actions={
          <div className="flex items-center gap-2">
            <Badge variant="secondary">{WATCH_STATE_LABEL[watch.state]}</Badge>
            {ended ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={!connected || busy}
                busy={busy}
                onClick={() =>
                  controls.send({
                    kind: "setPaused",
                    id: watch.id,
                    paused: watch.state !== "paused",
                  })
                }
              >
                {watch.state === "paused" ? <Play /> : <Pause />}
                {watch.state === "paused" ? "Resume" : "Pause"}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!connected || busy}
              onClick={() =>
                void remove(watch).then((sent) => {
                  if (sent) setRemoving(true);
                })
              }
            >
              <Trash2 />
              Remove
            </Button>
          </div>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          {listNote}
          {controls.errorFor(watch.id) ? (
            <ErrorNote message={controls.errorFor(watch.id)!} />
          ) : null}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div className="flex min-w-0 flex-col">
              <dt className="text-xs text-muted-foreground">Session</dt>
              <dd className="truncate">
                <a
                  href={session}
                  onClick={(event) => openInApp(event, session, onOpen)}
                  className="hover:underline"
                >
                  {title?.existence === "missing"
                    ? "Deleted session"
                    : (title?.title ?? "Open session")}
                </a>
              </dd>
            </div>
            <div className="flex min-w-0 flex-col">
              <dt className="text-xs text-muted-foreground">Status</dt>
              <dd>
                <WatchStatus watch={watch} />
              </dd>
            </div>
          </dl>

          <form
            className={section}
            onSubmit={submit}
            aria-labelledby={`${ids}-edit`}
          >
            <h2 id={`${ids}-edit`} className={heading}>
              Settings
            </h2>
            {readError ? (
              <ErrorNote
                message={readError}
                onRetry={
                  connected ? () => loadWatchDetail(watch.id) : undefined
                }
              />
            ) : null}
            {!values ? (
              readError ? null : (
                <PaneLoading className="flex-none p-4" />
              )
            ) : (
              <FieldGroup className="gap-3">
                {ended ? (
                  <p className="text-sm text-muted-foreground">
                    This Watch has ended. Add a new Watch from its session to
                    watch again.
                  </p>
                ) : owed ? (
                  <p className="text-sm text-muted-foreground">
                    A match is waiting to prompt the session with the saved
                    prompt and run setting shown here. You can change them once
                    it&apos;s delivered.
                    {heldBack
                      ? " Your unsaved change to them is kept until then."
                      : ""}
                  </p>
                ) : null}
                {reviewing ? (
                  <p className="text-sm text-muted-foreground">
                    These are the saved settings. Choose Keep draft to use this
                    version as the starting point for your draft without saving
                    it.
                  </p>
                ) : null}
                {form.changedElsewhere ? (
                  <p className="text-sm text-muted-foreground">
                    This Watch was changed elsewhere since you started editing.
                    Discard your changes to see its current settings.
                  </p>
                ) : null}
                <Field>
                  <FieldLabel htmlFor={`${ids}-name`}>Name</FieldLabel>
                  <Input
                    id={`${ids}-name`}
                    value={values.name}
                    maxLength={120}
                    required
                    disabled={fieldsLocked}
                    onChange={(event) =>
                      form.setField("name", event.target.value)
                    }
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${ids}-prompt`}>
                    Prompt for the session
                  </FieldLabel>
                  <Textarea
                    id={`${ids}-prompt`}
                    rows={5}
                    value={values.prompt}
                    maxLength={8000}
                    required
                    disabled={fieldsLocked || owed}
                    onChange={(event) =>
                      form.setField("prompt", event.target.value)
                    }
                  />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${ids}-frequency`}>Run</FieldLabel>
                    <NativeSelect
                      id={`${ids}-frequency`}
                      value={values.frequency}
                      disabled={fieldsLocked || owed}
                      onChange={(event) =>
                        form.setField(
                          "frequency",
                          event.target.value === "continuous"
                            ? "continuous"
                            : "once",
                        )
                      }
                    >
                      <NativeSelectOption value="once">
                        {WATCH_FREQUENCY_LABEL.once}
                      </NativeSelectOption>
                      {run ? null : (
                        <NativeSelectOption value="continuous">
                          {WATCH_FREQUENCY_LABEL.continuous}
                        </NativeSelectOption>
                      )}
                    </NativeSelect>
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${ids}-expiry`}>
                      Expiry (optional)
                    </FieldLabel>
                    <Input
                      id={`${ids}-expiry`}
                      type="datetime-local"
                      value={values.expiry}
                      disabled={fieldsLocked}
                      onChange={(event) =>
                        form.setField("expiry", event.target.value)
                      }
                    />
                  </Field>
                </div>
                {saveError ? (
                  <ErrorNote
                    message={saveError}
                    {...(unconfirmed
                      ? !reviewing && connected && !ended
                        ? {
                            onRetry: review,
                            retryLabel: "Review saved settings",
                          }
                        : {}
                      : form.dirty
                        ? { onRetry: reload, retryLabel: "Discard and reload" }
                        : {})}
                  />
                ) : null}
                {ended ? null : (
                  <div className="flex flex-wrap gap-2">
                    {reviewing ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          disabled={!canReview}
                          onClick={form.keepDraft}
                        >
                          Keep draft
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setReviewRequest(undefined)}
                        >
                          Back to draft
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="submit"
                        size="sm"
                        disabled={!connected || !canSave}
                        busy={saving}
                      >
                        Save changes
                      </Button>
                    )}
                    {form.dirty || unconfirmed ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={saving}
                        onClick={reload}
                      >
                        Discard
                      </Button>
                    ) : null}
                  </div>
                )}
              </FieldGroup>
            )}
          </form>

          <section className={section} aria-labelledby={`${ids}-source`}>
            <h2 id={`${ids}-source`} className={heading}>
              Source
            </h2>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
              <div className="flex min-w-0 flex-col">
                <dt className="text-xs text-muted-foreground">
                  {gmail
                    ? "Gmail thread"
                    : requests
                      ? "Repository"
                      : thread || resolution
                        ? "Original comment"
                        : ci
                          ? locator.sha !== undefined
                            ? "Commit"
                            : "Pull request head (followed)"
                          : issue || issueComments
                            ? "Issue"
                            : github || reviews || comments
                              ? "Pull request"
                              : slack
                                ? "Slack thread"
                                : run
                                  ? "Actions run"
                                  : workflow
                                    ? "Workflow"
                                    : "Jira issue"}
                </dt>
                <dd className={ci ? "break-all font-mono" : "break-words"}>
                  {sourceHref ? (
                    <a
                      className="text-primary underline"
                      href={sourceHref}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {sourceTitle}
                    </a>
                  ) : (
                    sourceTitle
                  )}
                </dd>
              </div>
              <div className="flex min-w-0 flex-col">
                <dt className="text-xs text-muted-foreground">
                  {gmail
                    ? "Sender"
                    : requests
                      ? "Requested from"
                      : thread
                        ? "Replies"
                        : comments || issueComments
                          ? "Comment authors"
                          : resolution || issue
                            ? "Event"
                            : ci
                              ? "Outcome"
                              : github || reviews
                                ? "Event"
                                : slack
                                  ? "Slack user"
                                  : run
                                    ? "Outcome"
                                    : workflow
                                      ? "Prompt on"
                                      : "Author"}
                </dt>
                <dd className="break-all">{actor}</dd>
              </div>
              <div className="flex min-w-0 flex-col">
                <dt className="text-xs text-muted-foreground">Starts</dt>
                <dd>{starts}</dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">
              {gmail
                ? "The thread, sender filter and starting point"
                : requests
                  ? "The repository, recipient and starting point"
                  : issue
                    ? "The issue, event and starting point"
                    : comments
                      ? "The pull request, comment authors and starting point"
                      : issueComments
                        ? "The issue, comment authors and starting point"
                        : thread || resolution
                          ? "The discussion and starting point"
                          : ci
                            ? "The target, outcome and starting point"
                            : github || reviews
                              ? "The pull request, event and starting point"
                              : slack
                                ? "The thread, user filter and starting point"
                                : run
                                  ? "The run and starting point"
                                  : workflow
                                    ? "The repository, workflow file and which runs count"
                                    : "The issue, author and starting point"}{" "}
              can&apos;t be changed. To watch something else, add a new Watch
              from the session.
            </p>
            {github ? (
              <p className="text-xs text-muted-foreground">
                GitHub is checked about every five minutes.{" "}
                {source?.kind === "githubPullRequestState" &&
                source.event === "headChanged"
                  ? "A match is a check seeing another head commit than the check before it: several pushes between checks count once, a push undone between checks or while paused isn’t seen, and who pushed isn’t known. A merge or close ends the Watch."
                  : source?.kind === "githubPullRequestState" &&
                      source.event === "conflict"
                    ? "A conflict counts once two checks in a row see it on the same head and base branch, so it arrives about five to ten minutes late, and one that clears in between doesn’t count. A conflict already showing must clear before a new one can match. A merge or close ends the Watch."
                    : "A reopen counts only after a check saw the pull request closed, and a change undone between checks, or while paused, isn’t seen. A merge ends the Watch."}
              </p>
            ) : reviews ? (
              <p className="text-xs text-muted-foreground">
                {GITHUB_REVIEW_RULES}
              </p>
            ) : thread ? (
              <p className="text-xs text-muted-foreground">
                {GITHUB_THREAD_REPLY_RULES}
              </p>
            ) : resolution ? (
              <p className="text-xs text-muted-foreground">
                {GITHUB_THREAD_RESOLUTION_RULES}
              </p>
            ) : issue ? (
              <p className="text-xs text-muted-foreground">
                {source?.kind === "githubIssueState" &&
                GITHUB_ISSUE_EVENT_HELP[source.event]
                  ? `${GITHUB_ISSUE_EVENT_HELP[source.event]} `
                  : ""}
                {GITHUB_ISSUE_RULES}
              </p>
            ) : requests ? (
              <p className="text-xs text-muted-foreground">
                {source?.kind === "githubReviewRequest" &&
                GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[source.recipient]
                  ? `${GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[source.recipient]} `
                  : ""}
                {GITHUB_REVIEW_REQUEST_RULES}
              </p>
            ) : issueComments ? (
              <p className="text-xs text-muted-foreground">
                {source?.kind === "githubIssueComment" &&
                GITHUB_COMMENT_AUTHORS_HELP[source.authors]
                  ? `${GITHUB_COMMENT_AUTHORS_HELP[source.authors]} `
                  : ""}
                {GITHUB_ISSUE_COMMENT_RULES}
              </p>
            ) : comments ? (
              <p className="text-xs text-muted-foreground">
                {source?.kind === "githubPullRequestComment" &&
                GITHUB_COMMENT_AUTHORS_HELP[source.authors]
                  ? `${GITHUB_COMMENT_AUTHORS_HELP[source.authors]} `
                  : ""}
                {GITHUB_PULL_REQUEST_COMMENT_RULES}
              </p>
            ) : run ? (
              <p className="text-xs text-muted-foreground">
                {GITHUB_ACTIONS_RUN_RULES}
              </p>
            ) : workflow ? (
              <p className="text-xs text-muted-foreground">
                {source?.kind === "githubActionsWorkflow" &&
                githubActionsWorkflowEventLabel(source.event)
                  ? `${GITHUB_ACTIONS_WORKFLOW_EVENT_HELP[source.event]} `
                  : ""}
                {GITHUB_ACTIONS_WORKFLOW_RULES}
              </p>
            ) : gmail ? (
              <p className="text-xs text-muted-foreground">
                {GMAIL_THREAD_RULES}
              </p>
            ) : ci ? (
              <p className="text-xs text-muted-foreground">
                GitHub is checked about every five minutes. A check reads the
                latest check runs and statuses on the commit, so an outcome that
                comes and goes between checks, or while paused, isn&apos;t seen.{" "}
                {locator.sha !== undefined
                  ? "The commit never changes, whatever is pushed later."
                  : "Each check reads the pull request’s current head, and a merge or close ends the Watch."}
              </p>
            ) : null}
          </section>

          <section className={section} aria-labelledby={`${ids}-history`}>
            <h2 id={`${ids}-history`} className={heading}>
              History
            </h2>
            {!loaded ? (
              detail && isPending(detail) ? (
                <PaneLoading className="flex-none p-4" />
              ) : null
            ) : loaded.history.length === 0 ? (
              <EmptyBox variant="inline">No matches yet.</EmptyBox>
            ) : (
              <ol className="flex flex-col divide-y divide-border text-sm">
                {loaded.history.map((entry) => (
                  <li key={entry.id} className="flex flex-col gap-0.5 py-2">
                    <div className="flex flex-wrap gap-x-2">
                      <span className="tabular-nums">
                        {formatWatchTime(entry.matchedAtMs)}
                      </span>
                      <span className="text-muted-foreground">
                        {entry.count} {entry.count === 1 ? "match" : "matches"}
                      </span>
                      <WatchMatchLinks refs={entry} allPulls />
                    </div>
                    {entry.delivery ? (
                      <p className="text-xs text-muted-foreground">
                        {WATCH_DELIVERY_LABEL[entry.delivery.state]} ·{" "}
                        {formatWatchTime(entry.delivery.atMs)}
                        {entry.delivery.detail
                          ? ` · ${entry.delivery.detail}`
                          : ""}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
            <p className="text-xs text-muted-foreground">
              The newest 20 matches are kept.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
