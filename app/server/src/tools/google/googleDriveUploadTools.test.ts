/**
 * Local `google_drive_upload` through the public tool, the approval store and
 * the real Drive core (Task-1713 AC1, AC2, AC6, AC8, AC9, AC12), with a fake
 * Google answering by Drive's documented resumable-upload contract.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ApprovalCard } from "@assistant/shared";
import type { ToolCallContext } from "../../mcp/tool.ts";

const googleConfig = vi.hoisted(() => ({
  grantedScopes: ["https://www.googleapis.com/auth/drive"],
}));
const tokenReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true, ...googleConfig }),
  ensureGoogleAccessToken: async () => {
    tokenReads.count += 1;
    return "drive-token";
  },
}));

const { googleDriveUploadTool } = await import("./googleDriveUploadTools.ts");
const {
  approvalsForSession,
  createApproval,
  resolveApproval,
  setApprovalBroadcastForTests,
  subscribePendingApprovalChanges,
} = await import("../../pendingApprovals.ts");
const { listSessionAttachments, resolveSessionAttachment } =
  await import("../../sessionAttachments.ts");
const { NOT_CLIENT_MODE } = await import("../gateway/remoteApply.ts");

const FOLDER = "application/vnd.google-apps.folder";
const BYTES = Buffer.from(Array.from({ length: 3072 }, (_, i) => i % 256));
const CHANGED = Buffer.alloc(BYTES.length, 0x96);
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const SESSION_URI =
  "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture-upload";
const TARGET = {
  id: "target1",
  name: "Budget.pdf",
  mimeType: "application/pdf",
  trashed: false,
  headRevisionId: "rev1",
  capabilities: { canEdit: true },
  webViewLink: "https://drive.google.com/file/d/target1/view",
};

interface Seen {
  method: string;
  url: URL;
  authorization: string | null;
  body?: string;
  bytes?: Buffer;
}

let hostDir: string;
let sessionId: string;
let sessions = 0;
beforeEach(() => {
  hostDir = mkdtempSync(join(tmpdir(), "drive-upload-tools-"));
  sessionId = `drive-upload-${++sessions}`;
  googleConfig.grantedScopes = ["https://www.googleapis.com/auth/drive"];
  tokenReads.count = 0;
  setApprovalBroadcastForTests(() => {});
  // No test reaches a real service: a request before `fakeDrive` fails.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("fixture: no network");
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setApprovalBroadcastForTests(null);
  rmSync(hostDir, { recursive: true, force: true });
});

function hostFile(name = "report.pdf", bytes: Uint8Array = BYTES): string {
  const path = join(hostDir, name);
  writeFileSync(path, bytes);
  return path;
}

function run(item: Record<string, unknown>, items?: unknown[]) {
  return googleDriveUploadTool.execute({ items: items ?? [item] }, {
    session: { sessionId },
    toolCallId: "drive-upload-call",
  } as ToolCallContext);
}

/** Fake Drive: root, one target, a resumable session, an echoing PUT. */
function fakeDrive() {
  const seen: Seen[] = [];
  let metadata: Record<string, unknown> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const entry: Seen = {
        method: init.method ?? "GET",
        url,
        authorization: new Headers(init.headers).get("authorization"),
      };
      if (typeof init.body === "string") entry.body = init.body;
      if (init.body instanceof ReadableStream)
        entry.bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      seen.push(entry);
      const path = url.pathname;
      if (path === "/drive/v3/files/root")
        return Response.json({
          id: "rootId",
          name: "My Drive",
          mimeType: FOLDER,
        });
      if (path === `/drive/v3/files/${TARGET.id}`) return Response.json(TARGET);
      if (path.startsWith("/upload/") && entry.method !== "PUT") {
        metadata = JSON.parse(entry.body ?? "{}");
        return new Response(null, {
          status: 200,
          headers: {
            location:
              entry.method === "PATCH"
                ? SESSION_URI.replace("/files?", `/files/${TARGET.id}?`)
                : SESSION_URI,
          },
        });
      }
      if (entry.method === "PUT")
        return Response.json(
          path.endsWith(TARGET.id)
            ? { ...TARGET, parents: ["rootId"] }
            : {
                id: "newFile",
                name: metadata.name,
                mimeType: "application/pdf",
                parents: metadata.parents ?? ["rootId"],
                webViewLink: "https://drive.google.com/file/d/newFile/view",
              },
        );
      return Response.json({ error: { code: 404 } }, { status: 404 });
    }),
  );
  return seen;
}

function card() {
  const cards = approvalsForSession(sessionId);
  expect(cards).toHaveLength(1);
  const result = cards[0]!;
  assert.ok(result.body.kind === "googleDriveUpload");
  return { ...result, body: result.body };
}

const itemOf = (proposed: ApprovalCard) => {
  assert.ok(proposed.body.kind === "googleDriveUpload");
  return proposed.body.items[0]!;
};

const stagedPath = (proposed: ApprovalCard) => {
  const staged = resolveSessionAttachment(
    sessionId,
    itemOf(proposed).attachment.stagedAttachmentId,
  );
  assert.ok(staged);
  return staged.path;
};

const puts = (seen: Seen[]) => seen.filter(({ method }) => method === "PUT");
const writes = (seen: Seen[]) =>
  seen.filter(({ url }) => url.pathname.startsWith("/upload/"));

describe("google_drive_upload, local", () => {
  test("freezes a host file, then uploads exactly the approved bytes", async () => {
    const seen = fakeDrive();
    const sourcePath = hostFile();
    const answer = await run({ operation: "create", sourcePath });
    expect(answer).toMatchObject({ terminate: true });
    expect(JSON.stringify(answer)).toContain("Nothing has been uploaded yet.");
    const proposed = card();
    expect(proposed.kind).toBe("googleDriveUpload");
    expect(proposed.status).toBe("pending");
    expect(proposed.title).toBe("Upload report.pdf to Google Drive");
    expect(proposed.summary).toBe("report.pdf into My Drive");
    expect(itemOf(proposed)).toEqual({
      operation: "create",
      attachment: {
        fileName: "report.pdf",
        mediaType: "application/pdf",
        size: BYTES.length,
        source: sourcePath,
        stagedAttachmentId: expect.stringMatching(/^gup-[a-f0-9]{16}$/),
        sha256: sha256(BYTES),
      },
      name: "report.pdf",
      folder: { id: "rootId", name: "My Drive", myDrive: true },
    });
    expect(writes(seen)).toEqual([]);
    expect(stagedPath(proposed)).not.toBe(sourcePath);

    // The host file changes after the card; the approved copy still uploads.
    writeFileSync(sourcePath, CHANGED);
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    expect(resolved.status).toBe("executed");
    expect(resolved.resultSummary).toBe("Uploaded report.pdf to Google Drive.");
    expect(resolved.resultUrl).toBe(
      "https://drive.google.com/file/d/newFile/view",
    );
    expect(itemOf(resolved).result).toEqual({
      fileId: "newFile",
      name: "report.pdf",
      mimeType: "application/pdf",
      webViewLink: "https://drive.google.com/file/d/newFile/view",
    });
    const [put] = puts(seen);
    expect(put?.bytes?.equals(BYTES)).toBe(true);
    expect(put?.authorization).toBeNull();
    expect(writes(seen)[0]?.authorization).toBe("Bearer drive-token");
  });

  test("replace names the target and keeps it", async () => {
    const seen = fakeDrive();
    await run({
      operation: "replace",
      sourcePath: hostFile("new budget.pdf"),
      fileId: TARGET.id,
    });
    const proposed = card();
    expect(proposed.title).toBe("Upload a new version of Budget.pdf");
    expect(proposed.summary).toBe(
      "new budget.pdf replaces the contents of Budget.pdf",
    );
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    expect(resolved.status).toBe("executed");
    expect(resolved.resultSummary).toBe(
      "Uploaded a new version of Budget.pdf.",
    );
    expect(writes(seen)[0]).toMatchObject({ method: "PATCH", body: "{}" });
  });

  test("a staged copy changed after the card is refused with nothing sent", async () => {
    const seen = fakeDrive();
    await run({ operation: "create", sourcePath: hostFile() });
    const proposed = card();
    writeFileSync(stagedPath(proposed), CHANGED);
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    expect(resolved.status).toBe("failed");
    expect(resolved.error).toBe(
      "The file proposed for report.pdf changed after it was approved for upload. Propose the upload again.",
    );
    expect(writes(seen)).toEqual([]);
  });

  test("without the Drive scope: no card, no copy, no request, at prepare and at apply", async () => {
    const seen = fakeDrive();
    googleConfig.grantedScopes = [
      "https://www.googleapis.com/auth/drive.readonly",
    ];
    await expect(
      run({ operation: "create", sourcePath: hostFile() }),
    ).rejects.toThrow(
      "Google Drive upload permission is not granted. Reauthorize Google Workspace in Settings before preparing an upload approval.",
    );
    expect(approvalsForSession(sessionId)).toEqual([]);
    expect(listSessionAttachments(sessionId)).toEqual([]);
    expect(seen).toEqual([]);

    googleConfig.grantedScopes = ["https://www.googleapis.com/auth/drive"];
    await run({ operation: "create", sourcePath: hostFile() });
    const before = seen.length;
    googleConfig.grantedScopes = [];
    const { card: resolved } = await resolveApproval(card().id, "approved");
    expect(resolved.status).toBe("failed");
    expect(resolved.error).toBe(
      "Google Drive upload permission is no longer granted. Reauthorize Google Workspace in Settings, then prepare a new upload approval.",
    );
    expect(seen).toHaveLength(before);
  });

  test.each<[string, () => Record<string, unknown>, () => string]>([
    [
      "both sources",
      () => ({ sourcePath: hostFile(), sourceAttachmentId: "a1" }),
      () =>
        "google_drive_upload needs exactly one of sourceAttachmentId or sourcePath.",
    ],
    [
      "neither source",
      () => ({}),
      () =>
        "google_drive_upload needs exactly one of sourceAttachmentId or sourcePath.",
    ],
    [
      "a relative path",
      () => ({ sourcePath: "report.pdf" }),
      () => "sourcePath must be an absolute path on this host.",
    ],
    [
      "a directory",
      () => {
        mkdirSync(join(hostDir, "dir"));
        return { sourcePath: join(hostDir, "dir") };
      },
      () => `"${join(hostDir, "dir")}" is not a file.`,
    ],
    [
      "an empty file",
      () => ({ sourcePath: hostFile("empty.pdf", Buffer.alloc(0)) }),
      () => `"${join(hostDir, "empty.pdf")}" is empty.`,
    ],
    [
      "a file past 100 MiB",
      () => {
        const sourcePath = hostFile("huge.bin");
        truncateSync(sourcePath, 104_857_601);
        return { sourcePath };
      },
      () =>
        `"${join(hostDir, "huge.bin")}" is larger than 104857600 bytes; attachments above that are not uploaded.`,
    ],
  ])(
    "refuses %s before any copy or request",
    async (_name, source, message) => {
      const seen = fakeDrive();
      await expect(
        run({ operation: "create", ...source() }),
      ).rejects.toHaveProperty("message", message());
      expect(approvalsForSession(sessionId)).toEqual([]);
      expect(listSessionAttachments(sessionId)).toEqual([]);
      expect(seen).toEqual([]);
    },
  );

  test("refuses two items", async () => {
    const seen = fakeDrive();
    const item = { operation: "create", sourcePath: hostFile() };
    await expect(run(item, [item, item])).rejects.toThrow(
      "google_drive_upload takes exactly one item in items.",
    );
    expect(seen).toEqual([]);
  });

  test("accepts exactly 100 MiB", async () => {
    fakeDrive();
    const sourcePath = hostFile("limit.bin");
    truncateSync(sourcePath, 104_857_600);
    await run({ operation: "create", sourcePath });
    expect(itemOf(card()).attachment.size).toBe(104_857_600);
  });

  test("a Drive refusal at prepare discards the copy and makes no card", async () => {
    const seen = fakeDrive();
    await expect(
      run({ operation: "replace", sourcePath: hostFile(), fileId: "missing" }),
    ).rejects.toThrow(/^The Drive file missing was not found/);
    expect(approvalsForSession(sessionId)).toEqual([]);
    expect(listSessionAttachments(sessionId)).toEqual([]);
    expect(writes(seen)).toEqual([]);
  });

  test("a throwing post-insert listener keeps the committed card's copy", async () => {
    const seen = fakeDrive();
    const notifyFailed = new Error("fixture notification failed");
    const unsubscribe = subscribePendingApprovalChanges((id) => {
      if (id === sessionId) throw notifyFailed;
    });
    try {
      await expect(
        run({ operation: "create", sourcePath: hostFile() }),
      ).rejects.toBe(notifyFailed);
    } finally {
      unsubscribe();
    }
    const proposed = card();
    expect(readFileSync(stagedPath(proposed)).equals(BYTES)).toBe(true);
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    expect(resolved.status).toBe("executed");
    expect(puts(seen)[0]?.bytes?.equals(BYTES)).toBe(true);
  });

  test("a gateway-prepared card never applies with the local credential", async () => {
    let seen = fakeDrive();
    await run({ operation: "create", sourcePath: hostFile() });
    const local = card();
    seen = fakeDrive();
    tokenReads.count = 0;
    const gatewayCard = createApproval({
      sessionId,
      kind: "googleDriveUpload",
      title: local.title,
      ...(local.summary !== undefined ? { summary: local.summary } : {}),
      body: local.body,
      context: { via: "gateway" },
    });
    const { card: resolved } = await resolveApproval(
      gatewayCard.id,
      "approved",
    );
    expect(resolved.status).toBe("failed");
    expect(resolved.error).toBe(NOT_CLIENT_MODE);
    expect(tokenReads.count).toBe(0);
    expect(seen).toEqual([]);
  });
});
