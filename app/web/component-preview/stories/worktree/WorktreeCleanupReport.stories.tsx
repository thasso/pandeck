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
}: {
  narrow?: boolean;
  stale?: boolean;
  unverified?: boolean;
}) {
  const noop = () => {};
  const fixture = {
    ...(unverified ? cleanUnverifiedFixture : cleanupReportFixture),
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
        advisory={unverified ? "Needs inspection" : "Blocked"}
        onReload={noop}
        navigate={noop}
        onAssess={async (worktreeId, request) => ({
          worktreeId,
          evidenceId: request.evidenceId,
          recommendation: unverified ? "investigate" : "keep",
          reasons: unverified
            ? []
            : [
                "Removing the folder risks checkout-only files or notes. Keeping the branch does not save them.",
                "Deleting the branch also risks notes attached to it in the main checkout.",
                "A session and a pull request are still active.",
              ],
          nextStep: unverified
            ? "Check which independent ref, if any, contains this branch tip. Keep the local branch if its history is not verified elsewhere."
            : "Save checkout-only files and notes before removing the folder. Keep the local branch if you need its branch notes or unverified history.",
          missingEvidence: [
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
export const FailedRefresh: Story = { args: { stale: true } };
