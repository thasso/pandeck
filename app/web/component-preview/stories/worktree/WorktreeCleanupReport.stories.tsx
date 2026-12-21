import type { Meta, StoryObj } from "@storybook/react-vite";
import { cleanupReportFixture } from "../../fixtures/worktreeCleanupReport.ts";
import { WorktreeCleanupReportPage } from "../../../src/components/worktree/WorktreeCleanupReportPage.tsx";
import { failed, ready } from "../../../src/lib/loadState.ts";
import { Button } from "../../../src/components/ui/button.tsx";

function ReportStory({
  narrow = false,
  stale = false,
}: {
  narrow?: boolean;
  stale?: boolean;
}) {
  const noop = () => {};
  return (
    <div
      className="mx-auto h-screen w-full bg-background"
      style={{ maxWidth: narrow ? 390 : 1120 }}
    >
      <WorktreeCleanupReportPage
        worktreeId={cleanupReportFixture.worktreeId}
        back={narrow ? { label: "Pull Requests", onClick: noop } : undefined}
        state={
          stale
            ? failed(
                "The Worker did not answer this check.",
                cleanupReportFixture,
              )
            : ready(cleanupReportFixture)
        }
        advisory="Blocked"
        onReload={noop}
        navigate={noop}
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
export const FailedRefresh: Story = { args: { stale: true } };
