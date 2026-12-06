import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { Topbar } from "../../../src/components/Topbar.tsx";
import { AppStatus } from "../../../src/components/AppStatus.tsx";
import { ToastViewport } from "../../../src/components/ToastViewport.tsx";
import { dismissToast, showToast } from "../../../src/lib/toast.ts";
import type { AppReloadState } from "../../../src/lib/appStatus.ts";
import type { UsageIndicator } from "@assistant/shared/usage";
import { shellPrefs } from "../../fixtures/shell.ts";
import type { HeaderUsageAccount } from "../../../src/components/HeaderUsageMeters.tsx";

interface AppChromeStoryProps {
  /** What the app-wide status slot says. */
  status: "live" | "restart-queued" | "restarting" | "reconnecting";
  /** Raise a toast of this tone on mount. */
  toast: "none" | "default" | "success" | "error";
  /** Which subscription accounts the header meters, and in what state. */
  usage?: "none" | UsageScenario;
}

const HOUR = 3_600_000;

type UsageScenario = "single" | "several" | "stale" | "loading";

/** Usage windows for the header meters, relative to the story's load time. */
function usageIndicator(
  profileId: string,
  provider: HeaderUsageAccount["provider"],
  shortPct: number | null,
  longPct: number | null,
  ageMinutes = 2,
): UsageIndicator {
  const now = Date.now();
  return {
    profileId,
    provider,
    refreshing: false,
    fetchedAt: now - ageMinutes * 60_000,
    limitsAvailable: true,
    short:
      shortPct === null
        ? null
        : {
            usedPct: shortPct,
            resetsAt: new Date(now + 2 * HOUR).toISOString(),
          },
    long:
      longPct === null
        ? null
        : {
            usedPct: longPct,
            resetsAt: new Date(now + 60 * HOUR).toISOString(),
          },
  };
}

const SEVERAL_ACCOUNTS: HeaderUsageAccount[] = [
  { id: "claude", name: "Default", provider: "claude" },
  { id: "claude-private", name: "Private account", provider: "claude" },
  { id: "codex", name: "Work", provider: "openai-codex" },
];

const USAGE_ACCOUNTS: Record<
  UsageScenario,
  { accounts: HeaderUsageAccount[]; indicators: UsageIndicator[] | null }
> = {
  single: {
    accounts: [{ id: "claude", name: "Default", provider: "claude" }],
    indicators: [usageIndicator("claude", "claude", 34, 58)],
  },
  several: {
    accounts: SEVERAL_ACCOUNTS,
    indicators: [
      usageIndicator("claude", "claude", 34, 58),
      usageIndicator("claude-private", "claude", 92, 76),
      usageIndicator("codex", "openai-codex", 8, 21),
    ],
  },
  // The Claude default's last read is 20 minutes old: dimmed, not hidden.
  stale: {
    accounts: SEVERAL_ACCOUNTS,
    indicators: [
      usageIndicator("claude", "claude", 34, 58, 20),
      usageIndicator("claude-private", "claude", 92, 76),
      usageIndicator("codex", "openai-codex", 8, 21),
    ],
  },
  // The `usage` topic snapshot has not landed yet.
  loading: { accounts: SEVERAL_ACCOUNTS, indicators: null },
};

const RELOADING: Record<AppChromeStoryProps["status"], AppReloadState | null> =
  {
    live: null,
    "restart-queued": { phase: "pending", runningCount: 2 },
    restarting: { phase: "reloading" },
    reconnecting: null,
  };

const TOAST_TEXT = {
  default: "Copied the session link",
  success: "Archived “Refine attention rows”",
  error: "Could not archive “Refine attention rows”: the server refused",
} as const;

/**
 * The desktop top bar with the app status slot centred in it, the phone's
 * floating placement of the same slot, and the toast viewport.
 */
function AppChromeStory({
  status,
  toast,
  usage = "none",
}: AppChromeStoryProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  useEffect(() => {
    if (toast === "none") return;
    // Held open (no dwell) so the toast stays on screen to be looked at.
    const id = showToast(TOAST_TEXT[toast], {
      tone: toast,
      durationMs: 0,
      ...(toast === "success"
        ? { action: { label: "Undo", onClick: () => {} } }
        : {}),
    });
    return () => dismissToast(id);
  }, [toast]);
  const connected = status !== "reconnecting";
  return (
    <div className="h-screen bg-background">
      <Topbar
        prefs={shellPrefs}
        updatePrefs={() => {}}
        sidebarOpen={sidebarOpen}
        inspectorOpen={inspectorOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onToggleInspector={() => setInspectorOpen((open) => !open)}
        connected={connected}
        reloading={RELOADING[status]}
        hydrationSource="live"
        usage={usage === "none" ? undefined : USAGE_ACCOUNTS[usage]}
      />
      <AppStatus
        connected={connected}
        reloading={RELOADING[status]}
        hydrationSource="live"
        placement="floating"
      />
      <ToastViewport />
    </div>
  );
}

const meta = {
  title: "App/Shell/App chrome",
  component: AppChromeStory,
  parameters: { layout: "fullscreen" },
  args: { status: "restart-queued", toast: "success" },
  argTypes: {
    status: {
      control: "inline-radio",
      options: ["live", "restart-queued", "restarting", "reconnecting"],
    },
    toast: {
      control: "inline-radio",
      options: ["none", "default", "success", "error"],
    },
    usage: {
      control: "inline-radio",
      options: ["none", "single", "several", "stale", "loading"],
    },
  },
} satisfies Meta<typeof AppChromeStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RestartQueuedWithToast: Story = {};

export const RestartQueuedWithToastDark: Story = {
  globals: { theme: "dark" },
};

export const Restarting: Story = {
  args: { status: "restarting", toast: "none" },
};

/** An error below the desktop header, with one unambiguous close button. */
export const ErrorToast: Story = {
  args: { status: "live", toast: "error" },
};

/** The error stays below the phone status pill and clear of bottom controls. */
export const PhoneErrorToast: Story = {
  args: { status: "restart-queued", toast: "error" },
  globals: { viewport: { value: "paPhone", isRotated: false } },
};

export const PhoneErrorToastDark: Story = {
  ...PhoneErrorToast,
  globals: { theme: "dark", viewport: { value: "paPhone", isRotated: false } },
};

/** Appears after the reconnect grace period. */
export const Reconnecting: Story = {
  args: { status: "reconnecting", toast: "error" },
};

/** Subscription usage meters: initials only where a provider has several accounts. */
export const HeaderUsage: Story = {
  args: { status: "live", toast: "none", usage: "several" },
};

export const HeaderUsageDark: Story = {
  ...HeaderUsage,
  globals: { theme: "dark" },
};

export const HeaderUsageSingle: Story = {
  args: { status: "live", toast: "none", usage: "single" },
};

/** One account's last read is old (dimmed); one window runs high (red/amber). */
export const HeaderUsageStale: Story = {
  args: { status: "live", toast: "none", usage: "stale" },
};

/** No snapshot yet: every meter shimmers. */
export const HeaderUsageLoading: Story = {
  args: { status: "live", toast: "none", usage: "loading" },
};

/** Too narrow for the bars: each account folds to a double ring. */
export const HeaderUsageNarrow: Story = {
  args: { status: "restart-queued", toast: "none", usage: "several" },
  decorators: [
    (Story) => (
      <div style={{ width: 640 }}>
        <Story />
      </div>
    ),
  ],
};

export const PhoneStatus: Story = {
  args: { status: "restarting", toast: "default" },
  globals: { viewport: { value: "paPhone", isRotated: false } },
};

export const PhoneStatusDark: Story = {
  args: { status: "restarting", toast: "default" },
  globals: { theme: "dark", viewport: { value: "paPhone", isRotated: false } },
};
