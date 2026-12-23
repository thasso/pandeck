/** The Drive upload leaf (Task-1713): arguments, closed checks, links and texts. */
import { describe, expect, test } from "vitest";
import {
  DRIVE_UPLOAD_EDGE_TEXT,
  DRIVE_UPLOAD_MAX_BYTES,
  checkDriveFileAnswer,
  checkDriveUploadItems,
  checkDriveUploadParams,
  checkDriveUploadRecord,
  driveUploadResultOf,
  driveUploadSummary,
  driveUploadTitle,
  isDriveResultLink,
  shownDriveName,
  summarizeDriveUpload,
  type DriveUploadItem,
} from "./googleDriveUpload.ts";

const ATTACHMENT = {
  fileName: "report.docx",
  mediaType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  size: 2048,
  source: "/home/alex/report.docx",
  stagedAttachmentId: "gup-0011223344556677",
  sha256: "0".repeat(64),
};

const CREATE: DriveUploadItem = {
  operation: "create",
  attachment: ATTACHMENT,
  name: "report",
  folder: { id: "root-id", name: "My Drive", myDrive: true },
  convertTo: "application/vnd.google-apps.document",
};

const REPLACE: DriveUploadItem = {
  operation: "replace",
  attachment: {
    ...ATTACHMENT,
    fileName: "new.pdf",
    mediaType: "application/pdf",
  },
  target: {
    id: "file-1",
    name: "Q3.pdf",
    mimeType: "application/pdf",
    headRevisionId: "rev-1",
    webViewLink: "https://drive.google.com/file/d/file-1/view",
  },
};

describe("checkDriveUploadParams", () => {
  const source = { sourcePath: "/tmp/a.txt" };
  test.each<[unknown, string]>([
    [{}, "google_drive_upload takes exactly one item in items."],
    [{ items: [] }, "google_drive_upload takes exactly one item in items."],
    [
      {
        items: [
          { operation: "create", ...source },
          { operation: "create", ...source },
        ],
      },
      "google_drive_upload takes exactly one item in items.",
    ],
    [
      { items: [{ operation: "delete", ...source }] },
      'operation must be "create" or "replace".',
    ],
    [
      { items: [{ operation: "create" }] },
      "google_drive_upload needs exactly one of sourceAttachmentId or sourcePath.",
    ],
    [
      {
        items: [{ operation: "create", ...source, sourceAttachmentId: "att" }],
      },
      "google_drive_upload needs exactly one of sourceAttachmentId or sourcePath.",
    ],
    [
      { items: [{ operation: "replace", ...source }] },
      "replace needs fileId, the Drive file to replace.",
    ],
    ...(["name", "parentId", "convertTo"] as const).map(
      (key): [unknown, string] => [
        {
          items: [
            { operation: "replace", ...source, fileId: "f", [key]: "document" },
          ],
        },
        "replace keeps the file's name and folder; google_drive_upload does not rename, move or convert an existing file.",
      ],
    ),
    [
      { items: [{ operation: "create", ...source, fileId: "f" }] },
      "create makes a new file and takes no fileId; use replace to upload a new version.",
    ],
    [
      { items: [{ operation: "create", ...source, convertTo: "pdf" }] },
      'convertTo must be "document", "spreadsheet" or "presentation".',
    ],
    [
      { items: [{ operation: "create", sourcePath: 7 }] },
      "sourcePath must be a string.",
    ],
  ])("refuses %j", (params, message) => {
    expect(() => checkDriveUploadParams(params)).toThrow(message);
  });

  test("keeps exactly what each operation admits", () => {
    expect(
      checkDriveUploadParams({
        items: [
          {
            operation: "create",
            sourceAttachmentId: "att-1",
            parentId: "folder",
            name: "Name",
            convertTo: "spreadsheet",
          },
        ],
      }),
    ).toEqual({
      operation: "create",
      sourceAttachmentId: "att-1",
      parentId: "folder",
      name: "Name",
      convertTo: "spreadsheet",
    });
    expect(
      checkDriveUploadParams({
        items: [
          { operation: "replace", sourcePath: "/x", fileId: "f", name: "" },
        ],
      }),
    ).toEqual({ operation: "replace", sourcePath: "/x", fileId: "f" });
  });
});

describe("checkDriveUploadItems", () => {
  test("accepts one create and one replace", () => {
    expect(checkDriveUploadItems([CREATE])).toBe(true);
    expect(checkDriveUploadItems([REPLACE])).toBe(true);
  });

  test.each<[string, unknown]>([
    ["no item", []],
    ["two items", [CREATE, CREATE]],
    ["an unknown key", [{ ...CREATE, extra: 1 }]],
    [
      "a result",
      [{ ...CREATE, result: { fileId: "x", name: "x", mimeType: "a/b" } }],
    ],
    ["an error", [{ ...CREATE, error: "x" }]],
    ["a replace with a folder", [{ ...REPLACE, folder: CREATE.folder }]],
    [
      "a create with a target",
      [{ ...CREATE, target: (REPLACE as { target: unknown }).target }],
    ],
    ["a bad id", [{ ...CREATE, folder: { ...CREATE.folder, id: "a/b" } }]],
    ["an empty name", [{ ...CREATE, name: "" }]],
    ["an untrimmed name", [{ ...CREATE, name: " x" }]],
    ["a control in a name", [{ ...CREATE, name: "a\u0007b" }]],
    ["a lone surrogate", [{ ...CREATE, name: "a\uD800" }]],
    ["a long name", [{ ...CREATE, name: "x".repeat(1025) }]],
    [
      "an empty source",
      [{ ...CREATE, attachment: { ...ATTACHMENT, size: 0 } }],
    ],
    [
      "a source over 100 MiB",
      [
        {
          ...CREATE,
          attachment: { ...ATTACHMENT, size: DRIVE_UPLOAD_MAX_BYTES + 1 },
        },
      ],
    ],
    [
      "a bad digest",
      [{ ...CREATE, attachment: { ...ATTACHMENT, sha256: "A".repeat(64) } }],
    ],
    [
      "a bad media type",
      [{ ...CREATE, attachment: { ...ATTACHMENT, mediaType: "text" } }],
    ],
    ["an unknown conversion", [{ ...CREATE, convertTo: "application/pdf" }]],
    [
      "a foreign folder link",
      [
        {
          ...CREATE,
          folder: { ...CREATE.folder, webViewLink: "https://evil.test/" },
        },
      ],
    ],
    [
      "a Workspace replace target",
      [
        {
          ...REPLACE,
          target: {
            ...(REPLACE as { target: object }).target,
            mimeType: "application/vnd.google-apps.document",
          },
        },
      ],
    ],
    [
      "a bad revision",
      [
        {
          ...REPLACE,
          target: {
            ...(REPLACE as { target: object }).target,
            headRevisionId: "a b",
          },
        },
      ],
    ],
  ])("refuses %s", (_name, value) => {
    expect(checkDriveUploadItems(value)).toBe(false);
  });

  test("the size limit is inclusive", () => {
    expect(
      checkDriveUploadItems([
        {
          ...CREATE,
          attachment: { ...ATTACHMENT, size: DRIVE_UPLOAD_MAX_BYTES },
        },
      ]),
    ).toBe(true);
  });
});

describe("raw answer and wire record", () => {
  test("checkDriveFileAnswer reads Google's raw id and parents, ignoring extra keys", () => {
    expect(
      checkDriveFileAnswer({
        kind: "drive#file",
        id: "f",
        name: "n",
        mimeType: "a/b",
        parents: ["p"],
      }),
    ).toBe(true);
    for (const bad of [
      null,
      [],
      { id: 1, name: "n", mimeType: "a/b" },
      { id: "f", mimeType: "a/b" },
      { id: "f", name: "n", mimeType: "a/b", parents: [1] },
      { id: "f", name: "n", mimeType: "a/b", webViewLink: 5 },
    ])
      expect(checkDriveFileAnswer(bad)).toBe(false);
  });

  test("checkDriveUploadRecord is closed over the wire record and the item", () => {
    const record = {
      effects: "possible",
      fileId: "doc-1",
      name: "report",
      mimeType: "application/vnd.google-apps.document",
      webViewLink: "https://docs.google.com/document/d/doc-1/edit",
    };
    expect(checkDriveUploadRecord(record, CREATE)).toBe(true);
    // The raw form is not a record.
    expect(
      checkDriveUploadRecord(
        { id: "doc-1", name: "report", mimeType: record.mimeType },
        CREATE,
      ),
    ).toBe(false);
    expect(checkDriveUploadRecord({ ...record, parents: ["p"] }, CREATE)).toBe(
      false,
    );
    expect(checkDriveUploadRecord({ ...record, effects: "none" }, CREATE)).toBe(
      false,
    );
    // A conversion must have produced the Google type.
    expect(
      checkDriveUploadRecord({ ...record, mimeType: "text/plain" }, CREATE),
    ).toBe(false);
    // A replace keeps the target's id.
    const replaced = {
      ...record,
      fileId: "file-1",
      mimeType: "application/pdf",
    };
    expect(checkDriveUploadRecord(replaced, REPLACE)).toBe(true);
    expect(
      checkDriveUploadRecord({ ...replaced, fileId: "other" }, REPLACE),
    ).toBe(false);
    expect(driveUploadResultOf(replaced as never)).toEqual({
      fileId: "file-1",
      name: "report",
      mimeType: "application/pdf",
      webViewLink: record.webViewLink,
    });
  });
});

test("isDriveResultLink keeps only Drive and Docs over https", () => {
  for (const ok of [
    "https://drive.google.com/file/d/x/view",
    "https://docs.google.com/document/d/x/edit",
  ])
    expect(isDriveResultLink(ok)).toBe(true);
  for (const bad of [
    "http://drive.google.com/file/d/x",
    "https://evil.test/file",
    "https://drive.google.com.evil.test/",
    "https://user@drive.google.com/x",
    "https://drive.google.com:8443/x",
    `https://drive.google.com/${"x".repeat(2049)}`,
    "not a url",
    7,
  ])
    expect(isDriveResultLink(bad)).toBe(false);
});

test("shownDriveName cleans and cuts Google's names", () => {
  expect(shownDriveName(" a\tb ", "f")).toBe("a b");
  expect(shownDriveName("  ", "fallback")).toBe("fallback");
  const cut = shownDriveName("x".repeat(2000), "f");
  expect(cut).toHaveLength(1024);
  expect(cut.endsWith("…")).toBe(true);
});

test("titles, summaries and result texts", () => {
  expect(driveUploadTitle(CREATE)).toBe(
    "Upload report to Google Drive as a Google Doc",
  );
  expect(driveUploadSummary(CREATE)).toBe("report.docx into My Drive");
  expect(driveUploadTitle(REPLACE)).toBe("Upload a new version of Q3.pdf");
  expect(driveUploadSummary(REPLACE)).toBe(
    "new.pdf replaces the contents of Q3.pdf",
  );
  const result = { fileId: "x", name: "Q3.pdf", mimeType: "application/pdf" };
  expect(summarizeDriveUpload(REPLACE, result)).toBe(
    "Uploaded a new version of Q3.pdf.",
  );
  expect(summarizeDriveUpload(CREATE, { ...result, name: "report" })).toBe(
    "Uploaded report to Google Drive as a Google Doc.",
  );
  const { convertTo: _, ...plain } = CREATE as Extract<
    DriveUploadItem,
    { operation: "create" }
  >;
  expect(summarizeDriveUpload(plain, { ...result, name: "r.docx" })).toBe(
    "Uploaded r.docx to Google Drive.",
  );
});

test("every edge text says nothing was written or to check Drive", () => {
  for (const [code, text] of Object.entries(DRIVE_UPLOAD_EDGE_TEXT))
    expect(
      /nothing was written|Check Drive/i.test(text),
      `${code}: ${text}`,
    ).toBe(true);
});
