import { type GoogleReadContext, googleGetJson } from "./googleApi.ts";
import { formatLocalDateTime } from "./googleReadTime.ts";

type MeetArtifactKind = "transcript" | "recording";

export type MeetArtifact = {
  kind: MeetArtifactKind;
  name: string | null;
  state: string | null;
  startTime: string | null;
  endTime: string | null;
  localStart: string | null;
  localEnd: string | null;
  driveFileId: string | null;
  documentId: string | null;
  webViewLink: string | null;
  exportUri: string | null;
  destination: unknown;
  entryCount?: number | null;
  textPreview?: string | null;
};

export type MeetArtifactsResult = {
  artifacts: MeetArtifact[];
  errors: string[];
};

type MeetTranscript = {
  name?: string;
  state?: string;
  startTime?: string;
  endTime?: string;
  docsDestination?: {
    document?: string;
    exportUri?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type MeetRecording = {
  name?: string;
  state?: string;
  startTime?: string;
  endTime?: string;
  driveDestination?: {
    file?: string;
    exportUri?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type MeetTranscriptEntry = {
  name?: string;
  text?: string;
  startTime?: string;
  endTime?: string;
  languageCode?: string;
  participant?: string;
  [key: string]: unknown;
};

type MeetListPage<T> = {
  transcripts?: T[];
  recordings?: T[];
  transcriptEntries?: T[];
  nextPageToken?: string;
};

export async function listMeetArtifactsForConferenceRecord({
  ctx,
  recordName,
  includeTranscriptEntries = false,
  transcriptPreviewChars = 2000,
}: {
  ctx: GoogleReadContext;
  recordName: string | null | undefined;
  includeTranscriptEntries?: boolean;
  transcriptPreviewChars?: number;
}): Promise<MeetArtifactsResult> {
  if (!recordName) return { artifacts: [], errors: [] };
  const artifacts: MeetArtifact[] = [];
  const errors: string[] = [];

  try {
    const transcripts = await listAllMeet<MeetTranscript>(
      `${recordName}/transcripts?pageSize=100`,
      "transcripts",
      ctx,
    );
    for (const transcript of transcripts) {
      artifacts.push(
        await normalizeTranscript(
          transcript,
          ctx,
          includeTranscriptEntries,
          transcriptPreviewChars,
        ),
      );
    }
  } catch (err) {
    if (ctx.policy.isTerminal(err)) throw err;
    errors.push(`transcripts: ${ctx.policy.describeFailure(err)}`);
  }

  try {
    const recordings = await listAllMeet<MeetRecording>(
      `${recordName}/recordings?pageSize=100`,
      "recordings",
      ctx,
    );
    for (const recording of recordings)
      artifacts.push(normalizeRecording(recording, ctx.timeZone));
  } catch (err) {
    if (ctx.policy.isTerminal(err)) throw err;
    errors.push(`recordings: ${ctx.policy.describeFailure(err)}`);
  }

  return { artifacts, errors };
}

async function normalizeTranscript(
  transcript: MeetTranscript,
  ctx: GoogleReadContext,
  includeEntries: boolean,
  previewChars: number,
): Promise<MeetArtifact> {
  let entryCount: number | null = null;
  let textPreview: string | null = null;
  if (includeEntries && transcript.name) {
    try {
      const entries = await listAllMeet<MeetTranscriptEntry>(
        `${transcript.name}/entries?pageSize=100`,
        "transcriptEntries",
        ctx,
      );
      entryCount = entries.length;
      const text = entries
        .map((entry) => entry.text)
        .filter(Boolean)
        .join("\n");
      textPreview =
        text.length > previewChars ? `${text.slice(0, previewChars)}…` : text;
    } catch (err) {
      if (ctx.policy.isTerminal(err)) throw err;
      textPreview = `Could not load transcript entries: ${ctx.policy.describeFailure(err)}`;
    }
  }

  const document = transcript.docsDestination?.document ?? null;
  const exportUri = transcript.docsDestination?.exportUri ?? null;
  const driveFileId =
    extractDriveFileId(document) ?? extractDriveFileId(exportUri);
  return {
    kind: "transcript",
    name: transcript.name ?? null,
    state: transcript.state ?? null,
    startTime: transcript.startTime ?? null,
    endTime: transcript.endTime ?? null,
    localStart: formatLocalDateTime(transcript.startTime, ctx.timeZone),
    localEnd: formatLocalDateTime(transcript.endTime, ctx.timeZone),
    driveFileId,
    documentId: driveFileId,
    webViewLink: driveFileId
      ? `https://docs.google.com/document/d/${driveFileId}/edit`
      : exportUri,
    exportUri,
    destination: transcript.docsDestination ?? null,
    entryCount,
    textPreview,
  };
}

function normalizeRecording(
  recording: MeetRecording,
  timeZone: string,
): MeetArtifact {
  const file = recording.driveDestination?.file ?? null;
  const exportUri = recording.driveDestination?.exportUri ?? null;
  const driveFileId = extractDriveFileId(file) ?? extractDriveFileId(exportUri);
  return {
    kind: "recording",
    name: recording.name ?? null,
    state: recording.state ?? null,
    startTime: recording.startTime ?? null,
    endTime: recording.endTime ?? null,
    localStart: formatLocalDateTime(recording.startTime, timeZone),
    localEnd: formatLocalDateTime(recording.endTime, timeZone),
    driveFileId,
    documentId: null,
    webViewLink: driveFileId
      ? `https://drive.google.com/file/d/${driveFileId}/view`
      : exportUri,
    exportUri,
    destination: recording.driveDestination ?? null,
  };
}

const MEET_ARTIFACT_ENDPOINT = {
  transcripts: "meetTranscripts",
  recordings: "meetRecordings",
  transcriptEntries: "meetTranscriptEntries",
} as const;

async function listAllMeet<T>(
  path: string,
  field: "transcripts" | "recordings" | "transcriptEntries",
  ctx: GoogleReadContext,
): Promise<T[]> {
  const out: T[] = [];
  const pages = ctx.policy.pages();
  let next = path;
  while (next) {
    const page = await googleGetJson<MeetListPage<T>>(
      ctx,
      MEET_ARTIFACT_ENDPOINT[field],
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

function extractDriveFileId(value: string | null | undefined): string | null {
  if (!value) return null;
  const patterns = [
    /\/document\/d\/([^/?#]+)/,
    /\/file\/d\/([^/?#]+)/,
    /[?&]id=([^&#]+)/,
    /(?:^|\/)files\/([^/?#]+)/,
    /(?:^|\/)documents\/([^/?#]+)/,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  if (/^[a-zA-Z0-9_-]{20,}$/.test(value)) return value;
  return null;
}
