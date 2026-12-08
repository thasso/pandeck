/**
 * The client-mode file tool's own checks (Task-1441 P7a, H3), over a stub
 * port: the gate before and after the call, E from the listing and the
 * call's limit argument, each refusal's fixed text, and the Confluence,
 * GitHub and Google Drive adapters' exact file texts (G4 step 6, R6b,
 * Task-1576 D-STAGE). Nothing refused is staged.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "vitest";
import { updateConfluenceSettings } from "../../confluenceSettings.ts";
import {
  RemoteToolRefusal,
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  markDisconnected,
  type RemoteFileAnswer,
} from "../../remoteTools.ts";
import { listSessionAttachments } from "../../sessionAttachments.ts";
import { CONFLUENCE_DOWNLOAD_URL_MAX_CHARS } from "../../confluenceDownload.ts";
import {
  GITHUB_DOWNLOAD_DESCRIPTION,
  GITHUB_DOWNLOAD_SCHEMA,
  githubDownloadResult,
} from "../../githubDownload.ts";
import { updateGithubSettings } from "../../githubSettings.ts";
import {
  GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
  GATEWAY_DRIVE_DOWNLOAD_SCHEMA,
} from "../../googleDriveDownload.ts";
import { updateGoogleSettings } from "../../googleSettings.ts";
import { listSessionArtifacts } from "../../mcp/toolGroups/packRuntime.ts";
import { FILE_ADAPTERS, effectiveFileBytes } from "./remoteFiles.ts";
import {
  DISABLED,
  FILE_BUSY_HERE,
  FILE_CORRUPTED,
  NO_TOOLS,
  UNEXPECTED_FILE_ANSWER,
  UNREACHABLE,
} from "./remoteReadRules.ts";
import { remoteToolsFor } from "./remoteToolGroup.ts";

const MiB = 1024 * 1024;
const NAME = "confluence_download_attachment";

const listed = (file: Record<string, unknown> = {}) => ({
  name: NAME,
  description: "ignored",
  inputSchema: { type: "object" },
  effect: "read",
  actionKey: "confluence:read",
  file: {
    limitParam: "maxBytes",
    defaultBytes: 50 * MiB,
    maxBytes: 100 * MiB,
    ...file,
  },
});

const FIELDS = {
  status: "saved_attachment",
  pageId: "123",
  attachment: {
    id: "att1",
    title: "a.txt",
    mediaType: null,
    fileSize: 5,
    version: 3,
    downloadUrl: "https://example.atlassian.net/wiki/download/a.txt",
  },
};

const fileAnswer = (text: unknown = FIELDS): RemoteFileAnswer => ({
  kind: "file",
  text: typeof text === "string" ? text : JSON.stringify(text),
  file: { name: "a.txt", mimeType: "", size: 5, sha256: "0".repeat(64) },
  bytes: new TextEncoder().encode("hello"),
});

interface Seen {
  maxBytes: number;
  args: Record<string, unknown>;
}
let seen: Seen[] = [];
let respond: (use: (answer: RemoteFileAnswer) => unknown) => Promise<unknown>;
let uninstall = () => {};

beforeEach(() => {
  seen = [];
  respond = (use) => Promise.resolve(use(fileAnswer()));
  uninstall = installRemoteToolPort({
    call: () => Promise.reject(new Error("unused")),
    prepare: () => Promise.reject(new Error("unused")),
    apply: () => Promise.reject(new Error("unused")),
    uploads: {
      open: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      release: () => {},
    },
    callFile: (_name, args, _signal, expect, use) => {
      seen.push({ maxBytes: expect.maxBytes, args });
      return respond(use as never) as never;
    },
  });
  applyListing(acceptRemoteTools([listed()]));
  updateConfluenceSettings({ enabled: true });
});

afterEach(() => {
  updateConfluenceSettings({ enabled: false });
  uninstall();
});

const tool = () => {
  const found = remoteToolsFor("confluence").find((t) => t.name === NAME);
  assert.ok(found);
  return found;
};

let sessions = 0;
const run = async (args: Record<string, unknown>, signal?: AbortSignal) => {
  const sessionId = `p7a-files-${sessions++}`;
  const attempt = tool().execute(args, {
    session: { sessionId },
    ...(signal ? { signal } : {}),
  } as never);
  return { attempt, staged: () => listSessionAttachments(sessionId) };
};

test("a file answer is staged once and answered in the local tool's shape", async () => {
  const { attempt, staged } = await run({ attachmentId: "att1" });
  const result = await attempt;
  const [record] = staged();
  assert.ok(record);
  assert.equal(staged().length, 1);
  assert.equal(record.mimeType, "text/plain");
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.equal(
    text,
    JSON.stringify(
      {
        ...FIELDS,
        sessionAttachment: {
          id: record.id,
          name: record.name,
          mimeType: record.mimeType,
          size: record.size,
          path: record.path,
        },
      },
      null,
      2,
    ),
  );
});

test("E is the listing's maxBytes and the call's maxBytes, clamped and truncated as the local tool's", () => {
  const limits = {
    limitParam: "maxBytes",
    defaultBytes: 50 * MiB,
    maxBytes: 100 * MiB,
  };
  const cases: Array<[unknown, number]> = [
    [undefined, 50 * MiB],
    [Number.NaN, 50 * MiB],
    [Number.POSITIVE_INFINITY, 50 * MiB],
    ["1024", 50 * MiB],
    [0, 1],
    [-5, 1],
    [1.9, 1],
    [4096.7, 4096],
    [200 * MiB, 100 * MiB],
  ];
  for (const [asked, expected] of cases)
    assert.equal(
      effectiveFileBytes(
        NAME,
        limits,
        asked === undefined ? {} : { maxBytes: asked },
      ),
      expected,
      String(asked),
    );
  // A smaller listing cap wins; another argument is not the limit.
  assert.equal(
    effectiveFileBytes(NAME, { ...limits, maxBytes: 10 }, { maxBytes: 50 }),
    10,
  );
  assert.equal(
    effectiveFileBytes(NAME, limits, { maxDownloadBytes: 5 }),
    50 * MiB,
  );
});

test("the call carries E and the agent's arguments", async () => {
  applyListing(acceptRemoteTools([listed({ maxBytes: 64, defaultBytes: 32 })]));
  await (
    await run({ attachmentId: "att1" })
  ).attempt;
  await (
    await run({ attachmentId: "att1", maxBytes: 1000 })
  ).attempt;
  assert.deepEqual(seen, [
    { maxBytes: 32, args: { attachmentId: "att1" } },
    { maxBytes: 64, args: { attachmentId: "att1", maxBytes: 1000 } },
  ]);
});

test("the gate before the call: off, unlisted or disconnected sends nothing", async () => {
  updateConfluenceSettings({ enabled: false });
  await assert.rejects((await run({})).attempt, {
    message: DISABLED.confluence,
  });
  updateConfluenceSettings({ enabled: true });
  const captured = tool();
  applyListing(acceptRemoteTools([]));
  await assert.rejects(
    captured.execute({}, { session: { sessionId: "p7a-unlisted" } } as never),
    { message: `The gateway no longer offers ${NAME}.` },
  );
  applyListing(acceptRemoteTools([listed()]));
  markDisconnected();
  await assert.rejects(
    captured.execute({}, { session: { sessionId: "p7a-gone" } } as never),
    { message: UNREACHABLE },
  );
  assert.deepEqual(seen, []);
});

test("the gate on the answer: Confluence turned off, the tool relisted with other limits, or the caller gone stages nothing", async () => {
  const cases: Array<[() => void, string, AbortController?]> = [
    [() => updateConfluenceSettings({ enabled: false }), DISABLED.confluence],
    [
      () => applyListing(acceptRemoteTools([listed({ maxBytes: 99 * MiB })])),
      `The gateway no longer offers ${NAME}.`,
    ],
    [
      () => applyListing(acceptRemoteTools([])),
      `The gateway no longer offers ${NAME}.`,
    ],
  ];
  for (const [change, message] of cases) {
    applyListing(acceptRemoteTools([listed()]));
    updateConfluenceSettings({ enabled: true });
    respond = (use) => {
      change();
      return Promise.resolve(use(fileAnswer()));
    };
    const { attempt, staged } = await run({});
    await assert.rejects(attempt, { message });
    assert.deepEqual(staged(), [], message);
  }
  // The abort fence: the caller left after the answer was decoded.
  applyListing(acceptRemoteTools([listed()]));
  updateConfluenceSettings({ enabled: true });
  const caller = new AbortController();
  respond = (use) => {
    caller.abort();
    return Promise.resolve(use(fileAnswer()));
  };
  const { attempt, staged } = await run({}, caller.signal);
  await assert.rejects(attempt, { message: "The call was cancelled." });
  assert.deepEqual(staged(), []);
});

test("each link refusal is this server's fixed text", async () => {
  const cases: Array<[string, string]> = [
    ["file_busy", FILE_BUSY_HERE],
    ["corrupted_file", FILE_CORRUPTED],
    ["unexpected_file", UNEXPECTED_FILE_ANSWER],
    ["tools_unavailable", NO_TOOLS],
    ["gateway_unavailable", UNREACHABLE],
  ];
  for (const [code, message] of cases) {
    respond = () => Promise.reject(new RemoteToolRefusal(code as "file_busy"));
    await assert.rejects((await run({})).attempt, { message }, code);
  }
});

test("the edge's failure and a plain answer: the edge's text passes, a plain success is refused", async () => {
  respond = (use) =>
    Promise.resolve(
      use({ kind: "failure", code: "tool_error", message: "Edge words." }),
    );
  await assert.rejects((await run({})).attempt, { message: "Edge words." });
  respond = (use) =>
    Promise.resolve(use({ kind: "failure", code: "timeout", message: "" }));
  await assert.rejects((await run({})).attempt, {
    message: "The gateway tool timed out.",
  });
  respond = (use) => Promise.resolve(use({ kind: "plain", text: "{}" }));
  const { attempt, staged } = await run({});
  await assert.rejects(attempt, { message: UNEXPECTED_FILE_ANSWER });
  assert.deepEqual(staged(), []);
});

test("the Confluence file text is checked exactly: each extra, missing or out-of-bounds field refuses it", () => {
  const { validateFileText } = FILE_ADAPTERS[NAME].adapter;
  assert.deepEqual(validateFileText(JSON.stringify(FIELDS)), {
    pageId: FIELDS.pageId,
    attachment: FIELDS.attachment,
  });
  // Every nullable field may be null.
  assert.ok(
    validateFileText(
      JSON.stringify({
        ...FIELDS,
        pageId: null,
        attachment: {
          ...FIELDS.attachment,
          mediaType: null,
          fileSize: null,
          version: null,
          downloadUrl: null,
        },
      }),
    ),
  );
  const att = (patch: Record<string, unknown>) => ({
    ...FIELDS,
    attachment: { ...FIELDS.attachment, ...patch },
  });
  const refused: Array<[string, unknown]> = [
    ["not JSON", "{"],
    ["an array", [FIELDS]],
    ["an extra key", { ...FIELDS, extra: 1 }],
    ["no pageId", { status: FIELDS.status, attachment: FIELDS.attachment }],
    ["another status", { ...FIELDS, status: "saved" }],
    ["a long pageId", { ...FIELDS, pageId: "1".repeat(65) }],
    ["a numeric pageId", { ...FIELDS, pageId: 123 }],
    ["an attachment extra key", att({ extra: 1 })],
    ["a long id", att({ id: "a".repeat(65) })],
    ["a long title", att({ title: "t".repeat(1025) })],
    ["a long mediaType", att({ mediaType: "m".repeat(1025) })],
    ["a fractional fileSize (R6b)", att({ fileSize: 1.5 })],
    ["a negative fileSize", att({ fileSize: -1 })],
    ["a fractional version", att({ version: 2.5 })],
    [
      "an http downloadUrl",
      att({ downloadUrl: "http://example.atlassian.net/x" }),
    ],
    [
      "a downloadUrl one over the bound",
      att({
        downloadUrl: `https://${"u".repeat(CONFLUENCE_DOWNLOAD_URL_MAX_CHARS - 7)}`,
      }),
    ],
  ];
  for (const [label, value] of refused)
    assert.equal(
      validateFileText(
        typeof value === "string" ? value : JSON.stringify(value),
      ),
      undefined,
      label,
    );
  // The bounds themselves are inside.
  assert.ok(
    validateFileText(
      JSON.stringify({
        ...att({
          id: "a".repeat(64),
          title: "t".repeat(1024),
          downloadUrl: `https://${"u".repeat(CONFLUENCE_DOWNLOAD_URL_MAX_CHARS - 8)}`,
        }),
        pageId: "1".repeat(64),
      }),
    ),
  );
});

// --- github_download_file (Task-1566 plan-v03 §6, V6b) ----------------------

const GITHUB_NAME = "github_download_file";
const GITHUB_SHA = "a".repeat(40);
const GITHUB_FIELDS = {
  status: "saved_file",
  repository: "acme/app",
  path: "img/logo.png",
  ref: null,
  sha: GITHUB_SHA,
  size: 5,
  lfsPointer: false,
};

const githubListed = () => ({
  name: GITHUB_NAME,
  description: "ignored",
  inputSchema: { type: "object" },
  effect: "read",
  actionKey: "github:read",
  file: { limitParam: "maxBytes", defaultBytes: 25 * MiB, maxBytes: 100 * MiB },
});

const githubAnswer = (text: unknown = GITHUB_FIELDS): RemoteFileAnswer => ({
  kind: "file",
  text: typeof text === "string" ? text : JSON.stringify(text),
  file: { name: "logo.png", mimeType: "", size: 5, sha256: "0".repeat(64) },
  bytes: new TextEncoder().encode("hello"),
});

test("GitHub: a file answer is staged once as a github attachment, in the local tool's shape", async () => {
  applyListing(acceptRemoteTools([listed(), githubListed()]));
  updateGithubSettings({ enabled: true });
  try {
    respond = (use) => Promise.resolve(use(githubAnswer()));
    const found = remoteToolsFor("github").find((t) => t.name === GITHUB_NAME);
    assert.ok(found, "gateway-github lists the download");
    assert.equal(found.parameters, GITHUB_DOWNLOAD_SCHEMA);
    assert.equal(found.description, GITHUB_DOWNLOAD_DESCRIPTION);
    const sessionId = `t1566-files-${sessions++}`;
    const result = await found.execute(
      { repo: "acme/app", path: "img/logo.png", maxBytes: 10 ** 12 },
      { session: { sessionId } } as never,
    );
    // E clamped to the listing's 100 MiB.
    assert.equal(seen.at(-1)?.maxBytes, 100 * MiB);
    const records = listSessionAttachments(sessionId);
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record!.source, "github");
    assert.equal(record!.name, "logo.png");
    assert.equal(record!.mimeType, "image/png");
    const text =
      result.content[0]?.type === "text" ? result.content[0].text : "";
    // The local twin's builder, so both modes answer the same shape.
    assert.equal(
      text,
      JSON.stringify(
        githubDownloadResult(GITHUB_FIELDS as never, record!),
        null,
        2,
      ),
    );
    assert.deepEqual(Object.keys(JSON.parse(text)), [
      ...Object.keys(GITHUB_FIELDS),
      "sessionAttachment",
    ]);
  } finally {
    updateGithubSettings({ enabled: false });
  }
});

test("GitHub: the file text is checked exactly; each refusal stages nothing", async () => {
  const { validateFileText } = FILE_ADAPTERS[GITHUB_NAME].adapter;
  assert.deepEqual(
    validateFileText(JSON.stringify(GITHUB_FIELDS)),
    GITHUB_FIELDS,
  );
  assert.deepEqual(
    validateFileText(JSON.stringify({ ...GITHUB_FIELDS, ref: "main" })),
    { ...GITHUB_FIELDS, ref: "main" },
  );
  const { status: _status, ...noStatus } = GITHUB_FIELDS;
  const refused: Array<[string, unknown]> = [
    ["not JSON", "{"],
    ["an array", [GITHUB_FIELDS]],
    ["an extra key", { ...GITHUB_FIELDS, download_url: "https://x" }],
    ["a missing key", noStatus],
    ["another status", { ...GITHUB_FIELDS, status: "saved_attachment" }],
    ["a non-hex sha", { ...GITHUB_FIELDS, sha: "g".repeat(40) }],
    ["an upper-case sha", { ...GITHUB_FIELDS, sha: "A".repeat(40) }],
    ["a short sha", { ...GITHUB_FIELDS, sha: "a".repeat(39) }],
    ["an oversize path", { ...GITHUB_FIELDS, path: "p".repeat(4097) }],
    ["an empty path", { ...GITHUB_FIELDS, path: "" }],
    [
      "an oversize repository",
      { ...GITHUB_FIELDS, repository: "r".repeat(202) },
    ],
    ["an oversize ref", { ...GITHUB_FIELDS, ref: "r".repeat(256) }],
    ["a fractional size", { ...GITHUB_FIELDS, size: 1.5 }],
    ["a negative size", { ...GITHUB_FIELDS, size: -1 }],
    ["a string lfsPointer", { ...GITHUB_FIELDS, lfsPointer: "false" }],
  ];
  for (const [label, value] of refused)
    assert.equal(
      validateFileText(
        typeof value === "string" ? value : JSON.stringify(value),
      ),
      undefined,
      label,
    );
  // Through the tool: an extra key is refused and nothing is staged.
  applyListing(acceptRemoteTools([listed(), githubListed()]));
  updateGithubSettings({ enabled: true });
  try {
    respond = (use) =>
      Promise.resolve(use(githubAnswer({ ...GITHUB_FIELDS, extra: 1 })));
    const found = remoteToolsFor("github").find((t) => t.name === GITHUB_NAME)!;
    const sessionId = `t1566-files-${sessions++}`;
    await assert.rejects(
      found.execute({ repo: "acme/app", path: "img/logo.png" }, {
        session: { sessionId },
      } as never),
      { message: UNEXPECTED_FILE_ANSWER },
    );
    assert.deepEqual(listSessionAttachments(sessionId), []);
  } finally {
    updateGithubSettings({ enabled: false });
  }
});

// --- google_drive_download (Task-1576 AC13, D-STAGE) -------------------------

const DRIVE_NAME = "google_drive_download";
const DRIVE_FILE = {
  id: "pdf-1",
  name: "plan.pdf",
  mimeType: "application/pdf",
  webViewLink: "https://drive.google.com/file/d/pdf-1/view",
  modifiedTime: "2026-12-01T09:30:00.000Z",
  size: "5",
};
const DRIVE_FIELDS = {
  status: "downloaded_file",
  driveFile: DRIVE_FILE,
  exportMimeType: null,
  sourceBytes: 5,
};

const driveListed = () => ({
  name: DRIVE_NAME,
  description: "ignored",
  inputSchema: { type: "object" },
  effect: "read",
  actionKey: "google:drive_download",
  file: {
    limitParam: "maxDownloadBytes",
    defaultBytes: 50 * MiB,
    maxBytes: 100 * MiB,
  },
});

const driveAnswer = (
  text: unknown = DRIVE_FIELDS,
  file: { name?: string; mimeType?: string } = {},
): RemoteFileAnswer => ({
  kind: "file",
  text: typeof text === "string" ? text : JSON.stringify(text),
  file: {
    name: file.name ?? "plan.pdf",
    mimeType: file.mimeType ?? "application/pdf",
    size: 5,
    sha256: "0".repeat(64),
  },
  bytes: new TextEncoder().encode("%PDF-"),
});

/** Runs the client's Drive download in a fresh session, with Google on. */
async function runDrive(args: Record<string, unknown>) {
  applyListing(acceptRemoteTools([listed(), driveListed()]));
  updateGoogleSettings({ enabled: true });
  try {
    const found = remoteToolsFor("google").find((t) => t.name === DRIVE_NAME);
    assert.ok(found, "gateway-google lists the download");
    const sessionId = `t1576-files-${sessions++}`;
    const attempt = found.execute(args, {
      session: { sessionId },
    } as never);
    return {
      outcome: await attempt.then(
        (result) => ({ ok: true as const, result }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      sessionId,
    };
  } finally {
    updateGoogleSettings({ enabled: false });
  }
}

test("Google: the gateway definition, E within 100 MiB, and a session artifact in the local single-file shape", async () => {
  respond = (use) => Promise.resolve(use(driveAnswer()));
  applyListing(acceptRemoteTools([listed(), driveListed()]));
  updateGoogleSettings({ enabled: true });
  try {
    const found = remoteToolsFor("google").find((t) => t.name === DRIVE_NAME);
    assert.ok(found);
    assert.equal(found.parameters, GATEWAY_DRIVE_DOWNLOAD_SCHEMA);
    assert.equal(found.description, GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION);
  } finally {
    updateGoogleSettings({ enabled: false });
  }
  const limits = driveListed().file;
  for (const [asked, expected] of [
    [undefined, 50 * MiB],
    [1000.9, 1000],
    [0, 1],
    [10 ** 12, 100 * MiB],
  ] as const)
    assert.equal(
      effectiveFileBytes(
        DRIVE_NAME,
        limits,
        asked === undefined ? {} : { maxDownloadBytes: asked },
      ),
      expected,
      String(asked),
    );
  // Another argument is not the limit.
  assert.equal(
    effectiveFileBytes(DRIVE_NAME, limits, { maxBytes: 5 }),
    50 * MiB,
  );

  const { outcome, sessionId } = await runDrive({
    fileId: "pdf-1",
    maxDownloadBytes: 10 ** 12,
  });
  assert.ok(outcome.ok, String(!outcome.ok && outcome.err));
  assert.deepEqual(seen.at(-1), {
    maxBytes: 100 * MiB,
    args: { fileId: "pdf-1", maxDownloadBytes: 10 ** 12 },
  });
  const text =
    outcome.result.content[0]?.type === "text"
      ? outcome.result.content[0].text
      : "";
  const json = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), [
    "status",
    "file",
    "folder",
    "fileCount",
    "folderCount",
    "sourceBytes",
    "archiveBytes",
    "artifact",
    "localPath",
    "markdownDownloadLink",
    "presentationGuidance",
  ]);
  assert.equal(json.status, "saved_artifact");
  assert.equal(json.folder, false);
  assert.equal(json.sourceBytes, 5);
  assert.equal(json.archiveBytes, null);
  assert.equal((json.file as { size: unknown }).size, 5);
  // A session artifact, not a session attachment.
  assert.deepEqual(listSessionAttachments(sessionId), []);
  const [artifact] = listSessionArtifacts(sessionId);
  assert.ok(artifact);
  assert.equal(artifact.kind, "download");
  assert.equal(artifact.sourceTool, DRIVE_NAME);
  assert.equal(artifact.name, "plan.pdf");
  assert.deepEqual(
    readFileSync(json.localPath as string),
    Buffer.from("%PDF-"),
  );
});

test("Google: the file text is checked exactly; each refusal stages nothing", async () => {
  const { validateFileText } = FILE_ADAPTERS[DRIVE_NAME].adapter;
  const { status: _status, ...noStatus } = DRIVE_FIELDS;
  // The status is checked, not carried.
  assert.deepEqual(validateFileText(JSON.stringify(DRIVE_FIELDS)), noStatus);
  const { id: _id, ...noId } = DRIVE_FILE;
  const refused: Array<[string, unknown]> = [
    ["not JSON", "{"],
    ["an array", [DRIVE_FIELDS]],
    ["an extra key", { ...DRIVE_FIELDS, file: DRIVE_FILE }],
    ["a missing key", noStatus],
    ["another status", { ...DRIVE_FIELDS, status: "saved_artifact" }],
    [
      "an extra driveFile key",
      { ...DRIVE_FIELDS, driveFile: { ...DRIVE_FILE, thumbnailLink: "x" } },
    ],
    ["a driveFile without id", { ...DRIVE_FIELDS, driveFile: noId }],
    [
      "a 2,049-character link",
      {
        ...DRIVE_FIELDS,
        driveFile: {
          ...DRIVE_FILE,
          webViewLink: `https://drive.google.com/${"a".repeat(2049 - 25)}`,
        },
      },
    ],
    [
      "a non-https link",
      {
        ...DRIVE_FIELDS,
        driveFile: { ...DRIVE_FILE, webViewLink: "http://drive.google.com/x" },
      },
    ],
    [
      "a non-numeric size",
      { ...DRIVE_FIELDS, driveFile: { ...DRIVE_FILE, size: "5 bytes" } },
    ],
    ["a non-numeric sourceBytes", { ...DRIVE_FIELDS, sourceBytes: "5" }],
    ["a fractional sourceBytes", { ...DRIVE_FIELDS, sourceBytes: 1.5 }],
    ["a negative sourceBytes", { ...DRIVE_FIELDS, sourceBytes: -1 }],
    ["a malformed exportMimeType", { ...DRIVE_FIELDS, exportMimeType: "pdf" }],
    [
      "an oversize exportMimeType",
      { ...DRIVE_FIELDS, exportMimeType: `text/${"x".repeat(251)}` },
    ],
  ];
  assert.equal(
    `https://drive.google.com/${"a".repeat(2049 - 25)}`.length,
    2049,
  );
  for (const [label, value] of refused)
    assert.equal(
      validateFileText(
        typeof value === "string" ? value : JSON.stringify(value),
      ),
      undefined,
      label,
    );

  // Through the tool: each staging check refuses before anything is staged.
  const throughTool: Array<[string, RemoteFileAnswer]> = [
    ["an extra key", driveAnswer({ ...DRIVE_FIELDS, extra: 1 })],
    [
      "a sourceBytes mismatch",
      driveAnswer({ ...DRIVE_FIELDS, sourceBytes: 6 }),
    ],
    [
      "an export type not the file's",
      driveAnswer({ ...DRIVE_FIELDS, exportMimeType: "text/plain" }),
    ],
    ["an unclean name", driveAnswer(DRIVE_FIELDS, { name: "../plan.pdf" })],
    [
      "an overlong binary name",
      driveAnswer(DRIVE_FIELDS, { name: `${"x".repeat(241)}.pdf` }),
    ],
  ];
  for (const [label, answer] of throughTool) {
    respond = (use) => Promise.resolve(use(answer));
    const { outcome, sessionId } = await runDrive({ fileId: "pdf-1" });
    assert.equal(outcome.ok, false, label);
    assert.equal(
      !outcome.ok && (outcome.err as Error).message,
      UNEXPECTED_FILE_ANSWER,
      label,
    );
    assert.deepEqual(listSessionArtifacts(sessionId), [], label);
    assert.deepEqual(listSessionAttachments(sessionId), [], label);
  }
});
