import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  cleanUnverifiedFixture,
  cleanupReportFixture,
} from "../../fixtures/worktreeCleanupReport.ts";
import { WorktreeCleanupReportPage } from "../../../src/components/worktree/WorktreeCleanupReportPage.tsx";
import { failed, ready } from "../../../src/lib/loadState.ts";
import { Button } from "../../../src/components/ui/button.tsx";

function ReportStory({
  narrow = false,
  stale = false,
  unverified = false,
  cleanBacked = false,
}: {
  narrow?: boolean;
  stale?: boolean;
  unverified?: boolean;
  cleanBacked?: boolean;
}) {
  const noop = () => {};
  const fixture = {
    ...(unverified || cleanBacked
      ? cleanUnverifiedFixture
      : cleanupReportFixture),
    ...(cleanBacked
      ? {
          preservation: "remote-history" as const,
          remotes: {
            count: 1,
            sample: cleanupReportFixture.remotes!.sample.slice(0, 1),
          },
          outsideCheckedRefs: 0,
          details: {
            ...cleanUnverifiedFixture.details,
            inventoryObservedAt: cleanupReportFixture.checkedAt,
          },
        }
      : {}),
    evidenceId: "18d72155-7954-4e1f-b52b-ce0d2fda3d2c",
  };
  return (
    <div
      className="mx-auto h-screen w-full bg-background"
      style={{ maxWidth: narrow ? 390 : 1120 }}
    >
      <WorktreeCleanupReportPage
        worktreeId={fixture.worktreeId}
        back={narrow ? { label: "Pull Requests", onClick: noop } : undefined}
        state={
          stale
            ? failed("The Worker did not answer this check.", fixture)
            : ready(fixture)
        }
        advisory={
          unverified
            ? "Needs inspection"
            : cleanBacked
              ? "Ready for inspection"
              : "Blocked"
        }
        onReload={noop}
        navigate={noop}
        onAssess={async (worktreeId, request) => ({
          worktreeId,
          evidenceId: request.evidenceId,
          recommendation:
            unverified || (cleanBacked && request.question.includes("release"))
              ? "investigate"
              : cleanBacked
                ? "remove"
                : "keep",
          completion: request.question.includes("release")
            ? {
                state: "unknown",
                reasons: [
                  "The shared records don't identify a goal and outcome that answer this question.",
                ],
              }
            : unverified
              ? {
                  state: "unknown",
                  reasons: [
                    'The session "Fix Worker reconnect retry" has no recorded outcome here.',
                  ],
                }
              : {
                  state: "appears-finished",
                  reasons: [
                    'The linked Task "Fix Worker reconnect retry" is recorded as done.',
                  ],
                },
          reasons:
            cleanBacked && !request.question.includes("release")
              ? [
                  "This check found the exact branch history on a remote host and flagged no local losses or current blockers.",
                ]
              : unverified || cleanBacked
                ? []
                : [
                    "Removing the folder risks checkout-only files or notes. Keeping the branch does not save them.",
                    "Deleting the branch also risks notes attached to it in the main checkout.",
                    "A session and a pull request are still active.",
                  ],
          nextStep: unverified
            ? "Recheck which independent ref, if any, contains this exact branch tip. Keep the local branch if its history is not verified elsewhere."
            : cleanBacked
              ? request.question.includes("release")
                ? "Compare the recorded delivery with what you meant to finish. A Git copy does not establish that the work is finished."
                : "If the work is finished, use the normal confirmation to check removal again. Delete the branch only if you intend to give up that local ref."
              : "Save checkout-only files and notes before removing the folder. Keep the local branch if you need its branch notes or unverified history.",
          missingEvidence: cleanBacked
            ? []
            : [
                unverified
                  ? "The exact branch history wasn't verified on a remote host."
                  : "The archive remote was unreachable at the last check.",
              ],
        })}
        removal={(_report, disabled) => (
          <Button variant="destructive" disabled={disabled}>
            Remove worktree…
          </Button>
        )}
      />
    </div>
  );
}

const meta = {
  id: "worktree-cleanup-report",
  title: "App/Worktree/Cleanup report",
  component: ReportStory,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ReportStory>;
export default meta;

type Story = StoryObj<typeof meta>;
export const Desktop: Story = {};
export const Mobile: Story = {
  args: { narrow: true },
  parameters: { viewport: { defaultViewport: "mobile1" } },
};
export const CleanUnverified: Story = { args: { unverified: true } };
export const CleanUnverifiedMobile: Story = {
  args: { unverified: true, narrow: true },
  parameters: { viewport: { defaultViewport: "mobile1" } },
};
export const CleanBacked: Story = { args: { cleanBacked: true } };
export const CleanBackedMobile: Story = {
  args: { cleanBacked: true, narrow: true },
  parameters: { viewport: { defaultViewport: "mobile1" } },
};
export const FailedRefresh: Story = { args: { stale: true } };
