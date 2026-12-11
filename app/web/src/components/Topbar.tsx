import { useSyncExternalStore } from "react";
import type { AccountLoginAlert, GatewayStatusState } from "@assistant/shared";
import type { UsageIndicator } from "@assistant/shared/usage";
import {
  ArrowLeft,
  ArrowRight,
  Moon,
  PanelLeft,
  PanelRight,
  Sun,
} from "lucide-react";
import type { Prefs } from "../hooks/usePrefs.ts";
import {
  canGoBack,
  canGoForward,
  historyNavVersion,
  subscribeHistoryNav,
} from "../lib/historyNav.ts";
import type { AppReloadState } from "../lib/appStatus.ts";
import { usesOverlayTitlebar } from "../lib/nativeShell.ts";
import { AppHeaderBar } from "./AppHeaderBar.tsx";
import { AppStatus } from "./AppStatus.tsx";
import { HeaderHostMetrics } from "./HeaderHostMetrics.tsx";
import {
  HeaderUsageMeters,
  type HeaderUsageAccount,
} from "./HeaderUsageMeters.tsx";
import { UnreadDot } from "./UnreadDot.tsx";
import { IconButton } from "./common/IconButton.tsx";

/**
 * @component Topbar
 * @purpose WIDE-LAYOUT application Header Bar: the home of the two pane toggles.
 * @useWhen Composing the desktop shell. Small screens render NO app header at all.
 * @avoidWhen Adding page-, route-, session-, or workflow-specific actions; place those in the local page header, session header, composer, drawer, or docked panel instead. Navigation — sections AND the app-level actions — lives in the left sidebar's primary navigation bar.
 * @intent What is left of the app header after everything found a better home: the
 * app-level actions (Personal Assistant, New Session, Usage) became configurable
 * slots in the sidebar's navigation bar, and the phone has no header at all — its
 * navigation is the browser screen plus the object dock's row. This bar survives on
 * wide layouts only because the sidebar and inspector toggles need somewhere to
 * live, and a closed sidebar cannot host the control that reopens it. The toggles
 * are a matching `PanelLeft`/`PanelRight` pair — one control shape for "show/hide a
 * panel" — rather than bracketing the bar, which read as two unrelated controls,
 * and they use the same muted icon style as everything else: accent coloring made
 * them look permanently activated. Topbar stays route-unaware.
 * The history arrows lead the bar for the same reason the toggles trail it: they
 * are WINDOW chrome, not page content, and every window that has ever had them
 * puts them in the top-left. They are the one navigation control in the app that
 * retraces steps rather than addressing a place, which is why they are here and
 * not in the sidebar's nav bar — and why they are the one thing allowed to call
 * `history.back()`, unlike the surfaces' own Back (see `src/CLAUDE.md`).
 * In the native shell this bar IS the window's title bar rather than a row under
 * one (macOS draws its window controls over the page), so it drags the window and
 * keeps its leading edge clear of them. That is why the shell costs no extra
 * chrome height: there was already a bar here, and it absorbed the job.
 * Subscription usage meters sit between the status slot and the theme switch
 * (`HeaderUsageMeters`): app-wide like everything else here, and quiet enough
 * to stay on screen — they never add height and fold to rings when narrow.
 * The server's host metrics follow them (`HeaderHostMetrics`) in the same
 * language: the load of the machine Pandeck runs on, which in the desktop app
 * may be a remote box.
 * @related AppHeaderBar, Sidebar, shell/PrimaryNav, lib/nativeShell,
 * HeaderUsageMeters, HeaderHostMetrics.
 */
interface Props {
  prefs: Prefs;
  updatePrefs: (patch: Partial<Prefs>) => void;
  /** Whether the left sidebar is currently open. Drives the indicator dot. */
  sidebarOpen: boolean;
  /** Whether the right inspector panel is open. Drives the indicator dot. */
  inspectorOpen: boolean;
  /** Toggle the left sidebar panel. */
  onToggleSidebar: () => void;
  /** Toggle the right inspector panel. */
  onToggleInspector: () => void;
  /** App status slot state; this bar is its wide-layout placement. */
  connected: boolean;
  reloading: AppReloadState | null | undefined;
  hydrationSource: "empty" | "cache" | "live";
  accountLoginAlerts?: AccountLoginAlert[] | undefined;
  gatewayStatus?: GatewayStatusState | undefined;
  onNavigate?: ((path: string) => void) | undefined;
  /**
   * The usage meters' accounts and the `usage` snapshot; absent when the
   * preference is off or no subscription account is enabled.
   */
  usage?:
    | {
        accounts: readonly HeaderUsageAccount[];
        indicators: readonly UsageIndicator[] | null;
      }
    | undefined;
  /** Draw the server's host metrics; the caller holds their topic meanwhile. */
  hostMetrics?: boolean;
}

/** Shared shape of every header action: a muted icon button. */
export function Topbar({
  prefs,
  updatePrefs,
  sidebarOpen,
  inspectorOpen,
  onToggleSidebar,
  onToggleInspector,
  connected,
  reloading,
  hydrationSource,
  accountLoginAlerts,
  gatewayStatus,
  onNavigate,
  usage,
  hostMetrics = false,
}: Props) {
  const dragRegion = usesOverlayTitlebar();
  // Read through an external store rather than state: the position changes from
  // outside React (a `popstate`, a push from the router) and several bars can be
  // mounted at once.
  useSyncExternalStore(subscribeHistoryNav, historyNavVersion);
  const backAvailable = canGoBack();
  const forwardAvailable = canGoForward();
  return (
    <AppHeaderBar dragRegion={dragRegion}>
      {/*
        RESERVES the native window controls' room in the shell
        (`--app-drag-inset-left`, 0px in a browser), as padding rather than a note
        in a doc, so anything at this edge starts clear of the traffic lights
        rather than underneath them.

        It is marked as a drag region too even though it is zero-width in a
        browser and never receives the pointer: the native handler tests the
        element the click HIT, not its ancestors, so any child that comes to
        cover the bar has to carry the attribute itself or that stretch of the
        bar stops dragging. The buttons deliberately do NOT carry it — a marked
        control drags the window instead of being pressed.
      */}
      <div
        data-tauri-drag-region={dragRegion || undefined}
        className="flex shrink-0 items-center gap-0.5 pl-[var(--app-drag-inset-left,0px)]"
      >
        <IconButton
          label="Back"
          tooltipSide="bottom"
          onClick={() => window.history.back()}
          disabled={!backAvailable}
        >
          <ArrowLeft />
        </IconButton>
        <IconButton
          label="Forward"
          tooltipSide="bottom"
          onClick={() => window.history.forward()}
          disabled={!forwardAvailable}
        >
          <ArrowRight />
        </IconButton>
      </div>

      {/* The app status slot (`docs/messaging.md`): app-wide lifecycle state
          only, centred in the space the bar already had spare. It replaces the
          plain spacer rather than adding height, which is the reason this
          placement exists — a banner would push every pane down on each blip.
          Two equal flexible stretches flank it, so it stays centred while the
          right-hand one hosts the usage meters. */}
      <div
        data-tauri-drag-region={dragRegion || undefined}
        className="min-w-0 flex-1 self-stretch"
      />
      <div
        data-tauri-drag-region={dragRegion || undefined}
        className="flex min-w-0 items-center justify-center"
      >
        <AppStatus
          connected={connected}
          reloading={reloading}
          hydrationSource={hydrationSource}
          accountLoginAlerts={accountLoginAlerts}
          gatewayStatus={gatewayStatus}
          onNavigate={onNavigate}
          placement="bar"
        />
      </div>
      {usage ? (
        <HeaderUsageMeters
          accounts={usage.accounts}
          indicators={usage.indicators}
          onOpenUsage={() => onNavigate?.("/usage")}
          dragRegion={dragRegion}
        />
      ) : (
        <div
          data-tauri-drag-region={dragRegion || undefined}
          className="min-w-0 flex-1 self-stretch"
        />
      )}
      {hostMetrics ? <HeaderHostMetrics diskBar={prefs.headerDiskBar} /> : null}

      <IconButton
        label="Toggle theme"
        tooltipSide="bottom"
        onClick={() =>
          updatePrefs({ theme: prefs.theme === "dark" ? "light" : "dark" })
        }
      >
        {prefs.theme === "dark" ? <Sun /> : <Moon />}
      </IconButton>

      {/* One pair, so they sit tighter than a lone action would. */}
      <div className="flex items-center gap-0.5">
        <IconButton
          label="Toggle sidebar"
          tooltipSide="bottom"
          onClick={onToggleSidebar}
          className="relative"
        >
          <PanelLeft />
          {sidebarOpen && <UnreadDot title="Sidebar open" />}
        </IconButton>
        <IconButton
          label="Toggle inspector"
          tooltipSide="bottom"
          onClick={onToggleInspector}
          className="relative"
        >
          <PanelRight />
          {inspectorOpen && <UnreadDot title="Inspector open" />}
        </IconButton>
      </div>
    </AppHeaderBar>
  );
}
