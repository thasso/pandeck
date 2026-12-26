import { duration, record } from "./protocol.ts";

export const QUOTA_CAPTURE_BYTES = 1024 * 1024;

type Bucket = {
  id: string;
  window: string;
  usedPercent: number;
  resetAt: string | null;
};
type Group = { name: string; buckets: Bucket[] };
type Quota = { profileKey: string; observedAt: string } & (
  { kind: "available"; groups: Group[] } | { kind: "unavailable" }
);

function label(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-z\d][a-z\d ._-]{0,127}$/i.test(value)
  );
}

function resetAt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(
    value,
  );
  if (!match) return null;
  const iso = `${match[1]}.${(match[2] ?? "").padEnd(3, "0").slice(0, 3)}Z`;
  const date = new Date(iso);
  // Date alone accepts rollover dates, e.g. February 30.
  return Number.isFinite(date.getTime()) && date.toISOString() === iso
    ? iso
    : null;
}

function parse(stdout: Buffer): Group[] {
  let response: Record<string, unknown> | undefined;
  try {
    response = record(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout)),
    );
  } catch {
    throw new Error("Malformed Antigravity quota response.");
  }
  if (typeof response?.status === "string" && response.status !== "SUCCESS") {
    throw new Error("Antigravity quota command failed.");
  }
  const command = record(response?.command);
  const groups = record(command?.data)?.groups;
  if (
    response?.status !== "SUCCESS" ||
    command?.name !== "usage" ||
    !Array.isArray(groups)
  )
    return [];
  const projected: Group[] = [];
  for (const raw of groups) {
    const group = record(raw);
    if (!label(group?.name) || !Array.isArray(group.buckets)) continue;
    const buckets: Bucket[] = [];
    for (const entry of group.buckets) {
      const bucket = record(entry);
      if (!bucket) continue;
      const { id, window, remaining_fraction: remaining } = bucket;
      if (
        !label(id) ||
        !label(window) ||
        typeof remaining !== "number" ||
        !Number.isFinite(remaining) ||
        remaining < 0 ||
        remaining > 1
      )
        continue;
      buckets.push({
        id,
        window,
        usedPercent: 100 * (1 - remaining),
        resetAt: resetAt(bucket.reset_time),
      });
    }
    if (buckets.length) projected.push({ name: group.name, buckets });
  }
  return projected;
}

/** The trusted executor must bound both pipes and settle only after process exit. */
export async function readQuota(
  profileKey: string,
  exec: (limits: {
    signal: AbortSignal;
    timeoutMs: number;
    maxOutputBytes: number;
  }) => Promise<{ stdout: Buffer; exitCode: number | null }>,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Quota> {
  const timeoutMs = duration(options?.timeoutMs, 20_000);
  const caller = options?.signal;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  function failed(): Error {
    if (caller?.aborted)
      return new Error("Antigravity quota read was aborted.");
    if (deadline.aborted) return new Error("Antigravity quota read timed out.");
    return new Error("Antigravity quota command failed.");
  }
  if (signal.aborted) throw failed();
  let result: Awaited<ReturnType<typeof exec>>;
  try {
    result = await exec({
      signal,
      timeoutMs,
      maxOutputBytes: QUOTA_CAPTURE_BYTES,
    });
  } catch {
    throw failed();
  }
  if (
    signal.aborted ||
    result.exitCode !== 0 ||
    !Buffer.isBuffer(result.stdout) ||
    result.stdout.length > QUOTA_CAPTURE_BYTES
  ) {
    throw failed();
  }
  const groups = parse(result.stdout);
  const observedAt = new Date().toISOString();
  return groups.length
    ? { profileKey, observedAt, kind: "available", groups }
    : { profileKey, observedAt, kind: "unavailable" };
}
