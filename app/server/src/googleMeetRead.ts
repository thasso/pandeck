/**
 * The Google Meet read core (Task-1574): `google_meet_list_records` without
 * local state. `prepareMeetRecordsRead` checks and normalizes the input as
 * the local tool did before it read a token; `runMeetRecordsRead` reads with
 * an explicit context and returns the tool's payload.
 */
import {
  type GoogleReadContext,
  GoogleReadRefusal,
  googleGetJson,
} from "./googleApi.ts";
import {
  listMeetArtifactsForConferenceRecord,
  type MeetArtifact,
} from "./googleMeetArtifacts.ts";
import {
  formatLocalDateTime,
  localDayRange,
  normalizeRfc3339,
} from "./googleReadTime.ts";
import { findCalendarMatchesForMeet } from "./googleWorkspaceLinking.ts";

type MeetRecord = {
  name?: string;
  space?: string;
  startTime?: string;
  endTime?: string;
  expireTime?: string;
  [key: string]: unknown;
};

type MeetSpace = {
  name?: string;
  meetingUri?: string;
  meetingCode?: string;
  config?: unknown;
  [key: string]: unknown;
};

type MeetParticipant = {
  name?: string;
  signedinUser?: { user?: string; displayName?: string };
  anonymousUser?: { displayName?: string };
  phoneUser?: { displayName?: string };
  earliestStartTime?: string;
  latestEndTime?: string;
  participantSessions?: MeetParticipantSession[];
  [key: string]: unknown;
};

type MeetParticipantSession = {
  name?: string;
  startTime?: string;
  endTime?: string;
  [key: string]: unknown;
};

type MeetListPage<T> = {
  conferenceRecords?: T[];
  participants?: T[];
  participantSessions?: T[];
  nextPageToken?: string;
};

type DetailLevel = "compact" | "standard" | "full";

export type ListMeetRecordsParams = {
  date?: string;
  from?: string;
  to?: string;
  meetingCode?: string;
  participantFilter?: string;
  includeSpaceDetails?: boolean;
  includeParticipants?: boolean;
  includeParticipantSessions?: boolean;
  includeCalendarMatches?: boolean;
  includeArtifacts?: boolean;
  includeTranscriptEntries?: boolean;
  calendarId?: string;
  detailLevel?: DetailLevel;
  render?: boolean;
  maxRecords?: number;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export type MeetRecordsRead = ReturnType<typeof prepareMeetRecordsRead>;

/** The local tool's checks and defaults, before any credential is read. */
export function prepareMeetRecordsRead(
  params: ListMeetRecordsParams,
  timeZone: string,
) {
  const range = normalizeRange(params, timeZone);
  const maxRecords = clampMax(params.maxRecords);
  const detailLevel = normalizeDetailLevel(
    params.detailLevel,
    params.render === true ? "full" : "compact",
  );
  const participantRequested =
    params.participantFilter !== undefined || params.render === true;
  const includeSpaceDetails =
    params.includeSpaceDetails === true ||
    params.render === true ||
    params.meetingCode !== undefined;
  const includeParticipants =
    params.includeParticipants === true || participantRequested;
  const includeParticipantSessions =
    includeParticipants &&
    (params.includeParticipantSessions === true || participantRequested);
  const includeCalendarMatches =
    params.includeCalendarMatches === true || params.render === true;
  const includeArtifacts =
    params.render === true ||
    params.includeArtifacts === true ||
    detailLevel === "full";
  const includeTranscriptEntries = params.includeTranscriptEntries === true;
  const calendarId = params.calendarId?.trim() || "primary";
  return {
    params,
    range,
    maxRecords,
    detailLevel,
    includeSpaceDetails,
    includeParticipants,
    includeParticipantSessions,
    includeCalendarMatches,
    includeArtifacts,
    includeTranscriptEntries,
    calendarId,
  };
}

/** Reads the records and returns the tool's payload. */
export async function runMeetRecordsRead(
  read: MeetRecordsRead,
  ctx: GoogleReadContext,
) {
  const {
    params,
    range,
    maxRecords,
    detailLevel,
    includeSpaceDetails,
    includeParticipants,
    includeParticipantSessions,
    includeCalendarMatches,
    includeArtifacts,
    includeTranscriptEntries,
    calendarId,
  } = read;
  const filter = meetRecordsFilter(read);

  const records = await listConferenceRecords(filter, ctx, maxRecords);
  const enriched = [];
  const participantNeedle = params.participantFilter?.trim().toLowerCase();

  for (const record of records) {
    const space =
      (includeSpaceDetails || includeCalendarMatches) && record.space
        ? await googleGetJson<MeetSpace>(ctx, "meetSpace", record.space)
        : null;
    let participants: MeetParticipant[] = [];
    if (includeParticipants && record.name) {
      participants = await listAll<MeetParticipant>(
        `${record.name}/participants?pageSize=100`,
        "participants",
        ctx,
      );
      if (participantNeedle)
        participants = participants.filter((p) =>
          participantSearchText(p).includes(participantNeedle),
        );
      if (includeParticipantSessions) {
        for (const participant of participants) {
          if (participant.name) {
            participant.participantSessions =
              await listAll<MeetParticipantSession>(
                `${participant.name}/participantSessions?pageSize=100`,
                "participantSessions",
                ctx,
              );
          }
        }
      }
    }
    if (participantNeedle && participants.length === 0) continue;
    const calendarMatches = includeCalendarMatches
      ? await findCalendarMatchesForMeet({
          ctx,
          calendarId,
          meetingCode: space?.meetingCode,
          startTime: record.startTime,
          endTime: record.endTime,
          includeDescriptions: detailLevel !== "compact",
        })
      : [];
    const artifactResult = includeArtifacts
      ? await listMeetArtifactsForConferenceRecord({
          ctx,
          recordName: record.name,
          includeTranscriptEntries,
        })
      : { artifacts: [], errors: [] };
    enriched.push(
      meetRecordForDetail(
        normalizeRecord(
          record,
          space,
          participants,
          calendarMatches,
          artifactResult.artifacts,
          artifactResult.errors,
          ctx.timeZone,
        ),
        detailLevel,
      ),
    );
  }

  const payload = {
    filter,
    date: params.date ?? null,
    from: range.from ?? null,
    to: range.to ?? null,
    meetingCode: params.meetingCode ?? null,
    participantFilter: params.participantFilter ?? null,
    includeSpaceDetails,
    includeParticipants,
    includeParticipantSessions,
    includeCalendarMatches,
    includeArtifacts,
    includeTranscriptEntries,
    calendarId,
    detailLevel,
    renderRequested: params.render === true,
    recordCount: enriched.length,
    presentationGuidance:
      params.render === true
        ? "The UI will render these records as rich Meet cards. Do not duplicate the full record list in text; only add concise context not already visible in the cards, such as attendance gaps, unmatched calendar context, available artifacts, or caveats. Never use placeholder links like [title](...)."
        : "Compact Meet records are returned by default. Use localStart/localEnd and compact participant sessions for attendance evidence. Use participantFilter to narrow to the user when possible. Request detailLevel=standard/full, includeArtifacts, or google_drive_get_file only for specific records needing deeper context.",
    records: enriched,
  };
  return payload;
}

function normalizeRange(
  params: ListMeetRecordsParams,
  timeZone: string,
): {
  from?: string;
  to?: string;
} {
  if (params.date) {
    if (!ISO_DATE_RE.test(params.date))
      throw new GoogleReadRefusal("input", "date must be a YYYY-MM-DD date.");
    return localDayRange(params.date, timeZone);
  }
  return {
    ...(params.from ? { from: normalizeRfc3339(params.from, "from") } : {}),
    ...(params.to ? { to: normalizeRfc3339(params.to, "to") } : {}),
  };
}

/**
 * The normalized Meet query filter, shared by EDGE preflight and the read.
 * LOCAL calls this from `runMeetRecordsRead`, after its token read as before.
 */
export function meetRecordsFilter(read: MeetRecordsRead): string {
  const { params, range } = read;
  const filter = buildFilter({
    ...range,
    ...(params.meetingCode !== undefined
      ? { meetingCode: params.meetingCode }
      : {}),
  });
  if (!filter)
    throw new GoogleReadRefusal(
      "input",
      "Provide at least date, from/to, or meetingCode to avoid an unbounded Google Meet query.",
    );
  return filter;
}

function buildFilter({
  from,
  to,
  meetingCode,
}: {
  from?: string;
  to?: string;
  meetingCode?: string;
}): string {
  const parts: string[] = [];
  const code = meetingCode?.trim();
  if (code) parts.push(`space.meeting_code = "${escapeFilterString(code)}"`);
  if (from) parts.push(`start_time >= "${from}"`);
  if (to) parts.push(`start_time < "${to}"`);
  return parts.join(" AND ");
}

async function listConferenceRecords(
  filter: string,
  ctx: GoogleReadContext,
  maxRecords: number,
): Promise<MeetRecord[]> {
  const params = new URLSearchParams({ filter, pageSize: "100" });
  const records: MeetRecord[] = [];
  let pageToken: string | undefined;
  const pages = ctx.policy.pages();
  do {
    const path = `conferenceRecords?${params}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const page = await googleGetJson<MeetListPage<MeetRecord>>(
      ctx,
      "meetRecords",
      path,
    );
    for (const record of page.conferenceRecords ?? []) {
      records.push(record);
      if (records.length >= maxRecords) return records;
    }
    pageToken = pages.next(page.nextPageToken);
  } while (pageToken);
  return records;
}

async function listAll<T>(
  path: string,
  field: "participants" | "participantSessions",
  ctx: GoogleReadContext,
): Promise<T[]> {
  const out: T[] = [];
  const pages = ctx.policy.pages();
  let next = path;
  while (next) {
    const page = await googleGetJson<MeetListPage<T>>(
      ctx,
      field === "participants" ? "meetParticipants" : "meetParticipantSessions",
      next,
    );
    out.push(...(page[field] ?? []));
    const token = pages.next(page.nextPageToken);
    next = token
      ? `${path}${path.includes("?") ? "&" : "?"}pageToken=${encodeURIComponent(token)}`
      : "";
  }
  return out;
}

function normalizeDetailLevel(
  value: DetailLevel | undefined,
  fallback: DetailLevel,
): DetailLevel {
  return value === "compact" || value === "standard" || value === "full"
    ? value
    : fallback;
}

function meetRecordForDetail(
  record: Record<string, any>,
  detailLevel: DetailLevel,
): Record<string, any> {
  if (detailLevel === "full") return record;
  return compactObject({
    name: detailLevel === "standard" ? record.name : undefined,
    spaceName: detailLevel === "standard" ? record.spaceName : undefined,
    meetingCode: record.meetingCode,
    meetingUri: record.meetingUri,
    startTime: record.startTime,
    endTime: record.endTime,
    localStart: record.localStart,
    localEnd: record.localEnd,
    participantCount: record.participantCount,
    participants: (record.participants ?? []).map((participant: any) =>
      compactParticipant(participant, detailLevel),
    ),
    calendarMatches: (record.calendarMatches ?? []).map((match: any) =>
      compactCalendarMatch(match, detailLevel),
    ),
    artifactSummary: record.artifactSummary,
    artifacts: (record.artifacts ?? []).map(compactArtifact),
    artifactErrors: record.artifactErrors,
  });
}

function compactParticipant(
  participant: Record<string, any>,
  detailLevel: DetailLevel,
): Record<string, any> {
  return compactObject({
    displayName: participant.displayName,
    signedInUser:
      detailLevel === "standard"
        ? (participant.signedInUser?.displayName ??
          participant.signedInUser?.user)
        : undefined,
    localEarliestStart: participant.localEarliestStart,
    localLatestEnd: participant.localLatestEnd,
    participantSessions: (participant.participantSessions ?? []).map(
      (session: any) => ({
        startTime: session.startTime,
        endTime: session.endTime,
        localStart: session.localStart,
        localEnd: session.localEnd,
        durationSeconds: session.durationSeconds,
        duration: session.duration,
      }),
    ),
  });
}

function compactCalendarMatch(
  match: Record<string, any>,
  detailLevel: DetailLevel,
): Record<string, any> {
  return compactObject({
    title: match.title,
    htmlLink: match.htmlLink,
    markdownLink: match.markdownLink,
    description: detailLevel === "standard" ? match.description : undefined,
    localStart: match.localStart,
    localEnd: match.localEnd,
    responseStatus: match.responseStatus,
    overlapSeconds: match.overlapSeconds,
    overlap: match.overlap,
    matchReason: match.matchReason,
  });
}

function compactArtifact(artifact: Record<string, any>): Record<string, any> {
  return compactObject({
    kind: artifact.kind,
    title: artifact.title,
    driveFileId: artifact.driveFileId,
    mimeType: artifact.mimeType,
    url: artifact.url ?? artifact.webUrl,
  });
}

function compactObject<T extends Record<string, any>>(value: T): T {
  const out: Record<string, any> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    if (Array.isArray(item) && item.length === 0) continue;
    if (!Array.isArray(item) && typeof item === "object") {
      const nested = compactObject(item);
      if (Object.keys(nested).length === 0) continue;
      out[key] = nested;
      continue;
    }
    out[key] = item;
  }
  return out as T;
}

function normalizeRecord(
  record: MeetRecord,
  space: MeetSpace | null,
  participants: MeetParticipant[],
  calendarMatches: unknown[],
  artifacts: MeetArtifact[],
  artifactErrors: string[],
  timeZone: string,
) {
  return {
    name: record.name ?? null,
    spaceName: record.space ?? null,
    meetingCode: space?.meetingCode ?? null,
    meetingUri: space?.meetingUri ?? null,
    startTime: record.startTime ?? null,
    endTime: record.endTime ?? null,
    localStart: formatLocalDateTime(record.startTime, timeZone),
    localEnd: formatLocalDateTime(record.endTime, timeZone),
    expireTime: record.expireTime ?? null,
    participantCount: participants.length,
    participants: participants.map((participant) =>
      normalizeParticipant(participant, timeZone),
    ),
    calendarMatches,
    artifacts,
    artifactSummary: summarizeArtifacts(artifacts, artifactErrors),
    artifactErrors,
  };
}

function summarizeArtifacts(artifacts: MeetArtifact[], errors: string[]) {
  return {
    total: artifacts.length,
    transcripts: artifacts.filter((artifact) => artifact.kind === "transcript")
      .length,
    recordings: artifacts.filter((artifact) => artifact.kind === "recording")
      .length,
    driveBacked: artifacts.filter((artifact) => artifact.driveFileId).length,
    errors: errors.length,
  };
}

function normalizeParticipant(participant: MeetParticipant, timeZone: string) {
  const displayName = participantDisplayName(participant);
  return {
    name: participant.name ?? null,
    displayName,
    signedInUser: participant.signedinUser
      ? {
          user: participant.signedinUser.user ?? null,
          displayName: participant.signedinUser.displayName ?? null,
        }
      : null,
    anonymousUser: participant.anonymousUser
      ? { displayName: participant.anonymousUser.displayName ?? null }
      : null,
    phoneUser: participant.phoneUser
      ? { displayName: participant.phoneUser.displayName ?? null }
      : null,
    earliestStartTime: participant.earliestStartTime ?? null,
    latestEndTime: participant.latestEndTime ?? null,
    localEarliestStart: formatLocalDateTime(
      participant.earliestStartTime,
      timeZone,
    ),
    localLatestEnd: formatLocalDateTime(participant.latestEndTime, timeZone),
    participantSessions: (participant.participantSessions ?? []).map(
      (session) => ({
        name: session.name ?? null,
        startTime: session.startTime ?? null,
        endTime: session.endTime ?? null,
        localStart: formatLocalDateTime(session.startTime, timeZone),
        localEnd: formatLocalDateTime(session.endTime, timeZone),
        durationSeconds: durationSeconds(session.startTime, session.endTime),
        duration: formatDuration(
          durationSeconds(session.startTime, session.endTime),
        ),
      }),
    ),
  };
}

function participantDisplayName(participant: MeetParticipant): string | null {
  return (
    participant.signedinUser?.displayName ??
    participant.anonymousUser?.displayName ??
    participant.phoneUser?.displayName ??
    null
  );
}

function participantSearchText(participant: MeetParticipant): string {
  return [
    participant.name,
    participant.signedinUser?.user,
    participant.signedinUser?.displayName,
    participant.anonymousUser?.displayName,
    participant.phoneUser?.displayName,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function durationSeconds(
  start: string | undefined,
  end: string | undefined,
): number | null {
  if (!start || !end) return null;
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs)
    return null;
  return Math.round((endMs - startMs) / 1000);
}

function formatDuration(seconds: number | null): string | null {
  if (seconds === null) return null;
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function clampMax(value: number | undefined): number {
  if (value === undefined) return 25;
  if (!Number.isFinite(value) || value <= 0) return 25;
  return Math.min(500, Math.floor(value));
}

function escapeFilterString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
