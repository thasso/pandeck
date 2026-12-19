import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AgentType, ThinkingLevel } from "@assistant/shared";
import { Composer } from "../../../src/components/Composer.tsx";
import { NewSessionQuickStart } from "../../../src/components/NewSessionQuickStart.tsx";
import { PullRequestReviewPreparationNote } from "../../../src/components/pullRequest/PullRequestReviewPreparationNote.tsx";
import {
  checkoutAnswerOf,
  preparing,
  settleReview,
  type ReviewPreparation,
} from "../../../src/lib/pullRequestReviewPreparation.ts";
import { pullRequestRowId } from "../../../src/lib/pullRequestInbox.ts";
import { buildPullRequestReviewPrompt } from "../../../src/lib/sessionHandoff.ts";
import {
  chatAccounts,
  chatActions,
  chatCommands,
  chatModels,
  chatProjects,
  chatSession,
  chatWorktrees,
  noop,
} from "../../fixtures/chat.ts";
import { reviewRequestedItem } from "../../fixtures/pullRequests.ts";

type DraftState = "preparing" | "ready" | "failed";

const item = { ...reviewRequestedItem, projectId: "pandeck" };
const key = pullRequestRowId(item);
const view = {
  draftToken: 1,
  worktreeId: null,
  newWorktree: false,
  projectId: item.projectId,
};

/**
 * The preparation, driven through the production state machine from the
 * checkout endpoint's wire answers, so the story cannot show a state the App
 * could not reach.
 */
function preparationFor(state: DraftState): ReviewPreparation {
  const waiting = preparing(item, key, {
    draftToken: 1,
    provisionalTaskId: null,
  });
  if (state === "preparing") return waiting;
  const answer = checkoutAnswerOf(
    {
      response: {
        number: item.number,
        headBranch: item.headBranch,
        outcome:
          state === "ready"
            ? {
                status: "created",
                worktreeId: "wt-review",
                branch: item.headBranch,
                path: `/checkouts/pandeck-${item.headBranch}`,
                head:
                  item.headSha ?? "4f1c2b9e0d7a5c3b1e9f8a6d4c2b0a9e8f7d6c5b",
                base: {
                  branch: "main",
                  pullRequestBase: "main",
                  matchesPullRequestBase: true,
                },
                taskIds: [],
              }
            : {
                status: "refused",
                kind: "dirty",
                reason: `The checkout on ${item.headBranch} has uncommitted changes. Commit or stash them, then try again.`,
              },
      },
    },
    item.number,
  );
  const settled = settleReview(waiting, view, key, answer);
  return settled.kind === "left" ? waiting : settled.next;
}

/**
 * The new-session draft Review opens, in the order the empty new-session
 * surface draws it (`SessionChat`): the quick start, the dock line, then the
 * composer holding the review prompt. Send is disabled until the checkout is
 * ready, as the App gates it.
 */
export function ReviewDraftPreview({
  state,
  frameWidth,
}: {
  state: DraftState;
  frameWidth: number;
}) {
  const [agent, setAgent] = useState<AgentType>("developer");
  const [account, setAccount] = useState<string | null>(null);
  const [requiresEnterprise, setRequiresEnterprise] = useState(false);
  const [model, setModel] = useState(chatModels[0]);
  const [thinking, setThinking] = useState<ThinkingLevel>("high");
  // Remember these choices for Start review (App writes the saved defaults).
  const [remembered, setRemembered] = useState(false);
  const preparation = preparationFor(state);
  const worktrees =
    preparation.phase.status === "ready"
      ? [
          {
            ...chatWorktrees[1]!,
            id: "wt-review",
            path: `/work/pandeck-${item.headBranch}`,
            branch: item.headBranch,
            projectId: item.projectId,
          },
          ...chatWorktrees,
        ]
      : chatWorktrees;
  return (
    <div
      style={{ width: frameWidth, maxWidth: "100%", minHeight: 900 }}
      className="flex flex-col bg-background"
    >
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto py-6">
        <NewSessionQuickStart
          credentialProfiles={chatAccounts}
          credentialProfilesLoaded
          onRetryCredentialProfiles={noop}
          selectedCredentialProfileId={account}
          onSelectCredentialProfile={setAccount}
          requiresEnterprise={requiresEnterprise}
          onRequiresEnterpriseChange={setRequiresEnterprise}
          agentTypes={["developer", "workshop", "assistant"]}
          selectedAgentType={agent}
          onSelectAgentType={setAgent}
          worktrees={worktrees}
          worktreesLoaded
          projects={chatProjects}
          projectsLoaded
          selectedProjectId={item.projectId}
          onSelectProject={noop}
          selectedWorktreeId={
            preparation.phase.status === "ready" ? "wt-review" : null
          }
          onSelectWorktree={noop}
          newWorktreeStaged={false}
          onSelectNewWorktree={noop}
          models={chatModels}
          selectedModel={model}
          onSelectModel={setModel}
          thinkingLevel={thinking}
          onSelectThinking={setThinking}
          reviewCheckout={
            preparation.phase.status === "ready"
              ? null
              : {
                  number: item.number,
                  branch: item.headBranch,
                  failed: preparation.phase.status === "error",
                  onRetry: noop,
                }
          }
        />
      </div>
      <PullRequestReviewPreparationNote
        preparation={preparation}
        onRetry={noop}
        onCancel={noop}
        remember={{ remembered, onRemember: () => setRemembered(true) }}
      />
      <Composer
        key={state}
        onSend={noop}
        onAbort={noop}
        onQueue={noop}
        streaming={false}
        disabled={false}
        contextInfo={null}
        session={chatSession}
        models={chatModels}
        slashCommands={chatCommands}
        actions={chatActions}
        draft={{
          sessionId: "pending-pull-request-review",
          token: 1,
          text: buildPullRequestReviewPrompt(item),
        }}
        draftAutoFocus={false}
        reserveHintSlot
        sendBlocked={preparation.phase.status !== "ready"}
      />
    </div>
  );
}

const meta = {
  id: "pull-request-review-draft",
  title: "App/Worktree/Pull request review draft",
  component: ReviewDraftPreview,
  args: { state: "preparing", frameWidth: 960 },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ReviewDraftPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Preparing = {
  args: { state: "preparing", frameWidth: 960 },
} satisfies Story;
export const Ready = {
  args: { state: "ready", frameWidth: 960 },
} satisfies Story;
export const Failed = {
  args: { state: "failed", frameWidth: 960 },
} satisfies Story;
export const PreparingPhone = {
  args: { state: "preparing", frameWidth: 390 },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
export const ReadyPhone = {
  args: { state: "ready", frameWidth: 390 },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
export const FailedPhone = {
  args: { state: "failed", frameWidth: 390 },
  globals: { viewport: { value: "paPhone", isRotated: false } },
} satisfies Story;
