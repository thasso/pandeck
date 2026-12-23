/**
 * A fake Google Drive for the edge's and the client chain's upload tests
 * (Task-1713 M2): the folder, My Drive's root, a stored file, the import
 * table, the resumable upload's initiation (`POST`/`PATCH`, answering a
 * session URI) and its `PUT`. Answer fixtures follow Google's documented
 * file resource and `about.importFormats` forms. Every id, name, token and
 * session id is fake; any request outside `www.googleapis.com` fails the
 * test, and `refuseNetwork` installs the no-network default.
 */
import { vi } from "vitest";

export const DRIVE_TOKEN = "ya29.DRIVE-TOKEN-SENTINEL-0123456789";
export const DRIVE_SESSION_ID = "SESSION-SENTINEL-drive-upload-0123";
export const DRIVE_SUBJECT = "subject-drive-1";
const FOLDER_TYPE = "application/vnd.google-apps.folder";
export const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const DRIVE_ROOT = {
  id: "root-ABC",
  name: "My Drive",
  mimeType: FOLDER_TYPE,
};
export const DRIVE_FOLDER = {
  id: "folderXYZ",
  name: "Private Folder Name",
  mimeType: FOLDER_TYPE,
  trashed: false,
  capabilities: { canAddChildren: true },
  webViewLink: "https://drive.google.com/drive/folders/folderXYZ",
};
export const DRIVE_TARGET = {
  id: "fileQRS",
  name: "Hidden Target.pdf",
  mimeType: "application/pdf",
  trashed: false,
  headRevisionId: "0BrevAAA",
  capabilities: { canEdit: true },
  webViewLink: "https://drive.google.com/file/d/fileQRS/view",
};
const IMPORT_FORMATS = {
  importFormats: {
    [DOCX]: ["application/vnd.google-apps.document"],
    "text/csv": ["application/vnd.google-apps.spreadsheet"],
  },
};
export const NEW_FILE_ID = "newFile1";
export const NEW_FILE_LINK = `https://docs.google.com/document/d/${NEW_FILE_ID}/edit`;

const API = "https://www.googleapis.com";

/** The access view a client's vault holds, with full Drive access. */
export function driveView(overrides: Record<string, unknown> = {}) {
  return {
    kind: "google-oauth",
    subject: DRIVE_SUBJECT,
    email: "ada.drive@example.test",
    scope: `openid ${API}/auth/userinfo.email ${API}/auth/drive`,
    accessToken: DRIVE_TOKEN,
    expiresAt: Date.UTC(2026, 11, 23, 15, 0, 0),
    ...overrides,
  };
}

export const driveSessionUri = (path = "/upload/drive/v3/files") =>
  `${API}${path}?uploadType=resumable&upload_id=${DRIVE_SESSION_ID}`;

/** One request the fake Drive saw. */
export interface SeenDrive {
  method: string;
  url: string;
  authorization: string | null;
  body?: string;
  bytes?: Buffer;
  signal?: AbortSignal;
}

/** Answers first when it returns a response; the defaults otherwise. */
export type DriveOverride = (
  seen: SeenDrive,
  init: RequestInit,
) => Response | undefined | Promise<Response | undefined>;

export const driveJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Every request that is not a read. */
export const driveWrites = (seen: readonly SeenDrive[]) =>
  seen.filter((request) => request.method !== "GET");

/** The default for a test file that drives Google code: no network at all. */
export function refuseNetwork(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("fixture: no network"))),
  );
}

async function drained(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    chunks.push(value);
  }
}

/** Stub global `fetch` with the fake Drive; returns what it saw. */
export function stubDriveFetch(override?: DriveOverride): SeenDrive[] {
  const seen: SeenDrive[] = [];
  let metadata: Record<string, unknown> = {};
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? "GET";
      const entry: SeenDrive = {
        method,
        url,
        authorization: new Headers(init.headers).get("authorization"),
        ...(init.signal ? { signal: init.signal } : {}),
      };
      if (typeof init.body === "string") entry.body = init.body;
      seen.push(entry);
      if (init.body instanceof ReadableStream)
        entry.bytes = await drained(init.body);
      if (!url.startsWith(`${API}/`))
        throw new Error(`fixture: unexpected request ${method} ${url}`);
      const custom = await override?.(entry, init);
      if (custom) return custom;
      if (method === "GET") {
        if (url.startsWith(`${API}/drive/v3/files/root?`))
          return driveJson(DRIVE_ROOT);
        if (url.startsWith(`${API}/drive/v3/files/${DRIVE_FOLDER.id}?`))
          return driveJson(DRIVE_FOLDER);
        if (url.startsWith(`${API}/drive/v3/files/${DRIVE_TARGET.id}?`))
          return driveJson(DRIVE_TARGET);
        if (url.startsWith(`${API}/drive/v3/about?`))
          return driveJson(IMPORT_FORMATS);
      }
      if (
        method === "POST" &&
        url.startsWith(`${API}/upload/drive/v3/files?`)
      ) {
        metadata = JSON.parse(entry.body ?? "{}") as Record<string, unknown>;
        return new Response(null, {
          status: 200,
          headers: { location: driveSessionUri() },
        });
      }
      if (
        method === "PATCH" &&
        url.startsWith(`${API}/upload/drive/v3/files/${DRIVE_TARGET.id}?`)
      )
        return new Response(null, {
          status: 200,
          headers: {
            location: driveSessionUri(
              `/upload/drive/v3/files/${DRIVE_TARGET.id}`,
            ),
          },
        });
      if (method === "PUT" && url.includes(DRIVE_SESSION_ID))
        return driveJson(
          url.includes(`/files/${DRIVE_TARGET.id}?`)
            ? {
                ...DRIVE_TARGET,
                kind: "drive#file",
                parents: [DRIVE_FOLDER.id],
              }
            : {
                kind: "drive#file",
                id: NEW_FILE_ID,
                name: metadata.name,
                mimeType: metadata.mimeType ?? DOCX,
                parents: metadata.parents,
                webViewLink: NEW_FILE_LINK,
              },
        );
      return driveJson({ error: { code: 404, message: "Not Found" } }, 404);
    },
  );
  return seen;
}
