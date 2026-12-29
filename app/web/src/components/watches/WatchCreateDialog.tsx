import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import {
  GITHUB_COMMENT_AUTHORS,
  GITHUB_ISSUE_WATCH_EVENTS,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
  GITHUB_ACTIONS_WORKFLOW_EVENTS,
  GITHUB_REVIEW_WATCH_EVENTS,
  GITHUB_WATCH_EVENTS,
  githubIssueWatchStartAllowed,
  githubWatchStartAllowed,
  type WatchCommand,
} from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import {
  GITHUB_CI_EVENT_LABEL,
  GITHUB_COMMENT_AUTHORS_HELP,
  GITHUB_COMMENT_AUTHORS_LABEL,
  GITHUB_ISSUE_COMMENT_RULES,
  GITHUB_ISSUE_EVENT_HELP,
  GITHUB_ISSUE_EVENT_LABEL,
  GITHUB_ISSUE_RULES,
  GITHUB_PULL_REQUEST_COMMENT_RULES,
  GITHUB_REVIEW_EVENT_HELP,
  GITHUB_REVIEW_EVENT_LABEL,
  GITHUB_REVIEW_REQUEST_RECIPIENT_HELP,
  GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL,
  GITHUB_REVIEW_REQUEST_RULES,
  GITHUB_ACTIONS_RUN_RULES,
  GITHUB_ACTIONS_WORKFLOW_EVENT_HELP,
  GITHUB_ACTIONS_WORKFLOW_EVENT_LABEL,
  GITHUB_ACTIONS_WORKFLOW_RULES,
  GITHUB_REVIEW_RULES,
  GITHUB_WATCH_EVENT_LABEL,
  githubCiWatchFields,
  githubIssueCommentWatchFields,
  githubIssueWatchFields,
  githubPullRequestCommentWatchFields,
  githubReviewRequestWatchFields,
  githubActionsRunWatchFields,
  githubActionsWorkflowWatchFields,
  githubReviewWatchFields,
  GITHUB_THREAD_REPLY_RULES,
  GITHUB_THREAD_RESOLUTION_RULES,
  githubThreadReplyWatchFields,
  githubThreadResolutionWatchFields,
  githubWatchFields,
  GMAIL_THREAD_RULES,
  gmailThreadWatchFields,
  localDateTimeValue,
  MERGED_BUILD_EXPIRY_MS,
  slackWatchFields,
  WATCH_FREQUENCY_LABEL,
  watchAuthorFields,
  type GithubCiWatchDraft,
  type GithubIssueCommentWatchDraft,
  type GithubIssueWatchDraft,
  type GithubPullRequestCommentWatchDraft,
  type GithubReviewRequestWatchDraft,
  type GithubActionsRunWatchDraft,
  type GithubActionsWorkflowWatchDraft,
  type GithubReviewWatchDraft,
  type GithubThreadReplyWatchDraft,
  type GithubThreadResolutionWatchDraft,
  type GithubWatchDraft,
  type GmailThreadWatchDraft,
  type SlackWatchDraft,
  type WatchAuthorChoice,
  type WatchMergedBuildSeed,
  type WatchReplySeed,
  type WatchShortcutSeed,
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

type SourceKind =
  | "jira"
  | "slack"
  | "github"
  | "ci"
  | "review"
  | "thread"
  | "resolution"
  | "comments"
  | "issue"
  | "issueComments"
  | "requests"
  | "run"
  | "workflow"
  | "gmail";
type SlackField = "channel" | "thread" | "actor";
type GithubField = "repo" | "number" | "start";
type CiField = "repo" | "number" | "sha";
type ReviewField = "repo" | "number";
type CommentField = "repo" | "number" | "authors" | "authorLogin";
type IssueField = "repo" | "number" | "start";
type RequestField = "repo" | "recipient";
type RunField = "url" | "repo" | "runId";
type WorkflowField = "repo" | "workflowFile" | "event";
type GmailField = "threadId" | "senderEmail";

/** Why pasted or dropped text was kept out of a Gmail field, and what to do. */
const GMAIL_TEXT_REFUSED: Record<GmailField, string> = {
  threadId:
    "That text has a line break or another control character, so it wasn't added. Type or paste the thread ID on one line.",
  senderEmail:
    "That text has a line break or another control character, so it wasn't added. Type or paste one address on one line, or press Backspace in the empty field to watch every sender.",
};

/**
 * Each source's own uncontrolled text fields, saved while another source is
 * shown. The CI, review and review discussion forms' fields are controlled
 * state, kept the same way.
 */
const SOURCE_FIELDS = {
  jira: ["issue", "anchor"],
  slack: ["channel", "thread", "actor"],
  github: ["repo", "number"],
  ci: [],
  review: [],
  thread: [],
  resolution: [],
  comments: [],
  issue: [],
  issueComments: [],
  requests: [],
  run: [],
  workflow: [],
  gmail: [],
} as const;

const CI_EVENTS = ["failed", "completed", "succeeded"] as const;

const CI_EVENT_HELP: Record<GithubCiWatchDraft["event"], string> = {
  failed:
    "Prompts when a check has failed, even while others are still running.",
  completed: "Prompts when every check has finished, passed or failed.",
  succeeded: "Prompts when every check has finished and none failed.",
};

const CI_TARGET_HELP: Record<GithubCiWatchDraft["target"], string> = {
  pullRequest:
    "Follows the pull request’s latest commit, including later pushes. The pull request must be open; a merge or close ends the Watch.",
  commit:
    "Stays on this one commit, whatever is pushed later. Use the full 40-character SHA.",
};

const CI_START_HELP: Record<GithubCiWatchDraft["start"], string> = {
  now: "Only an outcome a later check sees counts. GitHub is checked about every five minutes, so a short-lived outcome can be missed.",
  includeCurrent:
    "If the commit already shows this outcome, the Watch prompts the session right away.",
};

const GITHUB_START_HELP = {
  now: "Only a change after you start the Watch counts. GitHub is checked about every five minutes, so a change undone between checks isn't seen.",
  includeCurrent:
    "If the pull request is already in this state, the Watch prompts the session right away.",
} as const;

const GITHUB_EVENT_HELP: Record<GithubWatchDraft["event"], string> = {
  merged: "A merge ends the Watch, whichever event it waits for.",
  closed: "A merge ends the Watch, whichever event it waits for.",
  reopened: "Counts only after a check has seen the pull request closed.",
  headChanged:
    "Prompts when a check sees a different head commit than the check before, after a push or force-push. Several pushes between checks count once, and who pushed isn't known. The pull request must be open; a merge or close ends the Watch.",
  conflict:
    "Prompts when two checks in a row see a merge conflict on the same head and base branch, so expect it about five to ten minutes late. A conflict already showing must clear first. The pull request must be open; a merge or close ends the Watch.",
};

const GITHUB_ISSUE_START_HELP: Record<GithubIssueWatchDraft["start"], string> =
  {
    now: "Only a change a check sees after you start the Watch counts.",
    includeCurrent:
      "If the issue is already closed, the Watch prompts the session right away, once.",
  };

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
  const [ci, setCi] = useState<GithubCiWatchDraft>({
    repo: "",
    target: "pullRequest",
    number: "",
    sha: "",
    event: "failed",
    start: "now",
  });
  const [ciError, setCiError] = useState<{ field: CiField; error: string }>();
  const [review, setReview] = useState<GithubReviewWatchDraft>({
    repo: "",
    number: "",
    event: "submitted",
  });
  const [reviewError, setReviewError] = useState<{
    field: ReviewField;
    error: string;
  }>();
  const [thread, setThread] = useState<GithubThreadReplyWatchDraft>({
    link: "",
  });
  const [threadError, setThreadError] = useState<string>();
  const [resolution, setResolution] =
    useState<GithubThreadResolutionWatchDraft>({ link: "" });
  const [resolutionError, setResolutionError] = useState<string>();
  // No author filter is assumed: the user picks one of the three.
  const [comments, setComments] = useState<GithubPullRequestCommentWatchDraft>({
    repo: "",
    number: "",
    authors: "",
    authorLogin: "",
  });
  const [commentsError, setCommentsError] = useState<{
    field: CommentField;
    error: string;
  }>();
  const [issue, setIssue] = useState<GithubIssueWatchDraft>({
    repo: "",
    number: "",
    event: "closed",
    start: "now",
  });
  const [issueError, setIssueError] = useState<{
    field: IssueField;
    error: string;
  }>();
  // No author filter is assumed here either.
  const [issueComments, setIssueComments] =
    useState<GithubIssueCommentWatchDraft>({
      repo: "",
      number: "",
      authors: "",
      authorLogin: "",
    });
  const [issueCommentsError, setIssueCommentsError] = useState<{
    field: CommentField;
    error: string;
  }>();
  const editIssueComments = (change: Partial<GithubIssueCommentWatchDraft>) => {
    setIssueComments((draft) => ({ ...draft, ...change }));
    setIssueCommentsError(undefined);
  };
  // Requests for you by default: team reads can fail where yours can't.
  const [requests, setRequests] = useState<GithubReviewRequestWatchDraft>({
    repo: "",
    recipient: "me",
  });
  const [requestsError, setRequestsError] = useState<{
    field: RequestField;
    error: string;
  }>();
  const editRequests = (change: Partial<GithubReviewRequestWatchDraft>) => {
    setRequests((draft) => ({ ...draft, ...change }));
    setRequestsError(undefined);
  };
  // The run's link by default: the page GitHub shows is what users have.
  const [run, setRun] = useState<GithubActionsRunWatchDraft>({
    mode: "url",
    url: "",
    repo: "",
    runId: "",
  });
  const [runError, setRunError] = useState<{
    field: RunField;
    error: string;
  }>();
  const editRun = (change: Partial<GithubActionsRunWatchDraft>) => {
    setRun((draft) => ({ ...draft, ...change }));
    setRunError(undefined);
  };
  // Failures by default: the usual reason to watch a workflow.
  const [workflow, setWorkflow] = useState<GithubActionsWorkflowWatchDraft>({
    repo: "",
    workflowFile: "",
    event: "failures",
  });
  const [workflowError, setWorkflowError] = useState<{
    field: WorkflowField;
    error: string;
  }>();
  const editWorkflow = (change: Partial<GithubActionsWorkflowWatchDraft>) => {
    setWorkflow((draft) => ({ ...draft, ...change }));
    setWorkflowError(undefined);
  };
  // Controlled like the workflow form, so a switch away keeps the draft.
  const [gmail, setGmail] = useState<GmailThreadWatchDraft>({
    threadId: "",
    senderEmail: "",
  });
  const [gmailError, setGmailError] = useState<{
    field: GmailField;
    error: string;
  }>();
  // Fields whose last paste or drop was kept out. Each blocks Add until that
  // field is edited, a switch of source included, so the Watch sent is never
  // one the user believes has the refused text in it.
  const [gmailRefused, setGmailRefused] = useState<
    Partial<Record<GmailField, true>>
  >({});
  const settleGmail = (field: GmailField) => {
    setGmailRefused((refused) => ({ ...refused, [field]: undefined }));
    setGmailError((error) => (error?.field === field ? undefined : error));
  };
  /**
   * The browser drops line breaks from text put into a one-line field before
   * the page can see them in its value: a paste can empty the sender, and the
   * filter with it. So the raw text is read first, and text with a control
   * character stays out whole. `input` fires for the same value again, which
   * React's `onChange` doesn't, and settles the refusal; Backspace or Delete
   * in an empty field changes nothing, so it is heard as the choice to leave
   * it empty.
   */
  const gmailInput = (field: GmailField) => {
    const receive = (event: SyntheticEvent, data: DataTransfer | null) => {
      if (!/\p{Cc}/u.test(data?.getData("text") ?? "")) return;
      event.preventDefault();
      settleGmail(field);
      setGmailRefused((refused) => ({ ...refused, [field]: true }));
    };
    return {
      value: gmail[field],
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const { value } = event.target;
        setGmail((draft) => ({ ...draft, [field]: value }));
      },
      onInput: () => settleGmail(field),
      onPaste: (event: ClipboardEvent<HTMLInputElement>) =>
        receive(event, event.clipboardData),
      onDrop: (event: DragEvent<HTMLInputElement>) =>
        receive(event, event.dataTransfer),
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        if (
          (event.key === "Backspace" || event.key === "Delete") &&
          event.currentTarget.value === ""
        )
          settleGmail(field);
      },
    };
  };
  const editIssue = (change: Partial<GithubIssueWatchDraft>) => {
    setIssue((draft) => ({ ...draft, ...change }));
    setIssueError(undefined);
  };
  const editComments = (
    change: Partial<GithubPullRequestCommentWatchDraft>,
  ) => {
    setComments((draft) => ({ ...draft, ...change }));
    setCommentsError(undefined);
  };
  const editReview = (change: Partial<GithubReviewWatchDraft>) => {
    setReview((draft) => ({ ...draft, ...change }));
    setReviewError(undefined);
  };
  const editCi = (change: Partial<GithubCiWatchDraft>) => {
    setCi((draft) => ({ ...draft, ...change }));
    setCiError(undefined);
  };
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
    if (source === "issue") {
      const fieldsIssue = githubIssueWatchFields(issue);
      if ("error" in fieldsIssue) {
        setIssueError(fieldsIssue);
        return;
      }
      setIssueError(undefined);
      setSentFor("issue");
      onCreate({ ...settings, ...fieldsIssue });
      return;
    }
    if (source === "requests") {
      const fieldsRequests = githubReviewRequestWatchFields(requests);
      if ("error" in fieldsRequests) {
        setRequestsError(fieldsRequests);
        return;
      }
      setRequestsError(undefined);
      setSentFor("requests");
      onCreate({ ...settings, ...fieldsRequests });
      return;
    }
    if (source === "gmail") {
      if (gmailRefused.threadId || gmailRefused.senderEmail) return;
      const fieldsGmail = gmailThreadWatchFields(gmail);
      if ("error" in fieldsGmail) {
        setGmailError(fieldsGmail);
        return;
      }
      setGmailError(undefined);
      setSentFor("gmail");
      onCreate({ ...settings, ...fieldsGmail });
      return;
    }
    if (source === "workflow") {
      const fieldsWorkflow = githubActionsWorkflowWatchFields(workflow);
      if ("error" in fieldsWorkflow) {
        setWorkflowError(fieldsWorkflow);
        return;
      }
      setWorkflowError(undefined);
      setSentFor("workflow");
      onCreate({ ...settings, ...fieldsWorkflow });
      return;
    }
    if (source === "run") {
      const fieldsRun = githubActionsRunWatchFields(run);
      if ("error" in fieldsRun) {
        setRunError(fieldsRun);
        return;
      }
      setRunError(undefined);
      setSentFor("run");
      // Always Once, whatever the hidden Run field last held.
      onCreate({ ...settings, ...fieldsRun });
      return;
    }
    if (source === "issueComments") {
      const fieldsComments = githubIssueCommentWatchFields(issueComments);
      if ("error" in fieldsComments) {
        setIssueCommentsError(fieldsComments);
        return;
      }
      setIssueCommentsError(undefined);
      setSentFor("issueComments");
      onCreate({ ...settings, ...fieldsComments });
      return;
    }
    if (source === "comments") {
      const fieldsComments = githubPullRequestCommentWatchFields(comments);
      if ("error" in fieldsComments) {
        setCommentsError(fieldsComments);
        return;
      }
      setCommentsError(undefined);
      setSentFor("comments");
      onCreate({ ...settings, ...fieldsComments });
      return;
    }
    if (source === "resolution") {
      const fieldsResolution = githubThreadResolutionWatchFields(resolution);
      if ("error" in fieldsResolution) {
        setResolutionError(fieldsResolution.error);
        return;
      }
      setResolutionError(undefined);
      setSentFor("resolution");
      onCreate({ ...settings, ...fieldsResolution });
      return;
    }
    if (source === "thread") {
      const fieldsThread = githubThreadReplyWatchFields(thread);
      if ("error" in fieldsThread) {
        setThreadError(fieldsThread.error);
        return;
      }
      setThreadError(undefined);
      setSentFor("thread");
      onCreate({ ...settings, ...fieldsThread });
      return;
    }
    if (source === "review") {
      const fieldsReview = githubReviewWatchFields(review);
      if ("error" in fieldsReview) {
        setReviewError(fieldsReview);
        return;
      }
      setReviewError(undefined);
      setSentFor("review");
      onCreate({ ...settings, ...fieldsReview });
      return;
    }
    if (source === "ci") {
      const fieldsCi = githubCiWatchFields(ci);
      if ("error" in fieldsCi) {
        setCiError(fieldsCi);
        return;
      }
      setCiError(undefined);
      setSentFor("ci");
      onCreate({ ...settings, ...fieldsCi });
      return;
    }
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
  const ciInvalid = (name: CiField) =>
    ciError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": `${id}-ci-${name}-error`,
        }
      : {};
  const reviewInvalid = (name: ReviewField) =>
    reviewError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": `${id}-rv-${name}-error`,
        }
      : {};
  const reviewFieldError = (name: ReviewField) =>
    reviewError?.field === name ? (
      <FieldError id={`${id}-rv-${name}-error`}>{reviewError.error}</FieldError>
    ) : null;
  const commentsInvalid = (name: CommentField, help?: string) =>
    commentsError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-pc-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const commentsFieldError = (name: CommentField) =>
    commentsError?.field === name ? (
      <FieldError id={`${id}-pc-${name}-error`}>
        {commentsError.error}
      </FieldError>
    ) : null;
  const issueCommentsInvalid = (name: CommentField, help?: string) =>
    issueCommentsError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-ic-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const issueCommentsFieldError = (name: CommentField) =>
    issueCommentsError?.field === name ? (
      <FieldError id={`${id}-ic-${name}-error`}>
        {issueCommentsError.error}
      </FieldError>
    ) : null;
  const requestsInvalid = (name: RequestField, help?: string) =>
    requestsError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-rr-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const requestsFieldError = (name: RequestField) =>
    requestsError?.field === name ? (
      <FieldError id={`${id}-rr-${name}-error`}>
        {requestsError.error}
      </FieldError>
    ) : null;
  const runInvalid = (name: RunField, help?: string) =>
    runError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-run-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const runFieldError = (name: RunField) =>
    runError?.field === name ? (
      <FieldError id={`${id}-run-${name}-error`}>{runError.error}</FieldError>
    ) : null;
  const workflowInvalid = (name: WorkflowField, help?: string) =>
    workflowError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-wf-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const workflowFieldError = (name: WorkflowField) =>
    workflowError?.field === name ? (
      <FieldError id={`${id}-wf-${name}-error`}>
        {workflowError.error}
      </FieldError>
    ) : null;
  const gmailErrorOf = (name: GmailField) =>
    gmailRefused[name]
      ? GMAIL_TEXT_REFUSED[name]
      : gmailError?.field === name
        ? gmailError.error
        : undefined;
  const gmailInvalid = (name: GmailField, help?: string) =>
    gmailErrorOf(name)
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-gm-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const gmailFieldError = (name: GmailField) =>
    gmailErrorOf(name) ? (
      <FieldError id={`${id}-gm-${name}-error`}>
        {gmailErrorOf(name)}
      </FieldError>
    ) : null;
  const issueInvalid = (name: IssueField, help?: string) =>
    issueError?.field === name
      ? {
          "aria-invalid": true as const,
          "aria-describedby": [`${id}-is-${name}-error`, help]
            .filter(Boolean)
            .join(" "),
        }
      : help
        ? { "aria-describedby": help }
        : {};
  const issueFieldError = (name: IssueField) =>
    issueError?.field === name ? (
      <FieldError id={`${id}-is-${name}-error`}>{issueError.error}</FieldError>
    ) : null;
  const ciFieldError = (name: CiField) =>
    ciError?.field === name ? (
      <FieldError id={`${id}-ci-${name}-error`}>{ciError.error}</FieldError>
    ) : null;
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
                      next === "slack" ||
                        next === "github" ||
                        next === "ci" ||
                        next === "review" ||
                        next === "thread" ||
                        next === "resolution" ||
                        next === "comments" ||
                        next === "issue" ||
                        next === "issueComments" ||
                        next === "requests" ||
                        next === "run" ||
                        next === "workflow" ||
                        next === "gmail"
                        ? next
                        : "jira",
                    );
                    setAuthorError(undefined);
                    setSlackError(undefined);
                    setGithubError(undefined);
                    setCiError(undefined);
                    setReviewError(undefined);
                    setThreadError(undefined);
                    setResolutionError(undefined);
                    setCommentsError(undefined);
                    setIssueError(undefined);
                    setIssueCommentsError(undefined);
                    setRequestsError(undefined);
                    setRunError(undefined);
                    setWorkflowError(undefined);
                    setGmailError(undefined);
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
                  <NativeSelectOption value="ci">
                    GitHub CI outcome
                  </NativeSelectOption>
                  <NativeSelectOption value="review">
                    GitHub pull request reviews
                  </NativeSelectOption>
                  <NativeSelectOption value="thread">
                    GitHub review discussion replies
                  </NativeSelectOption>
                  <NativeSelectOption value="resolution">
                    GitHub review discussion resolution
                  </NativeSelectOption>
                  <NativeSelectOption value="comments">
                    GitHub pull request comments
                  </NativeSelectOption>
                  <NativeSelectOption value="issue">
                    GitHub issue closed or reopened
                  </NativeSelectOption>
                  <NativeSelectOption value="issueComments">
                    GitHub issue comments
                  </NativeSelectOption>
                  <NativeSelectOption value="requests">
                    GitHub review requests
                  </NativeSelectOption>
                  <NativeSelectOption value="run">
                    GitHub Actions run finished
                  </NativeSelectOption>
                  <NativeSelectOption value="workflow">
                    GitHub Actions workflow runs finished
                  </NativeSelectOption>
                  <NativeSelectOption value="gmail">
                    Gmail thread messages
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
            {source === "thread" ? (
              <Fragment key="thread">
                <Field>
                  <FieldLabel htmlFor={`${id}-th-link`}>
                    Original comment link
                  </FieldLabel>
                  <Input
                    id={`${id}-th-link`}
                    value={thread.link}
                    onChange={(event) => {
                      setThread({ link: event.target.value });
                      setThreadError(undefined);
                    }}
                    placeholder="https://github.com/octo-org/web/pull/7#discussion_r51"
                    required
                    maxLength={300}
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={
                      threadError
                        ? `${id}-th-link-help ${id}-th-link-error`
                        : `${id}-th-link-help`
                    }
                    {...(threadError ? { "aria-invalid": true as const } : {})}
                  />
                  <FieldDescription id={`${id}-th-link-help`}>
                    The link of the discussion’s first inline comment on an open
                    GitHub.com pull request, not a reply’s. Creating the Watch
                    checks that it is.
                  </FieldDescription>
                  {threadError ? (
                    <FieldError id={`${id}-th-link-error`}>
                      {threadError}
                    </FieldError>
                  ) : null}
                </Field>
                <p className="text-xs text-muted-foreground">
                  {GITHUB_THREAD_REPLY_RULES}
                </p>
              </Fragment>
            ) : source === "resolution" ? (
              <Fragment key="resolution">
                <Field>
                  <FieldLabel htmlFor={`${id}-rs-link`}>
                    Original comment link
                  </FieldLabel>
                  <Input
                    id={`${id}-rs-link`}
                    value={resolution.link}
                    onChange={(event) => {
                      setResolution({ link: event.target.value });
                      setResolutionError(undefined);
                    }}
                    placeholder="https://github.com/octo-org/web/pull/7#discussion_r51"
                    required
                    maxLength={300}
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={
                      resolutionError
                        ? `${id}-rs-link-help ${id}-rs-link-error`
                        : `${id}-rs-link-help`
                    }
                    {...(resolutionError
                      ? { "aria-invalid": true as const }
                      : {})}
                  />
                  <FieldDescription id={`${id}-rs-link-help`}>
                    The link of the discussion’s first inline comment on an open
                    GitHub.com pull request, not a reply’s. Creating the Watch
                    checks that it is and reads whether it is resolved now.
                  </FieldDescription>
                  {resolutionError ? (
                    <FieldError id={`${id}-rs-link-error`}>
                      {resolutionError}
                    </FieldError>
                  ) : null}
                </Field>
                <p className="text-xs text-muted-foreground">
                  {GITHUB_THREAD_RESOLUTION_RULES}
                </p>
              </Fragment>
            ) : source === "issue" ? (
              <Fragment key="issue">
                <Field>
                  <FieldLabel htmlFor={`${id}-is-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-is-repo`}
                    value={issue.repo}
                    onChange={(event) =>
                      editIssue({ repo: event.target.value })
                    }
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...issueInvalid("repo")}
                  />
                  <FieldDescription>
                    The issue’s repository on GitHub.com, as owner/repo.
                  </FieldDescription>
                  {issueFieldError("repo")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-is-number`}>
                    Issue number
                  </FieldLabel>
                  <Input
                    id={`${id}-is-number`}
                    value={issue.number}
                    onChange={(event) =>
                      editIssue({ number: event.target.value })
                    }
                    placeholder="42"
                    required
                    maxLength={10}
                    inputMode="numeric"
                    autoComplete="off"
                    {...issueInvalid("number")}
                  />
                  <FieldDescription>
                    An issue, not a pull request: creating the Watch checks that
                    it is.
                  </FieldDescription>
                  {issueFieldError("number")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-is-event`}>Event</FieldLabel>
                  <NativeSelect
                    id={`${id}-is-event`}
                    value={issue.event}
                    aria-describedby={`${id}-is-event-help`}
                    onChange={(event) => {
                      const next =
                        GITHUB_ISSUE_WATCH_EVENTS.find(
                          (value) => value === event.target.value,
                        ) ?? "closed";
                      // A start this event can't take never stays chosen.
                      editIssue(
                        githubIssueWatchStartAllowed(next, issue.start)
                          ? { event: next }
                          : { event: next, start: "now" },
                      );
                    }}
                  >
                    {GITHUB_ISSUE_WATCH_EVENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_ISSUE_EVENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-is-event-help`}>
                    {GITHUB_ISSUE_EVENT_HELP[issue.event]}
                  </FieldDescription>
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-is-start`}>Start</FieldLabel>
                  <NativeSelect
                    id={`${id}-is-start`}
                    value={issue.start}
                    onChange={(event) =>
                      editIssue({
                        start:
                          event.target.value === "includeCurrent"
                            ? "includeCurrent"
                            : "now",
                      })
                    }
                    {...issueInvalid("start", `${id}-is-start-help`)}
                  >
                    <NativeSelectOption value="now">
                      Changes from now
                    </NativeSelectOption>
                    {githubIssueWatchStartAllowed(
                      issue.event,
                      "includeCurrent",
                    ) ? (
                      <NativeSelectOption value="includeCurrent">
                        Include an issue already closed
                      </NativeSelectOption>
                    ) : null}
                  </NativeSelect>
                  <FieldDescription id={`${id}-is-start-help`}>
                    {GITHUB_ISSUE_START_HELP[issue.start]}
                  </FieldDescription>
                  {issueFieldError("start")}
                </Field>
                <p className="text-xs text-muted-foreground">
                  {GITHUB_ISSUE_RULES}
                </p>
              </Fragment>
            ) : source === "comments" ? (
              <Fragment key="comments">
                <Field>
                  <FieldLabel htmlFor={`${id}-pc-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-pc-repo`}
                    value={comments.repo}
                    onChange={(event) =>
                      editComments({ repo: event.target.value })
                    }
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...commentsInvalid("repo")}
                  />
                  <FieldDescription>
                    The pull request’s base repository on GitHub.com, as
                    owner/repo.
                  </FieldDescription>
                  {commentsFieldError("repo")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-pc-number`}>
                    Pull request number
                  </FieldLabel>
                  <Input
                    id={`${id}-pc-number`}
                    value={comments.number}
                    onChange={(event) =>
                      editComments({ number: event.target.value })
                    }
                    placeholder="42"
                    required
                    maxLength={10}
                    inputMode="numeric"
                    autoComplete="off"
                    {...commentsInvalid("number")}
                  />
                  <FieldDescription>
                    The pull request must be open.
                  </FieldDescription>
                  {commentsFieldError("number")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-pc-authors`}>
                    Whose comments count
                  </FieldLabel>
                  <NativeSelect
                    id={`${id}-pc-authors`}
                    value={comments.authors}
                    required
                    onChange={(event) =>
                      editComments({
                        authors:
                          GITHUB_COMMENT_AUTHORS.find(
                            (value) => value === event.target.value,
                          ) ?? "",
                      })
                    }
                    {...commentsInvalid("authors", `${id}-pc-authors-help`)}
                  >
                    <NativeSelectOption value="" disabled>
                      Choose…
                    </NativeSelectOption>
                    {GITHUB_COMMENT_AUTHORS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_COMMENT_AUTHORS_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-pc-authors-help`}>
                    {comments.authors
                      ? `${GITHUB_COMMENT_AUTHORS_HELP[comments.authors]} `
                      : "Everyone, bots, or one GitHub user. "}
                    {GITHUB_PULL_REQUEST_COMMENT_RULES}
                  </FieldDescription>
                  {commentsFieldError("authors")}
                </Field>
                {comments.authors === "user" ? (
                  <Field>
                    <FieldLabel htmlFor={`${id}-pc-login`}>
                      GitHub username
                    </FieldLabel>
                    <Input
                      id={`${id}-pc-login`}
                      value={comments.authorLogin}
                      onChange={(event) =>
                        editComments({ authorLogin: event.target.value })
                      }
                      placeholder="octocat"
                      required
                      maxLength={40}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      {...commentsInvalid("authorLogin")}
                    />
                    <FieldDescription>
                      Not your own account. Looked up once, when the Watch is
                      created.
                    </FieldDescription>
                    {commentsFieldError("authorLogin")}
                  </Field>
                ) : null}
              </Fragment>
            ) : source === "requests" ? (
              <Fragment key="requests">
                <Field>
                  <FieldLabel htmlFor={`${id}-rr-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-rr-repo`}
                    value={requests.repo}
                    onChange={(event) =>
                      editRequests({ repo: event.target.value })
                    }
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...requestsInvalid("repo")}
                  />
                  <FieldDescription>
                    One repository on GitHub.com, as owner/repo. Every open pull
                    request in it is checked, drafts included.
                  </FieldDescription>
                  {requestsFieldError("repo")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-rr-recipient`}>
                    Requested from
                  </FieldLabel>
                  <NativeSelect
                    id={`${id}-rr-recipient`}
                    value={requests.recipient}
                    required
                    onChange={(event) =>
                      editRequests({
                        recipient:
                          GITHUB_REVIEW_REQUEST_RECIPIENTS.find(
                            (value) => value === event.target.value,
                          ) ?? "me",
                      })
                    }
                    {...requestsInvalid("recipient", `${id}-rr-recipient-help`)}
                  >
                    {GITHUB_REVIEW_REQUEST_RECIPIENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-rr-recipient-help`}>
                    {`${GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[requests.recipient]} `}
                    {GITHUB_REVIEW_REQUEST_RULES}
                  </FieldDescription>
                  {requestsFieldError("recipient")}
                </Field>
              </Fragment>
            ) : source === "run" ? (
              <Fragment key="run">
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-run-mode`}>
                    Name the run
                  </FieldLabel>
                  <NativeSelect
                    id={`${id}-run-mode`}
                    value={run.mode}
                    onChange={(event) =>
                      editRun({
                        mode: event.target.value === "id" ? "id" : "url",
                      })
                    }
                  >
                    <NativeSelectOption value="url">
                      By its link
                    </NativeSelectOption>
                    <NativeSelectOption value="id">
                      By repository and run ID
                    </NativeSelectOption>
                  </NativeSelect>
                </Field>
                {/* No maxLength on the run fields: the browser would cut a
                    paste to a valid prefix before validation sees all of it. */}
                {run.mode === "url" ? (
                  <Field>
                    <FieldLabel htmlFor={`${id}-run-url`}>Run link</FieldLabel>
                    <Input
                      id={`${id}-run-url`}
                      value={run.url}
                      onChange={(event) => editRun({ url: event.target.value })}
                      placeholder="https://github.com/octo-org/web/actions/runs/123456789"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      {...runInvalid("url", `${id}-run-help`)}
                    />
                    {runFieldError("url")}
                  </Field>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field className="min-w-0">
                      <FieldLabel htmlFor={`${id}-run-repo`}>
                        Repository
                      </FieldLabel>
                      <Input
                        id={`${id}-run-repo`}
                        value={run.repo}
                        onChange={(event) =>
                          editRun({ repo: event.target.value })
                        }
                        placeholder="octo-org/web"
                        required
                        autoComplete="off"
                        spellCheck={false}
                        {...runInvalid("repo", `${id}-run-help`)}
                      />
                      {runFieldError("repo")}
                    </Field>
                    <Field className="min-w-0">
                      <FieldLabel htmlFor={`${id}-run-id`}>Run ID</FieldLabel>
                      <Input
                        id={`${id}-run-id`}
                        value={run.runId}
                        onChange={(event) =>
                          editRun({ runId: event.target.value })
                        }
                        placeholder="123456789"
                        inputMode="numeric"
                        required
                        autoComplete="off"
                        spellCheck={false}
                        {...runInvalid("runId", `${id}-run-help`)}
                      />
                      {runFieldError("runId")}
                    </Field>
                  </div>
                )}
                <FieldDescription id={`${id}-run-help`}>
                  One workflow run on GitHub.com. {GITHUB_ACTIONS_RUN_RULES}
                </FieldDescription>
              </Fragment>
            ) : source === "workflow" ? (
              <Fragment key="workflow">
                {/* No maxLength here: the browser would cut a paste to a
                    valid prefix before validation sees all of it. */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${id}-wf-repo`}>
                      Repository
                    </FieldLabel>
                    <Input
                      id={`${id}-wf-repo`}
                      value={workflow.repo}
                      onChange={(event) =>
                        editWorkflow({ repo: event.target.value })
                      }
                      placeholder="octo-org/web"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      {...workflowInvalid("repo")}
                    />
                    {workflowFieldError("repo")}
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${id}-wf-file`}>
                      Workflow file
                    </FieldLabel>
                    <Input
                      id={`${id}-wf-file`}
                      value={workflow.workflowFile}
                      onChange={(event) =>
                        editWorkflow({ workflowFile: event.target.value })
                      }
                      placeholder="deploy.yml"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      {...workflowInvalid("workflowFile", `${id}-wf-file-help`)}
                    />
                    <FieldDescription id={`${id}-wf-file-help`}>
                      The file name in .github/workflows, not the name GitHub
                      shows for the workflow.
                    </FieldDescription>
                    {workflowFieldError("workflowFile")}
                  </Field>
                </div>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-wf-event`}>Prompt on</FieldLabel>
                  <NativeSelect
                    id={`${id}-wf-event`}
                    value={workflow.event}
                    required
                    onChange={(event) =>
                      editWorkflow({
                        event:
                          GITHUB_ACTIONS_WORKFLOW_EVENTS.find(
                            (value) => value === event.target.value,
                          ) ?? "failures",
                      })
                    }
                    {...workflowInvalid("event", `${id}-wf-event-help`)}
                  >
                    {GITHUB_ACTIONS_WORKFLOW_EVENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_ACTIONS_WORKFLOW_EVENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-wf-event-help`}>
                    {`${GITHUB_ACTIONS_WORKFLOW_EVENT_HELP[workflow.event]} `}
                    {GITHUB_ACTIONS_WORKFLOW_RULES}
                  </FieldDescription>
                  {workflowFieldError("event")}
                </Field>
              </Fragment>
            ) : source === "gmail" ? (
              <Fragment key="gmail">
                {/* No maxLength here: the browser would cut a paste to a
                    valid prefix before validation sees all of it. */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${id}-gm-thread`}>
                      Gmail thread ID
                    </FieldLabel>
                    <Input
                      id={`${id}-gm-thread`}
                      {...gmailInput("threadId")}
                      placeholder="18c2f0a1b2c3d4e5"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      {...gmailInvalid("threadId", `${id}-gm-thread-help`)}
                    />
                    <FieldDescription id={`${id}-gm-thread-help`}>
                      The thread ID from the Gmail tools, not a link or search.
                    </FieldDescription>
                    {gmailFieldError("threadId")}
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor={`${id}-gm-sender`}>
                      Sender (optional)
                    </FieldLabel>
                    <Input
                      id={`${id}-gm-sender`}
                      {...gmailInput("senderEmail")}
                      placeholder="name@example.com"
                      type="text"
                      inputMode="email"
                      autoComplete="off"
                      spellCheck={false}
                      {...gmailInvalid("senderEmail", `${id}-gm-help`)}
                    />
                    {gmailFieldError("senderEmail")}
                  </Field>
                </div>
                <FieldDescription id={`${id}-gm-help`}>
                  New messages in one thread on the connected Google account,
                  from anyone or only from this address. {GMAIL_THREAD_RULES}
                </FieldDescription>
              </Fragment>
            ) : source === "issueComments" ? (
              <Fragment key="issueComments">
                <Field>
                  <FieldLabel htmlFor={`${id}-ic-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-ic-repo`}
                    value={issueComments.repo}
                    onChange={(event) =>
                      editIssueComments({ repo: event.target.value })
                    }
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...issueCommentsInvalid("repo")}
                  />
                  <FieldDescription>
                    The issue’s repository on GitHub.com, as owner/repo.
                  </FieldDescription>
                  {issueCommentsFieldError("repo")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-ic-number`}>
                    Issue number
                  </FieldLabel>
                  <Input
                    id={`${id}-ic-number`}
                    value={issueComments.number}
                    onChange={(event) =>
                      editIssueComments({ number: event.target.value })
                    }
                    placeholder="42"
                    required
                    maxLength={10}
                    inputMode="numeric"
                    autoComplete="off"
                    {...issueCommentsInvalid("number")}
                  />
                  <FieldDescription>
                    An issue, open or closed, not a pull request.
                  </FieldDescription>
                  {issueCommentsFieldError("number")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-ic-authors`}>
                    Whose comments count
                  </FieldLabel>
                  <NativeSelect
                    id={`${id}-ic-authors`}
                    value={issueComments.authors}
                    required
                    onChange={(event) =>
                      editIssueComments({
                        authors:
                          GITHUB_COMMENT_AUTHORS.find(
                            (value) => value === event.target.value,
                          ) ?? "",
                      })
                    }
                    {...issueCommentsInvalid(
                      "authors",
                      `${id}-ic-authors-help`,
                    )}
                  >
                    <NativeSelectOption value="" disabled>
                      Choose…
                    </NativeSelectOption>
                    {GITHUB_COMMENT_AUTHORS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_COMMENT_AUTHORS_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-ic-authors-help`}>
                    {issueComments.authors
                      ? `${GITHUB_COMMENT_AUTHORS_HELP[issueComments.authors]} `
                      : "Everyone, bots, or one GitHub user. "}
                    {GITHUB_ISSUE_COMMENT_RULES}
                  </FieldDescription>
                  {issueCommentsFieldError("authors")}
                </Field>
                {issueComments.authors === "user" ? (
                  <Field>
                    <FieldLabel htmlFor={`${id}-ic-login`}>
                      GitHub username
                    </FieldLabel>
                    <Input
                      id={`${id}-ic-login`}
                      value={issueComments.authorLogin}
                      onChange={(event) =>
                        editIssueComments({ authorLogin: event.target.value })
                      }
                      placeholder="octocat"
                      required
                      maxLength={40}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      {...issueCommentsInvalid("authorLogin")}
                    />
                    <FieldDescription>
                      Not your own account. Looked up once, when the Watch is
                      created.
                    </FieldDescription>
                    {issueCommentsFieldError("authorLogin")}
                  </Field>
                ) : null}
              </Fragment>
            ) : source === "review" ? (
              <Fragment key="review">
                <Field>
                  <FieldLabel htmlFor={`${id}-rv-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-rv-repo`}
                    value={review.repo}
                    onChange={(event) =>
                      editReview({ repo: event.target.value })
                    }
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...reviewInvalid("repo")}
                  />
                  <FieldDescription>
                    The pull request’s base repository on GitHub.com, as
                    owner/repo.
                  </FieldDescription>
                  {reviewFieldError("repo")}
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-rv-number`}>
                    Pull request number
                  </FieldLabel>
                  <Input
                    id={`${id}-rv-number`}
                    value={review.number}
                    onChange={(event) =>
                      editReview({ number: event.target.value })
                    }
                    placeholder="42"
                    required
                    maxLength={16}
                    inputMode="numeric"
                    autoComplete="off"
                    {...reviewInvalid("number")}
                  />
                  <FieldDescription>
                    The pull request must be open.
                  </FieldDescription>
                  {reviewFieldError("number")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-rv-event`}>Event</FieldLabel>
                  <NativeSelect
                    id={`${id}-rv-event`}
                    value={review.event}
                    aria-describedby={`${id}-rv-event-help`}
                    onChange={(event) =>
                      editReview({
                        event:
                          GITHUB_REVIEW_WATCH_EVENTS.find(
                            (value) => value === event.target.value,
                          ) ?? "submitted",
                      })
                    }
                  >
                    {GITHUB_REVIEW_WATCH_EVENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_REVIEW_EVENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-rv-event-help`}>
                    {GITHUB_REVIEW_EVENT_HELP[review.event]}{" "}
                    {GITHUB_REVIEW_RULES}
                  </FieldDescription>
                </Field>
              </Fragment>
            ) : source === "ci" ? (
              <Fragment key="ci">
                <Field>
                  <FieldLabel htmlFor={`${id}-ci-repo`}>Repository</FieldLabel>
                  <Input
                    id={`${id}-ci-repo`}
                    value={ci.repo}
                    onChange={(event) => editCi({ repo: event.target.value })}
                    placeholder="octo-org/web"
                    required
                    maxLength={140}
                    autoComplete="off"
                    spellCheck={false}
                    {...ciInvalid("repo")}
                  />
                  <FieldDescription>
                    The repository on GitHub.com, as owner/repo.
                  </FieldDescription>
                  {ciFieldError("repo")}
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-ci-target`}>Target</FieldLabel>
                  <NativeSelect
                    id={`${id}-ci-target`}
                    value={ci.target}
                    aria-describedby={`${id}-ci-target-help`}
                    onChange={(event) =>
                      editCi({
                        target:
                          event.target.value === "commit"
                            ? "commit"
                            : "pullRequest",
                      })
                    }
                  >
                    <NativeSelectOption value="pullRequest">
                      Follow a pull request
                    </NativeSelectOption>
                    <NativeSelectOption value="commit">
                      This commit
                    </NativeSelectOption>
                  </NativeSelect>
                  <FieldDescription id={`${id}-ci-target-help`}>
                    {CI_TARGET_HELP[ci.target]}
                  </FieldDescription>
                </Field>
                {ci.target === "commit" ? (
                  <Field key="sha">
                    <FieldLabel htmlFor={`${id}-ci-sha`}>Commit SHA</FieldLabel>
                    <Input
                      id={`${id}-ci-sha`}
                      value={ci.sha}
                      onChange={(event) => editCi({ sha: event.target.value })}
                      placeholder="40 hexadecimal characters"
                      required
                      maxLength={64}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      {...ciInvalid("sha")}
                    />
                    {ciFieldError("sha")}
                  </Field>
                ) : (
                  <Field key="number">
                    <FieldLabel htmlFor={`${id}-ci-number`}>
                      Pull request number
                    </FieldLabel>
                    <Input
                      id={`${id}-ci-number`}
                      value={ci.number}
                      onChange={(event) =>
                        editCi({ number: event.target.value })
                      }
                      placeholder="42"
                      required
                      maxLength={16}
                      inputMode="numeric"
                      autoComplete="off"
                      {...ciInvalid("number")}
                    />
                    {ciFieldError("number")}
                  </Field>
                )}
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-ci-event`}>Outcome</FieldLabel>
                  <NativeSelect
                    id={`${id}-ci-event`}
                    value={ci.event}
                    aria-describedby={`${id}-ci-event-help`}
                    onChange={(event) =>
                      editCi({
                        event:
                          CI_EVENTS.find(
                            (value) => value === event.target.value,
                          ) ?? "failed",
                      })
                    }
                  >
                    {CI_EVENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_CI_EVENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-ci-event-help`}>
                    {CI_EVENT_HELP[ci.event]} Skipped and neutral checks count
                    as passed; cancelled, timed out and stale ones as failed.
                  </FieldDescription>
                </Field>
                <Field className="min-w-0">
                  <FieldLabel htmlFor={`${id}-ci-start`}>Start</FieldLabel>
                  <NativeSelect
                    id={`${id}-ci-start`}
                    value={ci.start}
                    aria-describedby={`${id}-ci-start-help`}
                    onChange={(event) =>
                      editCi({
                        start:
                          event.target.value === "includeCurrent"
                            ? "includeCurrent"
                            : "now",
                      })
                    }
                  >
                    <NativeSelectOption value="now">
                      Outcomes from now
                    </NativeSelectOption>
                    <NativeSelectOption value="includeCurrent">
                      Include the current outcome
                    </NativeSelectOption>
                  </NativeSelect>
                  <FieldDescription id={`${id}-ci-start-help`}>
                    {CI_START_HELP[ci.start]}
                  </FieldDescription>
                </Field>
              </Fragment>
            ) : source === "github" ? (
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
                      const next =
                        GITHUB_WATCH_EVENTS.find(
                          (value) => value === event.target.value,
                        ) ?? "merged";
                      setGithubEvent(next);
                      // A start this event can't take never stays chosen.
                      if (!githubWatchStartAllowed(next, githubStart))
                        setGithubStart("now");
                      setGithubError(undefined);
                    }}
                  >
                    {GITHUB_WATCH_EVENTS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {GITHUB_WATCH_EVENT_LABEL[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id={`${id}-event-help`}>
                    {GITHUB_EVENT_HELP[githubEvent]}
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
                    {githubWatchStartAllowed(githubEvent, "includeCurrent") ? (
                      <NativeSelectOption value="includeCurrent">
                        Include its current state
                      </NativeSelectOption>
                    ) : null}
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
                // A run Watch offers Once only; remounting drops a
                // Continuous choice made for another source.
                key={source === "run" ? "run" : "any"}
                id={`${id}-frequency`}
                name="frequency"
                defaultValue="once"
              >
                <NativeSelectOption value="once">
                  {WATCH_FREQUENCY_LABEL.once}
                </NativeSelectOption>
                {source === "run" ? null : (
                  <NativeSelectOption value="continuous">
                    {WATCH_FREQUENCY_LABEL.continuous}
                  </NativeSelectOption>
                )}
              </NativeSelect>
              {source === "run" ? (
                <FieldDescription>
                  Prompts once, when a check sees the run finished, then ends.
                </FieldDescription>
              ) : source === "review" ? (
                <FieldDescription>
                  On the first match prompts once, for the earliest new review.
                  On new matches prompts once per check with every new review it
                  found, until the final check after a merge or close.
                </FieldDescription>
              ) : source === "thread" ? (
                <FieldDescription>
                  On the first match prompts once, for the earliest new reply.
                  On new matches prompts once per check with every new reply it
                  found, until the final check after a merge or close.
                </FieldDescription>
              ) : source === "comments" ? (
                <FieldDescription>
                  On the first match prompts once, for the earliest new comment.
                  On new matches prompts once per check with every new comment
                  it found, until the final check after a merge or close.
                </FieldDescription>
              ) : source === "workflow" ? (
                <FieldDescription>
                  On the first match prompts once, for the lowest-numbered
                  matching run the first check finds, then ends. On new matches
                  prompts once per check that finds matching runs, counting all
                  of them and naming up to three, until you pause or remove the
                  Watch.
                </FieldDescription>
              ) : source === "gmail" ? (
                <FieldDescription>
                  On the first match prompts once, for one new message, then
                  ends. On new matches prompts once per check with how many new
                  messages it found, until you pause or remove the Watch.
                </FieldDescription>
              ) : source === "requests" ? (
                <FieldDescription>
                  On the first match prompts once, for the lowest-numbered pull
                  request with a new request, then ends. On new matches prompts
                  once per check with every pull request that has new requests,
                  until you pause or remove the Watch.
                </FieldDescription>
              ) : source === "issueComments" ? (
                <FieldDescription>
                  On the first match prompts once, for the earliest new comment.
                  On new matches prompts once per check with every new comment
                  it found, closed issue or not, until you pause or remove the
                  Watch.
                </FieldDescription>
              ) : source === "issue" ? (
                <FieldDescription>
                  Once prompts for the first change a check sees, then ends.
                  Continuous prompts for each one, until you pause or remove the
                  Watch.
                </FieldDescription>
              ) : source === "resolution" ? (
                <FieldDescription>
                  On the first match prompts once, then ends. On new matches
                  prompts each time a check sees the discussion resolved again
                  after seeing it reopened, until the final check after a merge
                  or close.
                </FieldDescription>
              ) : null}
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

/** The prompt a merged-build Watch starts with; the user may change it. */
const MERGED_BUILD_PROMPT =
  "Investigate the failed build and report back here.";

/**
 * @component MergedBuildWatchDialog
 * @purpose The create form a confirmed GitHub merge card's **Watch the
 *   resulting build** opens: a first-failure CI Watch on the commit the
 *   merge landed (`docs/watches.md`).
 * @intent The pull request is fixed and no commit is shown: **Start Watch**
 *   asks GitHub which commit landed. Name, prompt, run and expiry are the
 *   user's; the expiry starts a day out so a green build doesn't poll
 *   forever. Nothing is created until **Start Watch**.
 */
function MergedBuildWatchDialog({
  seed,
  busy,
  disabled,
  error,
  onCreate,
  onClose,
}: {
  seed: WatchMergedBuildSeed;
  busy: boolean;
  disabled: boolean;
  error: string | undefined;
  onCreate: (command: WatchCreateFields) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [openedAt] = useState(() => Date.now());
  const close = () => {
    if (!busy) onClose();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || busy) return;
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? "").trim();
    const expires = field("expiry");
    onCreate({
      kind: "create",
      source: "githubMergedBuild",
      approvalId: seed.approvalId,
      repo: seed.repo,
      number: seed.number,
      name: field("name"),
      prompt: field("prompt"),
      frequency: field("frequency") === "continuous" ? "continuous" : "once",
      ...(expires ? { expiresAtMs: new Date(expires).getTime() } : {}),
    });
  };
  return (
    <DialogOverlay onClose={close}>
      <DialogHeader title="Watch the resulting build" onClose={close} />
      <form
        className="grid max-h-80 gap-3 overflow-y-auto p-1 sm:max-h-96"
        onSubmit={submit}
      >
        {/* Locked while the create is pending, as the other create forms. */}
        <FieldSet disabled={busy} className="min-w-0">
          <FieldGroup className="gap-3">
            <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-sm">
              <p>
                <span className="text-muted-foreground">Pull request </span>
                <span className="font-mono text-foreground">
                  {seed.repo}#{seed.number}
                </span>
              </p>
              <p>
                <span className="text-muted-foreground">Watches </span>
                the commit this merge landed, for its first failed check
              </p>
              <p className="text-xs text-muted-foreground">
                Start Watch asks GitHub which commit that is. A failure already
                showing counts.
              </p>
            </div>
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                name="name"
                required
                maxLength={120}
                defaultValue={`Build after #${seed.number}`}
              />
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
              <Input
                id={`${id}-expiry`}
                name="expiry"
                type="datetime-local"
                defaultValue={localDateTimeValue(
                  openedAt + MERGED_BUILD_EXPIRY_MS,
                )}
                aria-describedby={`${id}-expiry-help`}
              />
              <FieldDescription id={`${id}-expiry-help`}>
                A passing build doesn’t end this Watch: it keeps checking for a
                failure until it expires. A match not yet delivered by then is
                dropped.
              </FieldDescription>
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
                defaultValue={MERGED_BUILD_PROMPT}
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
 * @purpose The create form a card's Watch shortcut opens (a Jira card's
 *   **Watch for replies**, a merge card's **Watch the resulting build**),
 *   sent on the chat's own connection for the session the card belongs to.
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
  seed: WatchShortcutSeed;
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
  const form = {
    busy: controls.busy(createKey),
    disabled: !connected,
    error:
      requestId && mutations[createKey]?.requestId === requestId
        ? controls.errorFor(createKey)
        : undefined,
    onClose,
    onCreate: (fields: WatchCreateFields) => {
      const sent = controls.send({ ...fields, sessionId: seed.sessionId });
      if (sent) setRequestId(sent);
    },
  };
  return "kind" in seed ? (
    <MergedBuildWatchDialog seed={seed} {...form} />
  ) : (
    <WatchCreateDialog
      origin={seed}
      {...form}
      {...(searchPeople ? { searchPeople } : {})}
    />
  );
}
