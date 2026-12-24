// @vitest-environment jsdom
/**
 * The Google Drive upload card (Task-1713): what it uploads, where, any
 * conversion, the replaced file, and the result link once executed. Links
 * leave only for Drive or Docs pages, and a partial body still renders.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type {
  ApprovalCard as ApprovalCardData,
  GoogleDriveUploadApprovalBody,
} from "@assistant/shared";
import { ApprovalCard } from "./ApprovalCard.tsx";

const attachment = {
  fileName: "Quarterly report.docx",
  mediaType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  size: 2048,
  source: "/home/alex/Quarterly report.docx",
  stagedAttachmentId: "gup-0123456789abcdef",
  sha256: "a".repeat(64),
};

function cardOf(
  body: GoogleDriveUploadApprovalBody,
  extra: Partial<ApprovalCardData> = {},
): ApprovalCardData {
  return {
    renderKind: "approval",
    id: "appr-drive",
    sessionId: "drive-session",
    kind: "googleDriveUpload",
    status: "pending",
    title: "Upload to Google Drive",
    summary: "one file",
    createdAt: Date.now(),
    body,
    ...extra,
  };
}

function render(card: ApprovalCardData) {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<ApprovalCard approval={card} />);
  return container;
}

const links = (container: HTMLElement) =>
  [...container.querySelectorAll("a")].map((a) => [
    a.textContent,
    a.getAttribute("href"),
  ]);

test("a create with conversion shows the file, the name, the folder and the Google type", () => {
  const container = render(
    cardOf({
      kind: "googleDriveUpload",
      items: [
        {
          operation: "create",
          attachment,
          name: "Q4 *final* [x](https://e.x)",
          folder: {
            id: "f1",
            name: "Team folder",
            myDrive: false,
            webViewLink: "https://drive.google.com/drive/folders/f1",
          },
          convertTo: "application/vnd.google-apps.document",
        },
      ],
    }),
  );
  const text = container.textContent ?? "";
  expect(text).toContain("Upload a new file, converted to a Google Doc");
  expect(text).toContain("Quarterly report.docx");
  expect(text).toContain("2.0 KB");
  expect(text).toContain("from /home/alex/Quarterly report.docx");
  expect(text).toContain("Convert to");
  // The name Drive receives is shown literally: no emphasis, no link.
  expect(text).toContain("Q4 *final* [x](https://e.x)");
  expect(container.querySelector("em")).toBeNull();
  expect(links(container)).toEqual([
    ["Team folder", "https://drive.google.com/drive/folders/f1"],
  ]);
  expect(text).toContain("Approve");
});

test("a replace names the target, keeps it, and warns about a type change", () => {
  const container = render(
    cardOf({
      kind: "googleDriveUpload",
      items: [
        {
          operation: "replace",
          attachment,
          target: {
            id: "t1",
            name: "Budget.pdf",
            mimeType: "application/pdf",
            headRevisionId: "r1",
            webViewLink: "https://drive.google.com/file/d/t1/view",
          },
        },
      ],
    }),
  );
  const text = container.textContent ?? "";
  expect(text).toContain("Upload a new version of a Drive file");
  expect(text).toContain("Replaces");
  expect(text).toContain("keeps its name and folder");
  expect(text).toContain(
    "differs from the file's current type (application/pdf)",
  );
  expect(links(container)).toEqual([
    ["Budget.pdf", "https://drive.google.com/file/d/t1/view"],
  ]);
});

test("an executed card links the uploaded file; a foreign link stays text", () => {
  const container = render(
    cardOf(
      {
        kind: "googleDriveUpload",
        items: [
          {
            operation: "create",
            attachment,
            name: "Quarterly report.docx",
            folder: {
              id: "root",
              name: "My Drive",
              myDrive: true,
              webViewLink: "https://evil.example/folder",
            },
            result: {
              fileId: "n1",
              name: "Quarterly report.docx",
              mimeType: attachment.mediaType,
              webViewLink: "https://docs.google.com/document/d/n1/edit",
            },
          },
        ],
      },
      { status: "executed", resultSummary: "Uploaded." },
    ),
  );
  expect(container.textContent).toContain("My Drive");
  expect(links(container)).toContainEqual([
    "Uploaded Quarterly report.docx",
    "https://docs.google.com/document/d/n1/edit",
  ]);
  expect(container.innerHTML).not.toContain("evil.example");
});

test("partial items render without throwing", () => {
  for (const body of [
    { kind: "googleDriveUpload", items: [{}] },
    { kind: "googleDriveUpload", items: [{ operation: "create" }] },
    { kind: "googleDriveUpload", items: [{ operation: "replace" }] },
  ])
    expect(
      render(cardOf(body as unknown as GoogleDriveUploadApprovalBody))
        .textContent,
    ).toContain("Approve");
});
