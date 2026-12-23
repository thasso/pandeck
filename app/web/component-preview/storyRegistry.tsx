import type { ReactElement } from "react";
import {
  AllStates,
  AllStatesDark,
  AllStatesPhone,
  AttentionMix,
  Sessions,
  WorkflowRuns,
  DarkLargeText,
  MinimumRail,
  Phone,
  PhoneDarkLargeText,
  PhoneQuietList,
  SessionInboxStory,
  type SessionInboxStoryProps,
} from "./stories/shell/SessionInbox.stories.tsx";
import {
  Comment as JiraComment,
  Create as JiraCreate,
  CreatePreview as JiraCreatePreview,
  Executed as JiraExecuted,
  JiraIssueApprovalStory,
  type JiraIssueApprovalStoryProps,
} from "./stories/cards/JiraIssueApproval.stories.tsx";
import {
  AllCards as GithubAllCards,
  GithubApprovalStory,
} from "./stories/cards/GithubApproval.stories.tsx";
import {
  ApprovalSessionGrantStory,
  Lifecycle as GrantLifecycle,
} from "./stories/cards/ApprovalSessionGrant.stories.tsx";
import {
  Paused as QueuePaused,
  Stopped as QueueStopped,
  Phone as QueuePhone,
  PromptQueueStory,
  Running as QueueRunning,
  type PromptQueueStoryProps,
} from "./stories/cards/PromptQueue.stories.tsx";
import {
  AllStates as RunProgressAllStates,
  Phone as RunProgressPhone,
  RunProgressStory,
} from "./stories/chat/RunProgress.stories.tsx";
import {
  ChatActivityStory,
  Desktop as ActivityDesktop,
  Expanded as ActivityExpanded,
  Phone as ActivityPhone,
  PhoneExpanded as ActivityPhoneExpanded,
} from "./stories/cards/ChatActivity.stories.tsx";
import {
  ChatActivityTranscript,
  Desktop as TranscriptDesktop,
  Expanded as TranscriptExpanded,
  Phone as TranscriptPhone,
  PhoneExpanded as TranscriptPhoneExpanded,
  NarrowLargeText as TranscriptNarrowLargeText,
} from "./stories/chat/ChatActivityTranscript.stories.tsx";
import {
  Frontmatter as MarkdownFrontmatter,
  FrontmatterDark as MarkdownFrontmatterDark,
  MarkdownFileStory,
} from "./stories/worktree/MarkdownFile.stories.tsx";
import {
  Browser as PullRequestsBrowser,
  BrowserCleanupPhone as PullRequestsBrowserCleanupPhone,
  BrowserPhone as PullRequestsBrowserPhone,
  BrowserReal as PullRequestsBrowserReal,
  Detail as PullRequestsDetail,
  DetailMerged as PullRequestsDetailMerged,
  DetailMergedPhone as PullRequestsDetailMergedPhone,
  DetailPhone as PullRequestsDetailPhone,
  DetailReal as PullRequestsDetailReal,
  DetailReview as PullRequestsDetailReview,
  BrowserYourReview as PullRequestsBrowserYourReview,
  BrowserFollowing as PullRequestsBrowserFollowing,
  BrowserFollowingPhone as PullRequestsBrowserFollowingPhone,
  BrowserTurns as PullRequestsBrowserTurns,
  BrowserTurnsOther as PullRequestsBrowserTurnsOther,
  BrowserTurnsOtherPhone as PullRequestsBrowserTurnsOtherPhone,
  BrowserTurnsPhone as PullRequestsBrowserTurnsPhone,
  BrowserReplies as PullRequestsBrowserReplies,
  BrowserRepliesPhone as PullRequestsBrowserRepliesPhone,
  BrowserRepliesReviewJob as PullRequestsBrowserRepliesReviewJob,
  BrowserRepliesReviewJobPhone as PullRequestsBrowserRepliesReviewJobPhone,
  DetailReplied as PullRequestsDetailReplied,
  DetailRepliedReviewJob as PullRequestsDetailRepliedReviewJob,
  DetailRepliedReviewJobPhone as PullRequestsDetailRepliedReviewJobPhone,
  DetailRepliedPhone as PullRequestsDetailRepliedPhone,
  DetailRepliedCapped as PullRequestsDetailRepliedCapped,
  DetailRepliedCappedPhone as PullRequestsDetailRepliedCappedPhone,
  DetailFollowing as PullRequestsDetailFollowing,
  DetailFollowingPhone as PullRequestsDetailFollowingPhone,
  DetailFollowingStale as PullRequestsDetailFollowingStale,
  DetailFollowingStalePhone as PullRequestsDetailFollowingStalePhone,
  BrowserYourReviewPhone as PullRequestsBrowserYourReviewPhone,
  DetailYouRequestedChanges as PullRequestsDetailYouRequestedChanges,
  DetailYouRequestedChangesPhone as PullRequestsDetailYouRequestedChangesPhone,
  DetailYouApproved as PullRequestsDetailYouApproved,
  DetailYouApprovedPhone as PullRequestsDetailYouApprovedPhone,
  DetailYourReviewUnknown as PullRequestsDetailYourReviewUnknown,
  DetailYourReviewUnknownPhone as PullRequestsDetailYourReviewUnknownPhone,
  DetailForgejoUnread as PullRequestsDetailForgejoUnread,
  DetailForgejoUnreadPhone as PullRequestsDetailForgejoUnreadPhone,
  DetailForgejoReviewed as PullRequestsDetailForgejoReviewed,
  DetailForgejoReviewedPhone as PullRequestsDetailForgejoReviewedPhone,
  DetailYouCommentedVerdictUnknown as PullRequestsDetailYouCommentedVerdictUnknown,
  DetailYouCommentedVerdictUnknownPhone as PullRequestsDetailYouCommentedVerdictUnknownPhone,
  BrowserReviewJobs as PullRequestsBrowserReviewJobs,
  BrowserReviewJobsPhone as PullRequestsBrowserReviewJobsPhone,
  DetailStartReview as PullRequestsDetailStartReview,
  DetailStartReviewPhone as PullRequestsDetailStartReviewPhone,
  DetailReviewQueued as PullRequestsDetailReviewQueued,
  DetailReviewQueuedPhone as PullRequestsDetailReviewQueuedPhone,
  DetailReviewPreparing as PullRequestsDetailReviewPreparing,
  DetailReviewPreparingPhone as PullRequestsDetailReviewPreparingPhone,
  DetailReviewStarted as PullRequestsDetailReviewStarted,
  DetailReviewStartedPhone as PullRequestsDetailReviewStartedPhone,
  DetailReviewFailed as PullRequestsDetailReviewFailed,
  DetailReviewFailedPhone as PullRequestsDetailReviewFailedPhone,
  PullRequestStory,
  type PullRequestStoryProps,
} from "./stories/worktree/PullRequests.stories.tsx";
import {
  Failed as ReviewDraftFailed,
  FailedPhone as ReviewDraftFailedPhone,
  Preparing as ReviewDraftPreparing,
  PreparingPhone as ReviewDraftPreparingPhone,
  Ready as ReviewDraftReady,
  ReadyPhone as ReviewDraftReadyPhone,
  ReviewDraftPreview,
} from "./stories/worktree/PullRequestReviewDraft.stories.tsx";
import {
  ChatPhoneLongContentStory,
  PhoneDark as LongContentPhoneDark,
} from "./stories/chat/ChatPhoneLongContent.stories.tsx";
import type { StoryPreviewId } from "./storyCatalog.ts";

function argsOf(story: {
  args?: Partial<SessionInboxStoryProps>;
}): SessionInboxStoryProps {
  const frameWidth = story.args?.frameWidth;
  const density = story.args?.density;
  const scenario = story.args?.scenario;
  if (frameWidth === undefined || density === undefined || !scenario)
    throw new Error(
      "The chat story requires frameWidth, density and scenario args.",
    );
  return { frameWidth, density, scenario };
}

function jiraArgsOf(story: {
  args?: Partial<JiraIssueApprovalStoryProps>;
}): JiraIssueApprovalStoryProps {
  const { frameWidth, scenario, openPreview } = story.args ?? {};
  if (frameWidth === undefined || !scenario || openPreview === undefined)
    throw new Error(
      "The chat story requires frameWidth, scenario and openPreview args.",
    );
  return { frameWidth, scenario, openPreview };
}

function queueArgsOf(story: {
  args?: Partial<PromptQueueStoryProps>;
}): PromptQueueStoryProps {
  const { frameWidth, scenario } = story.args ?? {};
  if (frameWidth === undefined || !scenario)
    throw new Error("The chat story requires frameWidth and scenario args.");
  return { frameWidth, scenario };
}

const pullRequestStoryDefaults: PullRequestStoryProps = {
  frameWidth: 320,
  surface: "browser",
  browserState: "populated",
  detailState: "open",
};

function pullRequestArgsOf(story: {
  args?: Partial<PullRequestStoryProps>;
}): PullRequestStoryProps {
  return { ...pullRequestStoryDefaults, ...story.args };
}

const storyRenderers: Record<StoryPreviewId, () => ReactElement> = {
  "pull-requests--browser": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowser)} />
  ),
  "pull-requests--browser-real": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserReal)} />
  ),
  "pull-requests--browser-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserPhone)} />
  ),
  "pull-requests--browser-review-jobs": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserReviewJobs)} />
  ),
  "pull-requests--browser-review-jobs-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserReviewJobsPhone)}
    />
  ),
  "pull-requests--detail-start-review": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailStartReview)} />
  ),
  "pull-requests--detail-start-review-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailStartReviewPhone)}
    />
  ),
  "pull-requests--detail-review-queued": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReviewQueued)} />
  ),
  "pull-requests--detail-review-queued-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailReviewQueuedPhone)}
    />
  ),
  "pull-requests--detail-review-preparing": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailReviewPreparing)}
    />
  ),
  "pull-requests--detail-review-preparing-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailReviewPreparingPhone)}
    />
  ),
  "pull-requests--detail-review-started": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReviewStarted)} />
  ),
  "pull-requests--detail-review-started-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailReviewStartedPhone)}
    />
  ),
  "pull-requests--detail-review-failed": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReviewFailed)} />
  ),
  "pull-requests--detail-review-failed-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailReviewFailedPhone)}
    />
  ),
  "pull-requests--browser-cleanup-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserCleanupPhone)} />
  ),
  "pull-requests--detail": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetail)} />
  ),
  "pull-requests--detail-review": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReview)} />
  ),
  "pull-requests--detail-merged": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailMerged)} />
  ),
  "pull-requests--browser-your-review": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserYourReview)} />
  ),
  "pull-requests--browser-your-review-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserYourReviewPhone)}
    />
  ),
  "pull-requests--detail-you-requested-changes": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYouRequestedChanges)}
    />
  ),
  "pull-requests--detail-you-requested-changes-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYouRequestedChangesPhone)}
    />
  ),
  "pull-requests--detail-you-approved": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailYouApproved)} />
  ),
  "pull-requests--detail-you-approved-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYouApprovedPhone)}
    />
  ),
  "pull-requests--detail-your-review-unknown": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYourReviewUnknown)}
    />
  ),
  "pull-requests--detail-your-review-unknown-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYourReviewUnknownPhone)}
    />
  ),
  "pull-requests--detail-forgejo-unread": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailForgejoUnread)} />
  ),
  "pull-requests--detail-forgejo-unread-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailForgejoUnreadPhone)}
    />
  ),
  "pull-requests--detail-forgejo-reviewed": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailForgejoReviewed)}
    />
  ),
  "pull-requests--detail-forgejo-reviewed-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailForgejoReviewedPhone)}
    />
  ),
  "pull-requests--detail-you-commented-verdict-unknown": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYouCommentedVerdictUnknown)}
    />
  ),
  "pull-requests--detail-you-commented-verdict-unknown-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailYouCommentedVerdictUnknownPhone)}
    />
  ),
  "pull-requests--browser-following": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserFollowing)} />
  ),
  "pull-requests--browser-following-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserFollowingPhone)}
    />
  ),
  "pull-requests--browser-turns": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserTurns)} />
  ),
  "pull-requests--browser-turns-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserTurnsPhone)} />
  ),
  "pull-requests--browser-turns-other": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserTurnsOther)} />
  ),
  "pull-requests--browser-turns-other-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserTurnsOtherPhone)}
    />
  ),
  "pull-requests--browser-replies": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserReplies)} />
  ),
  "pull-requests--browser-replies-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsBrowserRepliesPhone)} />
  ),
  "pull-requests--browser-replies-review-job": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserRepliesReviewJob)}
    />
  ),
  "pull-requests--browser-replies-review-job-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsBrowserRepliesReviewJobPhone)}
    />
  ),
  "pull-requests--detail-replied-review-job": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailRepliedReviewJob)}
    />
  ),
  "pull-requests--detail-replied-review-job-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailRepliedReviewJobPhone)}
    />
  ),
  "pull-requests--detail-replied": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReplied)} />
  ),
  "pull-requests--detail-replied-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailRepliedPhone)} />
  ),
  "pull-requests--detail-replied-capped": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailRepliedCapped)} />
  ),
  "pull-requests--detail-replied-capped-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailRepliedCappedPhone)}
    />
  ),
  "pull-requests--detail-following": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailFollowing)} />
  ),
  "pull-requests--detail-following-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailFollowingPhone)}
    />
  ),
  "pull-requests--detail-following-stale": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailFollowingStale)}
    />
  ),
  "pull-requests--detail-following-stale-phone": () => (
    <PullRequestStory
      {...pullRequestArgsOf(PullRequestsDetailFollowingStalePhone)}
    />
  ),
  "pull-requests--detail-real": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailReal)} />
  ),
  "pull-requests--detail-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailPhone)} />
  ),
  "pull-requests--detail-merged-phone": () => (
    <PullRequestStory {...pullRequestArgsOf(PullRequestsDetailMergedPhone)} />
  ),
  "pull-request-review-draft--preparing": () => (
    <ReviewDraftPreview {...ReviewDraftPreparing.args} />
  ),
  "pull-request-review-draft--ready": () => (
    <ReviewDraftPreview {...ReviewDraftReady.args} />
  ),
  "pull-request-review-draft--failed": () => (
    <ReviewDraftPreview {...ReviewDraftFailed.args} />
  ),
  "pull-request-review-draft--preparing-phone": () => (
    <ReviewDraftPreview {...ReviewDraftPreparingPhone.args} />
  ),
  "pull-request-review-draft--ready-phone": () => (
    <ReviewDraftPreview {...ReviewDraftReadyPhone.args} />
  ),
  "pull-request-review-draft--failed-phone": () => (
    <ReviewDraftPreview {...ReviewDraftFailedPhone.args} />
  ),
  "chat-activity-transcript--narrow-large-text": () => (
    <ChatActivityTranscript {...TranscriptNarrowLargeText.args} />
  ),
  "chat-activity-transcript--desktop": () => (
    <ChatActivityTranscript {...TranscriptDesktop.args} />
  ),
  "chat-activity-transcript--expanded": () => (
    <ChatActivityTranscript {...TranscriptExpanded.args} />
  ),
  "chat-phone-long-content--phone-dark": () => (
    <ChatPhoneLongContentStory {...LongContentPhoneDark.args} />
  ),
  "chat-activity-transcript--phone": () => (
    <ChatActivityTranscript {...TranscriptPhone.args} />
  ),
  "chat-activity-transcript--phone-expanded": () => (
    <ChatActivityTranscript {...TranscriptPhoneExpanded.args} />
  ),
  "chat-activity--desktop": () => (
    <ChatActivityStory {...ActivityDesktop.args} />
  ),
  "chat-activity--expanded": () => (
    <ChatActivityStory {...ActivityExpanded.args} />
  ),
  "chat-activity--phone": () => <ChatActivityStory {...ActivityPhone.args} />,
  "chat-activity--phone-expanded": () => (
    <ChatActivityStory {...ActivityPhoneExpanded.args} />
  ),
  "markdown-file--frontmatter": () => (
    <MarkdownFileStory frameWidth={MarkdownFrontmatter.args.frameWidth} />
  ),
  "markdown-file--frontmatter-dark": () => (
    <MarkdownFileStory frameWidth={MarkdownFrontmatterDark.args.frameWidth} />
  ),
  "prompt-queue--running": () => (
    <PromptQueueStory {...queueArgsOf(QueueRunning)} />
  ),
  "prompt-queue--paused": () => (
    <PromptQueueStory {...queueArgsOf(QueuePaused)} />
  ),
  "prompt-queue--stopped": () => (
    <PromptQueueStory {...queueArgsOf(QueueStopped)} />
  ),
  "prompt-queue--phone": () => (
    <PromptQueueStory {...queueArgsOf(QueuePhone)} />
  ),
  "run-progress--all-states": () => (
    <RunProgressStory {...RunProgressAllStates.args} />
  ),
  "run-progress--phone": () => <RunProgressStory {...RunProgressPhone.args} />,
  "session-inbox--attention-mix": () => (
    <SessionInboxStory {...argsOf(AttentionMix)} />
  ),
  "session-inbox--minimum-rail": () => (
    <SessionInboxStory {...argsOf(MinimumRail)} />
  ),
  "session-inbox--phone": () => <SessionInboxStory {...argsOf(Phone)} />,
  "session-inbox--dark-large-text": () => (
    <SessionInboxStory {...argsOf(DarkLargeText)} />
  ),
  "session-inbox--phone-dark-large-text": () => (
    <SessionInboxStory {...argsOf(PhoneDarkLargeText)} />
  ),
  "session-inbox--phone-quiet-list": () => (
    <SessionInboxStory {...argsOf(PhoneQuietList)} />
  ),
  "session-inbox--all-states": () => (
    <SessionInboxStory {...argsOf(AllStates)} />
  ),
  "session-inbox--sessions": () => <SessionInboxStory {...argsOf(Sessions)} />,
  "session-inbox--workflow-runs": () => (
    <SessionInboxStory {...argsOf(WorkflowRuns)} />
  ),
  "session-inbox--all-states-dark": () => (
    <SessionInboxStory {...argsOf(AllStatesDark)} />
  ),
  "session-inbox--all-states-phone": () => (
    <SessionInboxStory {...argsOf(AllStatesPhone)} />
  ),
  "jira-issue-approval--create": () => (
    <JiraIssueApprovalStory {...jiraArgsOf(JiraCreate)} />
  ),
  "jira-issue-approval--create-preview": () => (
    <JiraIssueApprovalStory {...jiraArgsOf(JiraCreatePreview)} />
  ),
  "jira-issue-approval--comment": () => (
    <JiraIssueApprovalStory {...jiraArgsOf(JiraComment)} />
  ),
  "jira-issue-approval--executed": () => (
    <JiraIssueApprovalStory {...jiraArgsOf(JiraExecuted)} />
  ),
  "github-approval--all-cards": () => (
    <GithubApprovalStory frameWidth={GithubAllCards.args.frameWidth} />
  ),
  "approval-session-grant--lifecycle": () => (
    <ApprovalSessionGrantStory frameWidth={GrantLifecycle.args.frameWidth} />
  ),
};

export function renderStory(storyId: StoryPreviewId): ReactElement {
  return storyRenderers[storyId]();
}
