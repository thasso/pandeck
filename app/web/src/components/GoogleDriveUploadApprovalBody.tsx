/**
 * @widget GoogleDriveUploadApprovalBody
 * @purpose The Google Drive detail of `ApprovalCard`: the one file a
 *   `google_drive_upload` proposal uploads, where it goes (a folder, or the
 *   stored file a new version replaces), any conversion into a Google file,
 *   and once executed, the uploaded file's link.
 * @payload `GoogleDriveUploadApprovalBody` (`ApprovalCard.body`).
 * @useWhen Rendered by `ApprovalCard` for `body.kind === "googleDriveUpload"`.
 */
import type { ReactNode } from "react";
import { Paperclip } from "lucide-react";
import type {
  GoogleDriveUploadApprovalBody as GoogleDriveUploadApprovalBodyData,
  GoogleDriveUploadApprovalItem,
} from "@assistant/shared";
import { formatFileSize } from "../lib/servedFiles.ts";
import { MutationOutcome } from "./JiraIssueApprovalBody.tsx";
import { Markdown } from "./Markdown.tsx";

const GOOGLE_KIND: Record<string, string> = {
  "application/vnd.google-apps.document": "Google Doc",
  "application/vnd.google-apps.spreadsheet": "Google Sheet",
  "application/vnd.google-apps.presentation": "Google Slides",
};

/** Only a Drive or Docs page is offered as a link; anything else stays text. */
function driveLink(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "drive.google.com" ||
        url.hostname === "docs.google.com")
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-2">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-foreground">{children}</span>
    </div>
  );
}

function NamedLink({
  name,
  href,
}: {
  name: string;
  href?: string | undefined;
}) {
  const url = driveLink(href);
  if (!url) return <span className="break-all">{name}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      className="break-all text-primary hover:underline"
    >
      {name}
    </a>
  );
}

export function GoogleDriveUploadApprovalBody({
  body,
}: {
  body: GoogleDriveUploadApprovalBodyData;
}) {
  const items = Array.isArray(body.items) ? body.items : [];
  return (
    <ul className="flex flex-col divide-y divide-border">
      {items.map((item, i) => (
        <li key={i} className="py-2.5 first:pt-0 last:pb-0">
          <UploadItem item={item} />
        </li>
      ))}
    </ul>
  );
}

function UploadItem({ item }: { item: GoogleDriveUploadApprovalItem }) {
  const attachment = item.attachment ?? undefined;
  const facts = attachment
    ? [
        typeof attachment.size === "number"
          ? formatFileSize(attachment.size)
          : null,
        attachment.mediaType,
      ].filter(Boolean)
    : [];
  const replace = item.operation === "replace";
  const converted =
    item.operation === "create" && item.convertTo
      ? (GOOGLE_KIND[item.convertTo] ?? item.convertTo)
      : undefined;
  const mismatch =
    replace &&
    attachment?.mediaType &&
    item.target?.mimeType &&
    attachment.mediaType !== item.target.mimeType
      ? `The upload's type (${attachment.mediaType}) differs from the file's current type (${item.target.mimeType}).`
      : undefined;
  const result = item.result;
  return (
    <div className="space-y-1">
      <div>
        {replace
          ? "Upload a new version of a Drive file"
          : converted
            ? `Upload a new file, converted to a ${converted}`
            : "Upload a new file to Google Drive"}
      </div>
      {attachment ? (
        <div className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Paperclip className="size-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-all font-mono text-foreground">
              {attachment.fileName}
            </span>
            {facts.length ? (
              <span className="text-muted-foreground">{facts.join(" · ")}</span>
            ) : null}
          </div>
          {attachment.source ? (
            <div className="break-all text-muted-foreground">
              from {attachment.source}
            </div>
          ) : null}
        </div>
      ) : null}
      {item.operation === "create" ? (
        <>
          {/* The agent chose this name: agent text renders through Markdown. */}
          {item.name ? (
            <Row label="Name">
              <Markdown text={item.name} inline />
            </Row>
          ) : null}
          {item.folder ? (
            <Row label="Folder">
              <NamedLink
                name={item.folder.name}
                href={item.folder.webViewLink}
              />
            </Row>
          ) : null}
          {converted ? <Row label="Convert to">{converted}</Row> : null}
        </>
      ) : item.target ? (
        <Row label="Replaces">
          <NamedLink name={item.target.name} href={item.target.webViewLink} />
          <span className="text-muted-foreground">
            {" "}
            · keeps its name and folder
          </span>
        </Row>
      ) : null}
      {mismatch ? <p className="text-warning">{mismatch}</p> : null}
      <MutationOutcome
        error={item.error}
        url={driveLink(result?.webViewLink)}
        done={Boolean(result)}
        label={result ? `Uploaded ${result.name}` : ""}
      />
    </div>
  );
}
