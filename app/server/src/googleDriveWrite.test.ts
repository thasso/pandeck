/**
 * The Drive upload core (Task-1713 AC3-AC5, AC7, AC12, AC13) through a fake
 * `fetch` and the real read policies: the edge's (`edgeReadPolicy`) and the
 * local one where its path differs. Answer fixtures follow Google's
 * documented file resource and `about.importFormats` forms.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GoogleAnswerError,
  LOCAL_POLICY,
  edgeReadPolicy,
  type GoogleReadContext,
} from "./googleApi.ts";
import type { DriveUploadItem } from "./googleDriveUpload.ts";
import {
  DriveUploadRefusal,
  applyDriveUpload,
  planDriveUpload,
  type DriveApplyDeps,
  type DriveUploadDestination,
  type DriveUploadSource,
} from "./googleDriveWrite.ts";

const TOKEN = "TOKEN-SENTINEL-ya29";
const SESSION_ID = "SESSION-SENTINEL-upload";
const FOLDER = "application/vnd.google-apps.folder";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";

const BYTES = new Uint8Array(Array.from({ length: 3000 }, (_, i) => i % 256));
const SHA = createHash("sha256").update(BYTES).digest("hex");

const SOURCE: DriveUploadSource = {
  name: "Secret Plan.docx",
  mimeType: DOCX,
  size: BYTES.byteLength,
  sha256: SHA,
  source: "/home/alex/Secret Plan.docx",
  stagedAttachmentId: "gup-0001",
};

const ROOT = { id: "root-ABC", name: "My Drive", mimeType: FOLDER };
const PARENT = {
  id: "folderXYZ",
  name: "Private Folder Name",
  mimeType: FOLDER,
  trashed: false,
  driveId: "shared-1",
  capabilities: { canAddChildren: true },
  webViewLink: "https://drive.google.com/drive/folders/folderXYZ",
};
const TARGET = {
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
    [DOCX]: [GOOGLE_DOC],
    "text/markdown": [GOOGLE_DOC],
    "text/csv": [GOOGLE_SHEET],
    [XLSX]: [GOOGLE_SHEET],
    [PPTX]: [GOOGLE_SLIDES],
    "text/plain": [GOOGLE_DOC],
  },
};

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const sessionUri = (path = "/upload/drive/v3/files") =>
  `https://www.googleapis.com${path}?uploadType=resumable&upload_id=${SESSION_ID}`;

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  bytes?: Buffer;
  redirect?: string | undefined;
}

type Answer = (
  seen: Seen,
  init: RequestInit,
) => Response | undefined | Promise<Response | undefined>;

/** Default Google: the fixtures above; `override` answers first. */
function fakeGoogle(override: Answer | undefined = undefined) {
  const seen: Seen[] = [];
  const fn = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const entry: Seen = {
      method: init.method ?? "GET",
      url,
      headers,
      redirect: init.redirect,
    };
    if (typeof init.body === "string") entry.body = init.body;
    if (init.body instanceof ReadableStream) {
      const reader = init.body.getReader();
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
      } catch (err) {
        entry.bytes = Buffer.concat(chunks);
        seen.push(entry);
        throw err;
      }
      entry.bytes = Buffer.concat(chunks);
    }
    seen.push(entry);
    const custom = await override?.(entry, init);
    if (custom) return custom;
    return defaultAnswer(entry);
  });
  vi.stubGlobal("fetch", fn);
  return seen;
}

function defaultAnswer(seen: Seen): Response {
  const { url, method } = seen;
  if (url.startsWith("https://www.googleapis.com/drive/v3/files/root?"))
    return json(ROOT);
  if (url.startsWith(`https://www.googleapis.com/drive/v3/files/${PARENT.id}?`))
    return json(PARENT);
  if (url.startsWith(`https://www.googleapis.com/drive/v3/files/${TARGET.id}?`))
    return json(TARGET);
  if (url.startsWith("https://www.googleapis.com/drive/v3/about?"))
    return json(IMPORT_FORMATS);
  if (
    url.startsWith("https://www.googleapis.com/upload/drive/v3/files/") &&
    method === "PATCH"
  )
    return new Response(null, {
      status: 200,
      headers: { location: sessionUri(`/upload/drive/v3/files/${TARGET.id}`) },
    });
  if (
    url.startsWith("https://www.googleapis.com/upload/drive/v3/files?") &&
    method === "POST"
  )
    return new Response(null, {
      status: 200,
      headers: { location: sessionUri() },
    });
  if (url.includes(SESSION_ID) && method === "PUT") {
    const patch = url.includes(`/files/${TARGET.id}?`);
    return json(
      patch
        ? { ...TARGET, kind: "drive#file", parents: [PARENT.id] }
        : {
            kind: "drive#file",
            id: "newFile1",
            name: JSON.parse(lastPost ?? "{}").name ?? "x",
            mimeType: JSON.parse(lastPost ?? "{}").mimeType ?? DOCX,
            parents: JSON.parse(lastPost ?? "{}").parents ?? [],
            webViewLink: "https://docs.google.com/document/d/newFile1/edit",
          },
    );
  }
  return json({ error: { code: 404 } }, 404);
}

let lastPost: string | undefined;

// No test reaches a real service: a request before `fakeGoogle` fails.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("fixture: no network");
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  lastPost = undefined;
});

function edgeContext(signal = new AbortController().signal): GoogleReadContext {
  return {
    accessToken: TOKEN,
    timeZone: "UTC",
    cacheKey: "test",
    signal,
    policy: edgeReadPolicy({ signal, describeFailure: () => "fixed" }),
  };
}

const localContext = (): GoogleReadContext => ({
  accessToken: TOKEN,
  timeZone: "UTC",
  cacheKey: "local",
  policy: LOCAL_POLICY,
});

const reads = (seen: Seen[]) =>
  seen.map((entry) => `${entry.method} ${entry.url}`);

/** The refusal `run` rejects with. */
async function refusal(run: Promise<unknown>): Promise<DriveUploadRefusal> {
  const err = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(DriveUploadRefusal);
  return err as DriveUploadRefusal;
}

/** No fixture name, id, type, token or session URI reaches an edge text. */
function expectFixedEdgeText(err: DriveUploadRefusal) {
  for (const secret of [
    TOKEN,
    SESSION_ID,
    PARENT.id,
    PARENT.name,
    TARGET.id,
    TARGET.name,
    TARGET.mimeType,
    SOURCE.name,
    "Secret Plan",
    ROOT.id,
  ])
    expect(err.edgeText).not.toContain(secret);
  expect(err.message).not.toContain(TOKEN);
  expect(err.message).not.toContain(SESSION_ID);
}

const create = (
  extra: Omit<
    Extract<DriveUploadDestination, { operation: "create" }>,
    "operation"
  > = {},
): DriveUploadDestination => ({ operation: "create", ...extra });
const replace = (fileId = TARGET.id): DriveUploadDestination => ({
  operation: "replace",
  fileId,
});

describe("plan: create", () => {
  test("defaults to My Drive's root, read as driveFile", async () => {
    const seen = fakeGoogle();
    const item = await planDriveUpload(edgeContext(), create(), SOURCE);
    expect(reads(seen)).toEqual([
      "GET https://www.googleapis.com/drive/v3/files/root?fields=id,name,mimeType",
    ]);
    expect(item).toEqual({
      operation: "create",
      attachment: {
        fileName: SOURCE.name,
        mediaType: DOCX,
        size: BYTES.byteLength,
        source: SOURCE.source,
        stagedAttachmentId: SOURCE.stagedAttachmentId,
        sha256: SHA,
      },
      name: SOURCE.name,
      folder: { id: ROOT.id, name: "My Drive", myDrive: true },
    });
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.redirect).toBe("manual");
  });

  test.each([
    PARENT.id,
    `https://drive.google.com/drive/folders/${PARENT.id}?usp=sharing`,
  ])("a folder by id or URL: %s", async (parentId) => {
    const seen = fakeGoogle();
    const item = await planDriveUpload(
      edgeContext(),
      create({ parentId, name: "  Renamed\u0007 file  " }),
      SOURCE,
    );
    expect(reads(seen)).toEqual([
      `GET https://www.googleapis.com/drive/v3/files/${PARENT.id}?fields=id,name,mimeType,trashed,driveId,capabilities/canAddChildren,webViewLink&supportsAllDrives=true`,
    ]);
    expect(item).toMatchObject({
      name: "Renamed  file",
      folder: {
        id: PARENT.id,
        name: PARENT.name,
        myDrive: false,
        webViewLink: PARENT.webViewLink,
      },
    });
  });

  test("a foreign folder link is dropped", async () => {
    fakeGoogle((seen) =>
      seen.url.includes(PARENT.id)
        ? json({ ...PARENT, webViewLink: "https://evil.test/folder" })
        : undefined,
    );
    const item = await planDriveUpload(
      edgeContext(),
      create({ parentId: PARENT.id }),
      SOURCE,
    );
    expect(item.operation === "create" && item.folder).toEqual({
      id: PARENT.id,
      name: PARENT.name,
      myDrive: false,
    });
  });

  test.each<[string, Answer, string]>([
    ["not found", () => json({ error: { code: 404 } }, 404), "parent-unusable"],
    [
      "a shortcut",
      () =>
        json({ ...PARENT, mimeType: "application/vnd.google-apps.shortcut" }),
      "shortcut",
    ],
    [
      "not a folder",
      () => json({ ...PARENT, mimeType: "application/pdf" }),
      "parent-unusable",
    ],
    ["trashed", () => json({ ...PARENT, trashed: true }), "parent-unusable"],
    [
      "read-only",
      () => json({ ...PARENT, capabilities: { canAddChildren: false } }),
      "parent-unusable",
    ],
    [
      "without capabilities",
      () => json({ ...PARENT, capabilities: undefined }),
      "parent-unusable",
    ],
  ])(
    "refuses a parent that is %s, with one read",
    async (_name, answer, code) => {
      const seen = fakeGoogle(answer);
      const err = await refusal(
        planDriveUpload(edgeContext(), create({ parentId: PARENT.id }), SOURCE),
      );
      expect(err.code).toBe(code);
      expect(seen).toHaveLength(1);
      expectFixedEdgeText(err);
    },
  );

  test.each<[string, unknown]>([
    ["no mimeType", { id: ROOT.id, name: "x" }],
    ["not a folder", { ...ROOT, mimeType: "application/pdf" }],
    ["a bad id", { ...ROOT, id: "a/b" }],
    ["an array", [ROOT]],
  ])(
    "refuses a malformed root answer (%s), under both policies",
    async (_name, body) => {
      for (const context of [edgeContext(), localContext()]) {
        const seen = fakeGoogle(() => json(body));
        await expect(
          planDriveUpload(context, create(), SOURCE),
        ).rejects.toThrow("Google's answer could not be read.");
        expect(seen).toHaveLength(1);
      }
    },
  );

  test.each<[string, unknown]>([
    ["no id", { ...PARENT, id: undefined }],
    ["another id", { ...PARENT, id: "other" }],
    ["a numeric name", { ...PARENT, name: 5 }],
    ["string capabilities", { ...PARENT, capabilities: "yes" }],
  ])("refuses a malformed parent answer (%s)", async (_name, body) => {
    fakeGoogle(() => json(body));
    await expect(
      planDriveUpload(edgeContext(), create({ parentId: PARENT.id }), SOURCE),
    ).rejects.toBeInstanceOf(GoogleAnswerError);
  });

  test.each([
    ["Report.docx", DOCX, "document", GOOGLE_DOC, "Report"],
    ["notes.md", "", "document", GOOGLE_DOC, "notes"],
    ["table.csv", "", "spreadsheet", GOOGLE_SHEET, "table"],
    ["book.xlsx", XLSX, "spreadsheet", GOOGLE_SHEET, "book"],
    ["deck.pptx", "", "presentation", GOOGLE_SLIDES, "deck"],
  ] as const)(
    "converts %s when importFormats lists it",
    async (name, mimeType, convertTo, googleType, driveName) => {
      const seen = fakeGoogle();
      const item = await planDriveUpload(edgeContext(), create({ convertTo }), {
        ...SOURCE,
        name,
        mimeType,
      });
      expect(item).toMatchObject({ name: driveName, convertTo: googleType });
      expect(reads(seen)).toEqual([
        "GET https://www.googleapis.com/drive/v3/files/root?fields=id,name,mimeType",
        "GET https://www.googleapis.com/drive/v3/about?fields=importFormats",
      ]);
    },
  );

  test("refuses a conversion the table does not list", async () => {
    fakeGoogle();
    const err = await refusal(
      planDriveUpload(edgeContext(), create({ convertTo: "spreadsheet" }), {
        ...SOURCE,
        name: "photo.png",
        mimeType: "image/png",
      }),
    );
    expect(err.code).toBe("conversion");
    expect(err.message).toContain("image/png");
    expectFixedEdgeText(err);
  });

  test.each<[string, unknown]>([
    ["no table", {}],
    ["a list that is not one", { importFormats: { [DOCX]: GOOGLE_DOC } }],
    ["a non-string type", { importFormats: { [DOCX]: [5] } }],
  ])("refuses a malformed about answer (%s)", async (_name, body) => {
    for (const context of [edgeContext(), localContext()]) {
      fakeGoogle((seen) =>
        seen.url.includes("/about?") ? json(body) : undefined,
      );
      await expect(
        planDriveUpload(context, create({ convertTo: "document" }), SOURCE),
      ).rejects.toThrow("Google's answer could not be read.");
    }
  });

  test("refuses bad ids and names before any request", async () => {
    const seen = fakeGoogle();
    for (const [destination, code] of [
      [create({ parentId: "a b" }), "input"],
      [create({ parentId: "https://drive.google.com/nothing" }), "input"],
      [create({ name: "\u0001 " }), "name"],
      [create({ name: "x".repeat(1025) }), "name"],
      [replace("../etc"), "input"],
    ] as const) {
      const err = await refusal(
        planDriveUpload(edgeContext(), destination, SOURCE),
      );
      expect(err.code).toBe(code);
    }
    expect(seen).toEqual([]);
  });
});

describe("plan: replace", () => {
  test("reads the target and keeps its revision", async () => {
    const seen = fakeGoogle();
    const item = await planDriveUpload(
      edgeContext(),
      replace(`https://drive.google.com/file/d/${TARGET.id}/view`),
      { ...SOURCE, name: "new.pdf", mimeType: "application/pdf" },
    );
    expect(reads(seen)).toEqual([
      `GET https://www.googleapis.com/drive/v3/files/${TARGET.id}?fields=id,name,mimeType,trashed,headRevisionId,capabilities/canEdit,webViewLink&supportsAllDrives=true`,
    ]);
    expect(item).toMatchObject({
      operation: "replace",
      target: {
        id: TARGET.id,
        name: TARGET.name,
        mimeType: "application/pdf",
        headRevisionId: TARGET.headRevisionId,
        webViewLink: TARGET.webViewLink,
      },
    });
  });

  test.each<[string, unknown, string]>([
    ["a folder", { ...TARGET, mimeType: FOLDER }, "target-unusable"],
    [
      "a shortcut",
      { ...TARGET, mimeType: "application/vnd.google-apps.shortcut" },
      "shortcut",
    ],
    ["a Google Doc", { ...TARGET, mimeType: GOOGLE_DOC }, "workspace-target"],
    [
      "a Google Sheet",
      { ...TARGET, mimeType: GOOGLE_SHEET },
      "workspace-target",
    ],
    ["trashed", { ...TARGET, trashed: true }, "target-unusable"],
    [
      "read-only",
      { ...TARGET, capabilities: { canEdit: false } },
      "target-unusable",
    ],
    [
      "without a head revision",
      { ...TARGET, headRevisionId: undefined },
      "target-unusable",
    ],
  ])("refuses a target that is %s", async (_name, body, code) => {
    const seen = fakeGoogle(() => json(body));
    const err = await refusal(
      planDriveUpload(edgeContext(), replace(), SOURCE),
    );
    expect(err.code).toBe(code);
    expect(seen).toHaveLength(1);
    expectFixedEdgeText(err);
  });

  test("refuses a missing target", async () => {
    fakeGoogle(() => json({ error: { code: 404 } }, 404));
    const err = await refusal(
      planDriveUpload(localContext(), replace(), SOURCE),
    );
    expect(err.code).toBe("target-unusable");
  });
});

/* ---------------------------------- apply ---------------------------------- */

async function planned(destination: DriveUploadDestination, source = SOURCE) {
  fakeGoogle();
  return planDriveUpload(edgeContext(), destination, source);
}

function deps(order: string[], bytes: Uint8Array = BYTES): DriveApplyDeps {
  return {
    stagedBytes: async () => {
      order.push("stagedBytes");
      return bytes;
    },
    fence: () => order.push("fence"),
    beforeWrite: () => order.push("beforeWrite"),
  };
}

/** Captures the initiation body so the fake's PUT answer can echo it. */
const capturePost: Answer = (seen) => {
  if (seen.method === "POST") lastPost = seen.body;
  return undefined;
};

describe("apply", () => {
  test("create: exact initiation, exact bytes without a token, normalized record", async () => {
    const item = await planned(
      create({ parentId: PARENT.id, convertTo: "document" }),
    );
    const order: string[] = [];
    const seen = fakeGoogle((entry) => {
      order.push(`${entry.method} ${new URL(entry.url).pathname}`);
      return capturePost(entry, {});
    });
    const record = await applyDriveUpload(edgeContext(), item, deps(order));
    expect(order).toEqual([
      `GET /drive/v3/files/${PARENT.id}`,
      "stagedBytes",
      "fence",
      "POST /upload/drive/v3/files",
      "beforeWrite",
      "PUT /upload/drive/v3/files",
    ]);
    const initiation = seen[1]!;
    expect(initiation.url).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,parents,webViewLink",
    );
    expect(initiation.headers).toEqual({
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": DOCX,
      "x-upload-content-length": String(BYTES.byteLength),
    });
    expect(initiation.redirect).toBe("manual");
    expect(JSON.parse(initiation.body!)).toEqual({
      name: "Secret Plan",
      parents: [PARENT.id],
      mimeType: GOOGLE_DOC,
    });
    const put = seen[2]!;
    expect(put.url).toBe(sessionUri());
    expect(put.headers.authorization).toBeUndefined();
    expect(put.headers["content-type"]).toBe(DOCX);
    expect(put.headers["content-length"]).toBe(String(BYTES.byteLength));
    expect(put.redirect).toBe("error");
    expect(put.bytes?.equals(Buffer.from(BYTES))).toBe(true);
    expect(record).toEqual({
      effects: "possible",
      fileId: "newFile1",
      name: "Secret Plan",
      mimeType: GOOGLE_DOC,
      webViewLink: "https://docs.google.com/document/d/newFile1/edit",
    });
  });

  test("replace: PATCH with empty metadata keeps the name; the record is the target", async () => {
    const item = await planned(replace(), {
      ...SOURCE,
      name: "new.pdf",
      mimeType: "application/pdf",
    });
    const seen = fakeGoogle();
    const record = await applyDriveUpload(localContext(), item, deps([]));
    const initiation = seen[1]!;
    expect(initiation.method).toBe("PATCH");
    expect(initiation.url).toBe(
      `https://www.googleapis.com/upload/drive/v3/files/${TARGET.id}?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,parents,webViewLink`,
    );
    expect(initiation.body).toBe("{}");
    expect(seen[2]?.headers.authorization).toBeUndefined();
    expect(record).toEqual({
      effects: "possible",
      fileId: TARGET.id,
      name: TARGET.name,
      mimeType: "application/pdf",
      webViewLink: TARGET.webViewLink,
    });
  });

  test.each([
    ["another origin", "https://evil.test/upload/drive/v3/files?upload_id=x"],
    ["http", "http://www.googleapis.com/upload/drive/v3/files?upload_id=x"],
    ["another path", "https://www.googleapis.com/drive/v3/files?upload_id=x"],
    [
      "no upload_id",
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable",
    ],
    [
      "user info",
      "https://a:b@www.googleapis.com/upload/drive/v3/files?upload_id=x",
    ],
    [
      "too long",
      `https://www.googleapis.com/upload/drive/v3/files?upload_id=${"x".repeat(4100)}`,
    ],
    ["missing", null],
  ])(
    "a session URI with %s sends no PUT and marks nothing",
    async (_name, location) => {
      const item = await planned(create());
      const order: string[] = [];
      const seen = fakeGoogle((entry) =>
        entry.method === "POST"
          ? new Response(null, {
              status: 200,
              headers: location ? { location } : {},
            })
          : undefined,
      );
      const err = await refusal(
        applyDriveUpload(edgeContext(), item, deps(order)),
      );
      expect(err.code).toBe("not-started");
      expect(seen.map((entry) => entry.method)).toEqual(["GET", "POST"]);
      expect(order).not.toContain("beforeWrite");
      expectFixedEdgeText(err);
    },
  );

  test("a replace session URI must name the target", async () => {
    const item = await planned(replace(), {
      ...SOURCE,
      mimeType: "application/pdf",
    });
    fakeGoogle((entry) =>
      entry.method === "PATCH"
        ? new Response(null, {
            status: 200,
            headers: { location: sessionUri() },
          })
        : undefined,
    );
    const err = await refusal(applyDriveUpload(edgeContext(), item, deps([])));
    expect(err.code).toBe("not-started");
  });

  test.each([401, 403, 404, 500, 308])(
    "an initiation answered %i writes nothing",
    async (status) => {
      const item = await planned(create());
      const order: string[] = [];
      const seen = fakeGoogle((entry) =>
        entry.method === "POST"
          ? new Response(null, { status, headers: { location: sessionUri() } })
          : undefined,
      );
      const err = await refusal(
        applyDriveUpload(edgeContext(), item, deps(order)),
      );
      expect(err.code).toBe("not-started");
      expect(err.message).toContain(`HTTP ${status}`);
      expect(seen).toHaveLength(2);
      expect(order).not.toContain("beforeWrite");
    },
  );

  test("an abort while the initiation answer is awaited stops with nothing sent", async () => {
    const item = await planned(create());
    const controller = new AbortController();
    const order: string[] = [];
    const seen = fakeGoogle((entry) => {
      if (entry.method !== "POST") return undefined;
      controller.abort(new Error("fixture stop"));
      return new Response(null, {
        status: 200,
        headers: { location: sessionUri() },
      });
    });
    await expect(
      applyDriveUpload(edgeContext(controller.signal), item, deps(order)),
    ).rejects.toThrow("fixture stop");
    expect(seen.map((entry) => entry.method)).toEqual(["GET", "POST"]);
    expect(order).not.toContain("beforeWrite");
  });

  test("a fence that throws sends nothing", async () => {
    const item = await planned(create());
    const seen = fakeGoogle();
    await expect(
      applyDriveUpload(edgeContext(), item, {
        ...deps([]),
        fence: () => {
          throw new Error("stopped");
        },
      }),
    ).rejects.toThrow("stopped");
    expect(seen.map((entry) => entry.method)).toEqual(["GET"]);
  });

  test("bytes that differ from the approval send nothing", async () => {
    const item = await planned(create());
    for (const bytes of [
      new Uint8Array(BYTES.byteLength).fill(7),
      BYTES.subarray(1),
    ]) {
      const seen = fakeGoogle();
      const err = await refusal(
        applyDriveUpload(edgeContext(), item, deps([], bytes)),
      );
      expect(err.code).toBe("source-changed");
      expect(seen.map((entry) => entry.method)).toEqual(["GET"]);
      expectFixedEdgeText(err);
    }
  });

  test.each<[string, unknown]>([
    ["a new head revision", { ...TARGET, headRevisionId: "0BrevBBB" }],
    ["another type", { ...TARGET, mimeType: "image/png" }],
    ["a Google Doc now", { ...TARGET, mimeType: GOOGLE_DOC }],
  ])("a target with %s is refused unsent", async (_name, body) => {
    const item = await planned(replace(), {
      ...SOURCE,
      mimeType: "application/pdf",
    });
    const seen = fakeGoogle(() => json(body));
    const err = await refusal(applyDriveUpload(edgeContext(), item, deps([])));
    expect(err.code).toBe("target-changed");
    expect(seen).toHaveLength(1);
    expectFixedEdgeText(err);
  });

  test.each<[string, unknown]>([
    ["trashed", { ...PARENT, trashed: true }],
    ["read-only", { ...PARENT, capabilities: { canAddChildren: false } }],
  ])("a parent now %s is refused unsent", async (_name, body) => {
    const item = await planned(create({ parentId: PARENT.id }));
    const seen = fakeGoogle(() => json(body));
    const err = await refusal(applyDriveUpload(edgeContext(), item, deps([])));
    expect(err.code).toBe("parent-unusable");
    expect(seen).toHaveLength(1);
  });

  test.each<[string, Answer]>([
    ["308", () => new Response(null, { status: 308 })],
    ["500", () => json({ error: { code: 500 } }, 500)],
    ["unreadable JSON", () => new Response("{not json", { status: 200 })],
    ["no id", () => json({ name: "x", mimeType: DOCX, parents: [ROOT.id] })],
    [
      "another folder",
      () =>
        json({ id: "n1", name: "x", mimeType: DOCX, parents: ["elsewhere"] }),
    ],
    ["no parents", () => json({ id: "n1", name: "x", mimeType: DOCX })],
    [
      "a bad id",
      () => json({ id: "a/b", name: "x", mimeType: DOCX, parents: [ROOT.id] }),
    ],
    [
      "an oversized answer",
      () =>
        json({
          id: "n1",
          name: "x".repeat(70_000),
          mimeType: DOCX,
          parents: [ROOT.id],
        }),
    ],
    ["a network failure", () => Promise.reject(new TypeError("socket"))],
  ])(
    "a PUT answered with %s is unconfirmed, after the mark",
    async (_name, answer) => {
      const item = await planned(create());
      const order: string[] = [];
      fakeGoogle((entry, init) =>
        entry.method === "PUT" ? answer(entry, init) : undefined,
      );
      const err = await refusal(
        applyDriveUpload(edgeContext(), item, deps(order)),
      );
      expect(err.code).toBe("unconfirmed");
      expect(order).toContain("beforeWrite");
      expectFixedEdgeText(err);
    },
  );

  test("a conversion answered as another type is unconfirmed", async () => {
    const item = await planned(create({ convertTo: "document" }));
    fakeGoogle((entry) =>
      entry.method === "PUT"
        ? json({ id: "n1", name: "x", mimeType: DOCX, parents: [ROOT.id] })
        : undefined,
    );
    const err = await refusal(applyDriveUpload(edgeContext(), item, deps([])));
    expect(err.code).toBe("unconfirmed");
  });

  test("a replace answered with another file id is unconfirmed", async () => {
    const item = await planned(replace(), {
      ...SOURCE,
      mimeType: "application/pdf",
    });
    fakeGoogle((entry) =>
      entry.method === "PUT" ? json({ ...TARGET, id: "different" }) : undefined,
    );
    const err = await refusal(applyDriveUpload(edgeContext(), item, deps([])));
    expect(err.code).toBe("unconfirmed");
  });

  test("a foreign result link is dropped from the record", async () => {
    const item = await planned(create());
    fakeGoogle((entry) =>
      entry.method === "PUT"
        ? json({
            id: "n1",
            name: "Secret Plan.docx",
            mimeType: DOCX,
            parents: [ROOT.id],
            webViewLink: "https://evil.test/n1",
          })
        : undefined,
    );
    expect(await applyDriveUpload(edgeContext(), item, deps([]))).toEqual({
      effects: "possible",
      fileId: "n1",
      name: "Secret Plan.docx",
      mimeType: DOCX,
    });
  });
});

test("the planned item passes the closed check", async () => {
  const { checkDriveUploadItems } = await import("./googleDriveUpload.ts");
  const items: DriveUploadItem[] = [
    await planned(create({ parentId: PARENT.id, convertTo: "document" })),
    await planned(replace(), { ...SOURCE, mimeType: "application/pdf" }),
  ];
  for (const item of items) expect(checkDriveUploadItems([item])).toBe(true);
});
