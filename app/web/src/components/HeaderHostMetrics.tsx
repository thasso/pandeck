import { useMemo, useSyncExternalStore, type ComponentType } from "react";
import {
  ArrowDownUp,
  Cpu,
  HardDrive,
  MemoryStick,
  Server,
  type LucideProps,
} from "lucide-react";
import {
  hostMemPct,
  hostMetricLevel,
  hostNetScale,
  hostNetTotal,
  type HostMetricLevel,
  type HostMetricsSample,
} from "@assistant/shared/hostMetrics";
import { useNow } from "../hooks/useNow.ts";
import {
  diskSegments,
  formatGb,
  formatGbPair,
  formatRate,
  hostMetricReadings,
  sparklineSegments,
  type HostDiskBarMode,
  type HostDiskSegment,
  type HostMetricReading,
} from "../lib/hostMetricsDisplay.ts";
import {
  HOST_METRICS_CAPACITY,
  hostMetricsState,
  subscribeHostMetrics,
  type HostMetricsState,
} from "../lib/hostMetricsStore.ts";
import { Skeleton } from "./common/load.tsx";
import { Button } from "./ui/button.tsx";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "./ui/hover-card.tsx";

/** Missed this many samples in a row and the bars dim as stale. */
const STALE_AFTER_SAMPLES = 3;

type Icon = ComponentType<LucideProps>;

/**
 * @component HeaderHostMetrics
 * @purpose The desktop header's load meters for the machine the Pandeck
 * SERVER runs on: CPU, memory, network and disk, each a tiny icon and a micro
 * bar. Hovering or focusing shows the server's hostname and OS, exact values
 * and a five-minute sparkline per metric and per disk.
 * @useWhen Only in `Topbar`, next to `HeaderUsageMeters`.
 * @avoidWhen Anything needing history beyond the server's five-minute ring.
 * @intent Same bar, colour and hover language as the usage meters, so the two
 * read as one strip. A metric the server cannot read has no bar at all, never
 * an empty 0. The hostname lives in the card, which is where the desktop app
 * attached to a remote box says whose numbers these are. The disk bar shows
 * the fullest disk or one segment per disk (Settings → Appearance). Samples
 * arrive through `lib/hostMetricsStore.ts`, so only this widget redraws every
 * few seconds (`docs/host-metrics.md`).
 * @related Topbar, HeaderUsageMeters, lib/hostMetricsDisplay.
 */
export function HeaderHostMetrics({
  diskBar = "fullest",
}: {
  diskBar?: HostDiskBarMode;
}) {
  const state = useSyncExternalStore(
    subscribeHostMetrics,
    hostMetricsState,
    hostMetricsState,
  );
  // Only for staleness when samples stop (a dropped socket): a live stream
  // re-renders on every sample anyway.
  const now = useNow(5_000);
  const samples = state?.samples;
  const netScale = useMemo(() => hostNetScale(samples ?? []), [samples]);
  if (state && !state.supported) return null;
  const latest = samples?.at(-1);
  const readings = hostMetricReadings(latest, netScale);
  const segments =
    diskBar === "segments" && latest ? diskSegments(latest.disks) : null;
  const pending = !latest;
  const stale =
    !!state &&
    !!latest &&
    now - state.receivedAt > STALE_AFTER_SAMPLES * state.intervalMs;

  return (
    <HoverCard>
      <HoverCardTrigger
        delay={250}
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={summaryLabel(state, latest, stale)}
            // Like the usage meters: no hover fill, the card is the feedback.
            className="h-7 shrink-0 gap-2 px-2 hover:bg-transparent dark:hover:bg-transparent"
          />
        }
      >
        <Meter
          icon={Cpu}
          reading={readings.cpu}
          pending={pending}
          stale={stale}
        />
        <Meter
          icon={MemoryStick}
          reading={readings.mem}
          pending={pending}
          stale={stale}
        />
        <Meter
          icon={ArrowDownUp}
          reading={readings.net}
          pending={pending}
          stale={stale}
        />
        {segments && segments.length > 1 ? (
          <SegmentedMeter segments={segments} stale={stale} />
        ) : (
          <Meter
            icon={HardDrive}
            reading={readings.disk}
            pending={pending}
            stale={stale}
          />
        )}
      </HoverCardTrigger>
      <HoverCardContent
        align="end"
        alignOffset={0}
        sideOffset={8}
        className="w-80"
      >
        {state ? (
          <HostDetails
            state={state}
            netScale={netScale}
            stale={stale}
            now={now}
          />
        ) : (
          <span className="text-xs text-muted-foreground">
            Waiting for the server…
          </span>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

function levelFill(level: HostMetricLevel): string {
  if (level === "critical") return "bg-destructive";
  if (level === "warn") return "bg-warning";
  return "bg-primary";
}

function levelStroke(level: HostMetricLevel): string {
  if (level === "critical") return "stroke-destructive";
  if (level === "warn") return "stroke-warning";
  return "stroke-primary";
}

/** One metric: its icon and a micro bar. Unreadable metrics are not drawn. */
function Meter({
  icon: MetricIcon,
  reading,
  pending,
  stale,
}: {
  icon: Icon;
  reading: HostMetricReading | null;
  pending: boolean;
  stale: boolean;
}) {
  if (!reading && !pending) return null;
  return (
    <span className="flex items-center gap-1">
      <MetricIcon
        size={12}
        aria-hidden
        className="shrink-0 text-muted-foreground"
      />
      <span className="block h-1 w-8 overflow-hidden rounded-full bg-border">
        {reading ? (
          <Fill reading={reading} stale={stale} />
        ) : (
          <Skeleton as="span" className="block h-full w-full rounded-full" />
        )}
      </span>
    </span>
  );
}

function Fill({
  reading,
  stale,
}: {
  reading: HostMetricReading;
  stale: boolean;
}) {
  return (
    <span
      className={`block h-full rounded-full ${levelFill(reading.level)} ${stale ? "opacity-50" : ""}`}
      style={{ width: `${reading.pct}%` }}
    />
  );
}

/** The disk bar split per disk; each segment fills and colours on its own. */
function SegmentedMeter({
  segments,
  stale,
}: {
  segments: readonly HostDiskSegment[];
  stale: boolean;
}) {
  return (
    <span className="flex items-center gap-1">
      <HardDrive
        size={12}
        aria-hidden
        className="shrink-0 text-muted-foreground"
      />
      <span className="flex w-12 gap-0.5">
        {segments.map((segment) => (
          <span
            key={segment.label}
            className="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-border"
          >
            <Fill reading={segment} stale={stale} />
          </span>
        ))}
      </span>
    </span>
  );
}

interface DetailRow {
  key: string;
  label: string;
  icon: Icon;
  value: string;
  detail: string;
  level: HostMetricLevel;
  /** Sparkline series: the value per sample and the scale it is drawn against. */
  series: {
    pick: (sample: HostMetricsSample) => number | null;
    muted?: boolean;
  }[];
  scale: number;
}

/** `/`, `bulk`, `Data`, `Backup`: what a disk's row is called. */
function diskName(path: string): string {
  return path === "/" ? "/" : (path.split("/").filter(Boolean).at(-1) ?? path);
}

function detailRows(latest: HostMetricsSample, netScale: number): DetailRow[] {
  const readings = hostMetricReadings(latest, netScale);
  const rows: DetailRow[] = [];
  const { cpu, mem, net, disks } = latest;
  if (cpu && readings.cpu)
    rows.push({
      key: "cpu",
      label: "CPU",
      icon: Cpu,
      value: `${Math.round(cpu.pct)}%`,
      detail: `${cpu.load1 !== null ? `load ${cpu.load1.toFixed(1)} / ` : ""}${formatCores(cpu.cores)}`,
      level: readings.cpu.level,
      series: [{ pick: (s) => s.cpu?.pct ?? null }],
      scale: 100,
    });
  if (mem && readings.mem) {
    const parts = [formatGbPair(mem.usedBytes, mem.totalBytes)];
    if (mem.swapUsedBytes !== null && mem.swapTotalBytes)
      parts.push(`swap ${formatGb(mem.swapUsedBytes)}`);
    if (mem.pressure) parts.push(`pressure ${mem.pressure}`);
    rows.push({
      key: "mem",
      label: "MEM",
      icon: MemoryStick,
      value: `${Math.round(readings.mem.pct)}%`,
      detail: parts.join(" · "),
      level: readings.mem.level,
      series: [{ pick: (s) => (s.mem ? hostMemPct(s.mem) : null) }],
      scale: 100,
    });
  }
  if (net)
    rows.push({
      key: "net",
      label: "NET",
      icon: ArrowDownUp,
      value: formatRate(hostNetTotal(net)),
      detail: `↓ ${formatRate(net.rxBytesPerSec)} ↑ ${formatRate(net.txBytesPerSec)} · peak ${formatRate(netScale)}`,
      level: "ok",
      series: [
        { pick: (s) => s.net?.rxBytesPerSec ?? null },
        { pick: (s) => s.net?.txBytesPerSec ?? null, muted: true },
      ],
      scale: netScale,
    });
  for (const disk of disks) {
    const name = diskName(disk.path);
    // Sizes first: a long mount path truncates at the end, not the numbers.
    const where = name === disk.path ? "" : ` · ${disk.path}`;
    rows.push({
      key: `disk:${disk.id}`,
      label: name,
      icon: HardDrive,
      value: `${Math.round(disk.pct)}%`,
      detail: `${formatGbPair(disk.usedBytes, disk.totalBytes)}${disk.busyPct !== null ? ` · I/O busy ${Math.round(disk.busyPct)}%` : ""}${where}`,
      level: hostMetricLevel(disk.pct),
      series: [
        { pick: (s) => s.disks.find((d) => d.id === disk.id)?.pct ?? null },
      ],
      scale: 100,
    });
  }
  return rows;
}

function HostDetails({
  state,
  netScale,
  stale,
  now,
}: {
  state: HostMetricsState;
  netScale: number;
  stale: boolean;
  now: number;
}) {
  const latest = state.samples.at(-1);
  const spanMs = HOST_METRICS_CAPACITY * state.intervalMs;
  const rows = latest ? detailRows(latest, netScale) : [];
  return (
    <div className="flex flex-col gap-2.5">
      <span className="flex min-w-0 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <Server size={14} className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium">
            {state.host.hostname}
          </span>
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {state.host.osLabel}
          {state.host.container ? " · container limits" : ""}
        </span>
      </span>
      {rows.length === 0 ? (
        <span className="text-xs text-muted-foreground">
          {latest ? "No metric is readable on this server." : "Sampling…"}
        </span>
      ) : (
        <span className="flex flex-col gap-2 text-xs tabular-nums">
          {/* Every row, CPU to the last disk, is the same grid: a fixed icon
              column, then a body whose first line is label | sparkline |
              value (fixed label and value widths, so the sparklines and
              numbers line up) and whose second line is the detail, starting
              under the label. Long names truncate; nothing shifts a column. */}
          {rows.map((row) => (
            <span key={row.key} className="flex items-start gap-1.5">
              <span className="flex h-4 w-3 shrink-0 items-center text-muted-foreground">
                <row.icon size={12} aria-hidden />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex h-4 items-center gap-2">
                  <span
                    className="w-12 shrink-0 truncate text-muted-foreground"
                    title={row.label}
                  >
                    {row.label}
                  </span>
                  <Sparkline
                    samples={state.samples}
                    series={row.series}
                    scale={row.scale}
                    spanMs={spanMs}
                    level={row.level}
                  />
                  <span
                    className={`w-16 shrink-0 truncate text-right font-medium ${valueTone(row.level)}`}
                  >
                    {row.value}
                  </span>
                </span>
                <span
                  className="truncate text-muted-foreground"
                  title={row.detail}
                >
                  {row.detail}
                </span>
              </span>
            </span>
          ))}
        </span>
      )}
      <span className="text-xs text-muted-foreground">
        {stale
          ? `No update for ${Math.round((now - state.receivedAt) / 1000)} s.`
          : `Last ${Math.round(spanMs / 60_000)} minutes, every ${Math.round(state.intervalMs / 1000)} s.`}
      </span>
    </div>
  );
}

/** A value at a warning level reads in its colour too, not only its line. */
function valueTone(level: HostMetricLevel): string {
  if (level === "critical") return "text-destructive";
  if (level === "warn") return "text-warning";
  return "";
}

function Sparkline({
  samples,
  series,
  scale,
  spanMs,
  level,
}: {
  samples: readonly HostMetricsSample[];
  series: DetailRow["series"];
  scale: number;
  spanMs: number;
  level: HostMetricLevel;
}) {
  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-hidden
      className="h-4 min-w-0 flex-1"
    >
      {/* The window's floor, so a short history reads as recent, not full. */}
      <line
        x1={0}
        y1={100}
        x2={100}
        y2={100}
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
        className="stroke-border"
      />
      {series.flatMap(({ pick, muted }, index) =>
        sparklineSegments(samples, pick, scale, spanMs).map((points, part) => (
          <polyline
            key={`${index}-${part}`}
            points={points}
            fill="none"
            strokeWidth={1.5}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            className={muted ? "stroke-muted-foreground" : levelStroke(level)}
          />
        )),
      )}
    </svg>
  );
}

function formatCores(cores: number): string {
  const rounded = Number.isInteger(cores) ? cores : Number(cores.toFixed(1));
  return `${rounded} ${rounded === 1 ? "core" : "cores"}`;
}

/** The trigger's accessible name: the bars draw no text. */
function summaryLabel(
  state: HostMetricsState | null,
  latest: HostMetricsSample | undefined,
  stale: boolean,
): string {
  const parts: string[] = [];
  if (latest?.cpu) parts.push(`CPU ${Math.round(latest.cpu.pct)}%`);
  const memPct = latest?.mem ? hostMemPct(latest.mem) : null;
  if (memPct !== null) parts.push(`memory ${Math.round(memPct)}%`);
  if (latest?.net)
    parts.push(`network ${formatRate(hostNetTotal(latest.net))}`);
  for (const disk of latest?.disks ?? [])
    parts.push(`disk ${disk.path} ${Math.round(disk.pct)}%`);
  const where = state ? ` on ${state.host.hostname}` : "";
  if (parts.length === 0) return `Server load${where}: waiting for samples.`;
  return `Server load${where}${stale ? " (stale)" : ""}: ${parts.join(", ")}.`;
}
