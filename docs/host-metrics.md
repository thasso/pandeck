# Host metrics

The desktop header shows the load of the machine the Pandeck **server** runs on:
CPU, memory, network and disk, as four micro bars beside the server's short
hostname. The browser never measures anything itself. It shows whatever the
server it is connected to reports, so:

- the desktop app attached to a remote devbox shows the devbox;
- Pandeck running locally on a Mac shows the Mac.

The hostname is on the bar and in the tooltip for that reason.

## Delivery

`hostMetrics` is a `BroadcastTopic`. The header widget holds it while it is
drawn: wide layout, Settings → Appearance → "Show server load in the header" on,
and the tab visible (`usePageVisible`). A background tab releases it.

- **Subscribe** answers `hostMetricsSnapshot`: the host (`hostname`, platform,
  OS line, whether cgroup limits apply), `supported`, the sampling interval and
  the retained samples, oldest first.
- **Each sample** is broadcast as `hostMetricsSample` to every holder.
- **Unsubscribe** or a closed socket releases the holder.

The web client does NOT put these messages through the `useAssistant` reducer. A
sample every few seconds would re-render the whole app tree; the socket effect
routes both messages to `lib/hostMetricsStore.ts`, a small external store that
only `HeaderHostMetrics` reads (`useSyncExternalStore`). This is the same
pattern as `appNotification`: telemetry, not domain state.

## Sampler

`app/server/src/hostMetrics/sampler.ts` runs one loop for the whole server:

- It runs **only while at least one connection holds the topic**. The first
  subscribe starts it, the last release stops it, and a stopped loop holds no
  timer and reads nothing.
- On start it takes one priming read to seed the counters (CPU, NET and disk
  busy are rates between two reads), then samples 1 s later and every 3 s after
  that. Reads never overlap.
- A ring of 100 samples (≈5 minutes) feeds the tooltip's sparklines. It survives
  a stop, so a page reload keeps its history. Samples older than the ring's span
  are dropped when the loop starts again.
- Every metric is read independently. One that fails is `null` in that sample
  and is logged once. The client hides its bar rather than drawing a 0.
- Platforms other than Linux and macOS answer `supported: false` and draw
  nothing.

## Linux source

`linuxSource.ts` reads files only and never starts a process:

| Metric | Source                                                                                                                                                                                                                        |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU    | aggregate `cpu` line of `/proc/stat`; busy = 1 − Δ(idle + iowait) / Δtotal. Load from `os.loadavg()`                                                                                                                          |
| MEM    | `/proc/meminfo`: used = MemTotal − MemAvailable; swap = SwapTotal − SwapFree                                                                                                                                                  |
| NET    | `/proc/net/dev`, rx/tx bytes summed over physical interfaces. Skips `lo`, `docker*`, `veth*`, `br-*`, `virbr*`, CNI bridges and tunnels (`tailscale*`, `wg*`, `wt*`, `tun*`, `zt*`), whose traffic the uplink already carried |
| DISK   | `fs.statfs('/')` for space (`df`'s used / (used + available)); busy % from the `io_ticks` delta in `/proc/diskstats` for the device whose major:minor is `/`'s `st_dev`                                                       |

Inside a limited container (`/sys/fs/cgroup/cpu.max` or `memory.max` set at the
cgroup root), CPU and memory are the container's: CPU from `cpu.stat`
`usage_usec` against the `cpu.max` quota, memory as `memory.current` −
`inactive_file` against `memory.max`. A host's root cgroup has neither file, so
a systemd service on a normal host reads `/proc`. Disk busy is unknown when `/`
sits on an overlay or other device absent from `/proc/diskstats`.

## macOS source

`darwinSource.ts`. CPU and disk are pure Node. Memory and network run three
short-lived children per sample through the spawn broker (`execFile`, no shell,
`LC_ALL=C`, 2 s timeout, `docs/child-processes.md`). This happens only while a
client is subscribed.

| Metric | Source                                                                                                                                                                                                                                                     |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU    | per-core time deltas from `os.cpus()`                                                                                                                                                                                                                      |
| MEM    | `vm_stat`: used = (anonymous − purgeable) + wired + compressor-occupied pages, the Activity Monitor reading. `sysctl -n kern.memorystatus_vm_pressure_level vm.swapusage` for pressure (1/2/4 → normal/warn/critical) and swap. Total from `os.totalmem()` |
| NET    | `netstat -ibn`: `Ibytes`/`Obytes` of each `en*` interface's `<Link#>` row, columns located from the header counting from the end (the Address column can be blank)                                                                                         |
| DISK   | `fs.statfs('/System/Volumes/Data')`; `/` is the sealed system volume. No I/O busy                                                                                                                                                                          |

Never `os.freemem()`: it counts only completely unused pages, so a healthy Mac
reads ~95% full. A long-lived helper that streams these counters is a possible
follow-up.

The macOS parsers are covered by fixture tests in `hostMetrics/parsers.test.ts`
and `sources.test.ts`. They cannot run on a Linux CI host, so a change to them
needs a check on a real Mac.

## What the header shows

- Bars: CPU over MEM, NET over DSK, the same 4 px track and fill as the usage
  meters. The colour follows `hostMetricLevel`: neutral (`primary`) below 80%,
  amber from 80%, red from 95%. On macOS a `warn`/`critical` memory pressure
  raises MEM's colour but never lowers it.
- NET has no capacity. Its bar is total throughput against the busiest sample in
  the retained history, floored at 10 MB/s, and it is never coloured: being at
  its own recent peak is no warning.
- A metric that is `null` keeps its slot but draws no track. Until the first
  sample, the bars shimmer.
- When no sample has arrived for three intervals (a dropped socket), the bars
  dim.
- Tooltip: full hostname, OS line, and per metric the exact values plus a
  sparkline over the ring's span: CPU % with load and cores; MEM used/total GB
  with swap and macOS pressure; NET ↓/↑ rates and the scale peak; DISK
  used/total GB of its mount with I/O busy.
