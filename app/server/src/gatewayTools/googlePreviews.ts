/** Card previews for the client link only, never agent tools. */
import { GoogleReadRefusal } from "../googleApi.ts";
import { readDriveFileTextPreview } from "../googleDriveRead.ts";
import { readGmailThreadPreview } from "../googleGmailRead.ts";
import type { GoogleToolDescriptor, ObjectSchema } from "./descriptor.ts";
import { runEdgeGoogleRead } from "./googleRead.ts";

function schema(id: string): ObjectSchema {
  return {
    type: "object",
    properties: {
      [id]: { type: "string" },
      maxChars: { type: "number" },
      timeZone: {
        type: "string",
        description: "IANA time zone for the preview.",
      },
    },
    required: [id],
    additionalProperties: false,
  };
}

const PREVIEW = {
  effect: "read",
  integration: "google",
  clientOnly: true,
  maxResultChars: 250_000,
} as const;

export const googleDrivePreview: GoogleToolDescriptor = {
  ...PREVIEW,
  name: "google_drive_preview",
  description: "Pandeck's card preview of a Drive file; not an agent tool.",
  actionKey: "google:drive_preview",
  inputSchema: schema("fileId"),
  execute(params, ctx) {
    const fileId = (params.fileId as string).trim();
    return runEdgeGoogleRead(ctx, params, {
      areas: ["drive"],
      check() {
        if (!fileId)
          throw new GoogleReadRefusal("input", "fileId is required.");
      },
      run: (google) =>
        readDriveFileTextPreview(
          google,
          fileId,
          params.maxChars as number | undefined,
        ),
    });
  },
};

export const googleGmailThreadPreview: GoogleToolDescriptor = {
  ...PREVIEW,
  name: "google_gmail_thread_preview",
  description:
    "Pandeck's card preview of a Gmail thread with readable attachments; not an agent tool.",
  actionKey: "google:gmail_thread_preview",
  inputSchema: schema("threadId"),
  deadlineMs: 120_000,
  execute(params, ctx) {
    const threadId = (params.threadId as string).trim();
    return runEdgeGoogleRead(ctx, params, {
      areas: ["gmail"],
      check() {
        if (!threadId)
          throw new GoogleReadRefusal("input", "threadId is required.");
      },
      run: (google) =>
        readGmailThreadPreview(
          google,
          threadId,
          (params.maxChars as number | undefined) ?? 30_000,
        ),
    });
  },
};
