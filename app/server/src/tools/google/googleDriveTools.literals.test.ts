/**
 * Literal characterization of `google_drive_search_files`,
 * `google_drive_get_file` and the Drive text preview (Task-1574 AC7): the
 * exact result text, request list or thrown message of today's local code
 * for the fixtures in `googleReadFixtures.ts`. Later commits keep these
 * expectations; only the mock wiring may move. Task-1650 deliberately turned
 * the two late stream failures into truncated successes.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => "google-test-token",
}));
vi.mock("../../userProfile.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));

import * as L from "../../test/googleReadLiterals.ts";
import {
  GOOGLE_401_BODY,
  GOOGLE_500_BODY,
  GOOGLE_TEST_DATE,
  type GoogleFetchStub,
  failPath,
  prefixThenErrorResponse,
  stubGoogleFetch,
  thrownMessage,
} from "../../test/googleReadFixtures.ts";
import {
  getGoogleDriveFileTextPreview,
  googleDriveGetFileTool,
  googleDriveSearchFilesTool,
} from "./googleDriveTools.ts";

const context = {
  toolCallId: "drive-literal",
  session: {
    sessionId: "drive-literal",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

type DriveTool =
  typeof googleDriveSearchFilesTool | typeof googleDriveGetFileTool;

async function resultText(
  tool: DriveTool,
  params: Record<string, unknown>,
): Promise<string> {
  const result = await tool.execute(params as never, context);
  const first = result.content[0];
  return first?.type === "text" ? first.text : "<no text content>";
}

const getText = (params: Record<string, unknown>) =>
  resultText(googleDriveGetFileTool, params);

function expectRouted(stub: GoogleFetchStub): void {
  expect(stub.unrouted).toEqual([]);
  for (const request of stub.seen)
    expect(request.auth).toBe("Bearer google-test-token");
}

const isMarkdownExport = (url: URL) =>
  url.searchParams.get("mimeType") === "text/markdown";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("google_drive_search_files literals", () => {
  test("plain text search across two pages", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText(googleDriveSearchFilesTool, {
        query: "Planning",
        maxResults: 3,
      }),
    ).toBe(L.DRIVE_SEARCH_PLAIN);
    expect(stub.requestLines()).toBe(L.DRIVE_SEARCH_PLAIN_REQUESTS);
    expectRouted(stub);
  });

  test("folder listing with date and meeting-artifact filters", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText(googleDriveSearchFilesTool, {
        folderId: "https://drive.google.com/drive/folders/folder-1",
        date: GOOGLE_TEST_DATE,
        meetingArtifactsOnly: true,
      }),
    ).toBe(L.DRIVE_SEARCH_FOLDER);
    expect(stub.requestLines()).toBe(L.DRIVE_SEARCH_FOLDER_REQUESTS);
    expectRouted(stub);
  });
});

describe("google_drive_get_file literals", () => {
  test("Google Doc exported as markdown", async () => {
    const stub = stubGoogleFetch();
    expect(await getText({ fileId: "doc-1" })).toBe(L.DRIVE_GET_DOC);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_DOC_REQUESTS);
    expectRouted(stub);
  });

  test("render: true", async () => {
    const stub = stubGoogleFetch();
    expect(
      await getText({
        fileId: "https://docs.google.com/document/d/doc-1/edit",
        render: true,
      }),
    ).toBe(L.DRIVE_GET_RENDER);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_RENDER_REQUESTS);
    expectRouted(stub);
  });

  test("export falls back to text/plain after a markdown 500", async () => {
    const stub = stubGoogleFetch(
      failPath("/export", 500, GOOGLE_500_BODY, isMarkdownExport),
    );
    expect(await getText({ fileId: "doc-1" })).toBe(L.DRIVE_GET_FALLBACK_500);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_FALLBACK_500_REQUESTS);
    expectRouted(stub);
  });

  test("export falls back to text/plain after a markdown 401", async () => {
    const stub = stubGoogleFetch(
      failPath("/export", 401, GOOGLE_401_BODY, isMarkdownExport),
    );
    expect(await getText({ fileId: "doc-1" })).toBe(L.DRIVE_GET_FALLBACK_401);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_FALLBACK_401_REQUESTS);
    expectRouted(stub);
  });

  test("every export format answering 401 throws", async () => {
    const stub = stubGoogleFetch(failPath("/export", 401, GOOGLE_401_BODY));
    expect(await thrownMessage(() => getText({ fileId: "doc-1" }))).toBe(
      L.DRIVE_GET_ALL_401,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_ALL_401_REQUESTS);
    expectRouted(stub);
  });

  test("text/plain file via alt=media", async () => {
    const stub = stubGoogleFetch();
    expect(await getText({ fileId: "txt-1" })).toBe(L.DRIVE_GET_TEXT);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_TEXT_REQUESTS);
    expectRouted(stub);
  });

  test("truncation at the default 12,000 characters", async () => {
    const stub = stubGoogleFetch();
    expect(await getText({ fileId: "long-1" })).toBe(L.DRIVE_GET_TRUNCATED);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_TRUNCATED_REQUESTS);
    expectRouted(stub);
  });

  test("export stream failing after the prefix is a truncated markdown success", async () => {
    const stub = stubGoogleFetch();
    expect(await getText({ fileId: "stream-doc" })).toBe(
      L.DRIVE_GET_STREAM_EXPORT,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_STREAM_EXPORT_REQUESTS);
    expectRouted(stub);
  });

  test("alt=media stream failing after the prefix is a truncated success", async () => {
    const stub = stubGoogleFetch();
    expect(await getText({ fileId: "stream-txt" })).toBe(
      L.DRIVE_GET_STREAM_MEDIA,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_STREAM_MEDIA_REQUESTS);
    expectRouted(stub);
  });

  test("export stream failing before the prefix falls back to text/plain", async () => {
    const stub = stubGoogleFetch((url) =>
      url.pathname.endsWith("/export") && isMarkdownExport(url)
        ? prefixThenErrorResponse(100)
        : undefined,
    );
    // The same payload and requests as any failed markdown export.
    expect(await getText({ fileId: "doc-1" })).toBe(L.DRIVE_GET_FALLBACK_500);
    expect(stub.requestLines()).toBe(L.DRIVE_GET_FALLBACK_500_REQUESTS);
    expectRouted(stub);
  });

  test("alt=media stream failing before the prefix throws", async () => {
    const stub = stubGoogleFetch((url) =>
      url.searchParams.get("alt") === "media"
        ? prefixThenErrorResponse(100)
        : undefined,
    );
    expect(await thrownMessage(() => getText({ fileId: "txt-1" }))).toBe(
      L.DRIVE_GET_EARLY_STREAM_MEDIA,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_TEXT_REQUESTS);
    expectRouted(stub);
  });

  test("a folder throws", async () => {
    const stub = stubGoogleFetch();
    expect(await thrownMessage(() => getText({ fileId: "folder-1" }))).toBe(
      L.DRIVE_GET_FOLDER,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_FOLDER_REQUESTS);
    expectRouted(stub);
  });

  test("a non-text file throws", async () => {
    const stub = stubGoogleFetch();
    expect(await thrownMessage(() => getText({ fileId: "pdf-1" }))).toBe(
      L.DRIVE_GET_NON_TEXT,
    );
    expect(stub.requestLines()).toBe(L.DRIVE_GET_NON_TEXT_REQUESTS);
    expectRouted(stub);
  });
});

describe("Drive text preview literals", () => {
  test("Google Doc preview", async () => {
    const stub = stubGoogleFetch();
    const preview = await getGoogleDriveFileTextPreview("doc-1");
    expect(JSON.stringify(preview, null, 2)).toBe(L.DRIVE_PREVIEW);
    expect(stub.requestLines()).toBe(L.DRIVE_PREVIEW_REQUESTS);
    expectRouted(stub);
  });
});
