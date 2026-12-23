/**
 * Client mode's Google Drive upload (Task-1713 M2): the remote
 * `google_drive_upload` freezes its one source, declares it beside
 * `tools.prepare`, binds the edge's row to exactly that copy and raises the
 * local `googleDriveUpload` card with the gateway's Google subject in its
 * context, never its body. Approving it streams the copy through the uploads
 * port and applies naming the upload, with Drive's own uncertain text and
 * only a Drive or Docs link as the result. No path reads the local Google
 * credential or fetches anything locally.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalCard } from "@assistant/shared";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const localReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../googleSettings.ts", async (importActual) => {
  const actual = await importActual<typeof import("../../googleSettings.ts")>();
  return {
    ...actual,
    getGoogleToolConfig: () => {
      localReads.count += 1;
      return actual.getGoogleToolConfig();
    },
    ensureGoogleAccessToken: (
      ...args: Parameters<typeof actual.ensureGoogleAccessToken>
    ) => {
      localReads.count += 1;
      return actual.ensureGoogleAccessToken(...args);
    },
  };
});

const { updateGoogleSettings } = await import("../../googleSettings.ts");
const { approvalStore } = await import("../../db/approvalStore.ts");
const { sessionStore } = await import("../../db/sessionStore.ts");
const {
  approvalsForSession,
  createApproval,
  resolveApproval,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} = await import("../../pendingApprovals.ts");
const {
  RemoteToolRefusal,
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
} = await import("../../remoteTools.ts");
const { decodeApplyAnswer, decodePrepareAnswer } =
  await import("../../gateway/clientMethods.ts");
const {
  GOOGLE_DRIVE_UPLOAD_DESCRIPTION,
  GOOGLE_DRIVE_UPLOAD_LABEL,
  googleDriveUploadParamsSchema,
} = await import("../../googleDriveUpload.ts");
const { listSessionAttachments, stageSessionAttachment } =
  await import("../../sessionAttachments.ts");
// The local executor registers on import; a gateway card routes past it.
const { googleDriveUploadTool } =
  await import("../google/googleDriveUploadTools.ts");
const { remoteToolsFor } = await import("./remoteToolGroup.ts");
const { GATEWAY_CONTEXT } = await import("./remoteWriteRules.ts");
type RemoteUploadSource = import("../../remoteTools.ts").RemoteUploadSource;
type RemoteApplyUpload = import("../../remoteTools.ts").RemoteApplyUpload;
type RemoteApplyOutcome = Awaited<
  ReturnType<import("../../remoteTools.ts").RemoteToolPort["apply"]>
>;

const NAME = "google_drive_upload";
const SUBJECT = "subject-drive-1";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const UNEXPECTED_ANSWER =
  "The gateway answered something this server can't show as a proposal; nothing was prepared.";
const CANNOT_SEND =
  "This proposal can't be sent to the gateway. Nothing was written; ask for it again.";
const MAY_HAVE_UPLOADED =
  "The gateway did not confirm the upload. The file may already be in Google Drive, and an upload already sent can still finish within about three minutes. Wait three minutes, then check Google Drive; ask again only if the file is missing. Don't approve the same upload again unchecked.";
const NOT_CONFIRMED_EDGE =
  "Google Drive did not confirm the upload; the file may already be there. Check Drive before asking again.";
const NOT_STARTED_EDGE =
  "Google Drive did not start the upload; nothing was written.";

const LISTING = [
  {
    name: NAME,
    description: "The edge's /mcp text.",
    inputSchema: { type: "object", properties: {} },
    effect: "write",
    actionKey: "google:write",
    twoPhase: true,
  },
];

const BYTES = new TextEncoder().encode("DOCX-BYTES-for-drive-0123456789");
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const HOST = mkdtempSync(join(tmpdir(), "remote-drive-upload-"));
const FOLDER = { id: "folderXYZ", name: "Team Folder", myDrive: false };

/** The edge's item for a declared source, as `planDriveUpload` builds it. */
function edgeItem(source: RemoteUploadSource) {
  return {
    operation: "create",
    attachment: {
      fileName: source.name,
      mediaType: source.mimeType,
      size: source.size,
      source: source.source,
      stagedAttachmentId: source.stagedAttachmentId,
      sha256: source.sha256,
    },
    name: source.name,
    folder: FOLDER,
  };
}

interface Prepared {
  name: string;
  args: Record<string, unknown>;
  uploads: RemoteUploadSource[] | undefined;
}
type Event =
  | { call: "open"; streams: unknown[]; work: number }
  | { call: "put"; offset: number; length: number }
  | { call: "release" }
  | {
      call: "apply";
      site: string;
      items: unknown[];
      upload: RemoteApplyUpload | undefined;
    };

let prepared: Prepared[];
let events: Event[];
/** The edge's prepare answer for the declared sources, decoded by the link. */
let prepareAnswer: (uploads: RemoteUploadSource[]) => unknown;
/** The edge's apply answer for the items sent. */
let applyOutcome: (
  items: unknown[],
) => { outcome: "answer"; json: unknown } | RemoteApplyOutcome;
let fetches: string[];
let sessionId: string;
let uninstall: () => void = () => {};

function install(): void {
  uninstall();
  let size = 0;
  uninstall = installRemoteToolPort({
    callFile: () => Promise.reject(new Error("unused")),
    call: () => Promise.reject(new Error("unused")),
    uploads: {
      open(streams, work) {
        events.push({
          call: "open",
          streams: structuredClone([...streams]),
          work,
        });
        size = streams[0]?.size ?? 0;
        return Promise.resolve({ ok: true, uploadId: "upl-drive-1" });
      },
      put(_uploadId, _id, offset, chunk) {
        events.push({ call: "put", offset, length: chunk.byteLength });
        const received = offset + chunk.byteLength;
        return Promise.resolve({
          ok: true,
          received,
          streamComplete: received === size,
          sealed: received === size,
        });
      },
      release: () => void events.push({ call: "release" }),
    },
    prepare: (name, args, _signal, uploads) => {
      prepared.push({
        name,
        args: structuredClone(args),
        uploads: uploads ? structuredClone([...uploads]) : undefined,
      });
      try {
        return Promise.resolve(
          decodePrepareAnswer({ json: prepareAnswer([...(uploads ?? [])]) }),
        );
      } catch {
        return Promise.reject(new RemoteToolRefusal("undecodable"));
      }
    },
    apply: (_name, site, items, upload) => {
      events.push({
        call: "apply",
        site,
        items: structuredClone(items),
        upload,
      });
      const outcome = applyOutcome(items);
      if (!("json" in outcome)) return Promise.resolve(outcome);
      try {
        return Promise.resolve({
          outcome: "answer",
          answer: decodeApplyAnswer({ json: outcome.json }),
        });
      } catch {
        return Promise.resolve({ outcome: "undecodable" });
      }
    },
  });
}

const uploaded = (
  link = "https://docs.google.com/document/d/newFile1/edit",
  name = "Plan.docx",
) => ({
  outcome: "answer" as const,
  json: {
    ok: true,
    effects: "possible",
    results: [
      {
        effects: "possible",
        fileId: "newFile1",
        name,
        mimeType: DOCX,
        ...(link ? { webViewLink: link } : {}),
      },
    ],
  },
});

beforeEach(() => {
  prepared = [];
  events = [];
  fetches = [];
  sessionId = `remote-drive-${randomUUID()}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
  vi.stubGlobal("fetch", (input: unknown) => {
    fetches.push(String(input));
    return Promise.reject(new Error("no local fetch in client mode"));
  });
  setApprovalBroadcastForTests(() => {});
  setAutoApprovalDrainForTests(async () => {});
  prepareAnswer = (uploads) => ({
    ok: true,
    site: SUBJECT,
    items: uploads.map(edgeItem),
    warnings: [],
  });
  applyOutcome = () => uploaded();
  install();
  updateGoogleSettings({ enabled: true });
  applyListing(acceptRemoteTools(LISTING));
  localReads.count = 0;
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.unstubAllGlobals();
  updateGoogleSettings({ enabled: false });
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  assert.equal(localReads.count, 0, "local Google reads");
  assert.deepEqual(fetches, [], "local fetches");
});

const ctx = () =>
  ({
    session: { sessionId, harness: "pi", agentType: "assistant" },
    toolCallId: "call-drive-1",
    signal: new AbortController().signal,
  }) as const;

const remote = () =>
  remoteToolsFor("google").find((tool) => tool.name === NAME)!;

function attachment(name = "Plan.docx", bytes = BYTES) {
  return stageSessionAttachment(sessionId, {
    name,
    mimeType: DOCX,
    bytes,
    source: "agent",
  });
}

function hostFile(name: string, bytes = BYTES): string {
  const path = join(HOST, `${randomUUID()}-${name}`);
  writeFileSync(path, bytes);
  return path;
}

const stagedIds = () =>
  listSessionAttachments(sessionId).map((record) => record.id);

async function refusedPrepare(args: object, message: string) {
  await assert.rejects(
    remote().execute(args as Record<string, unknown>, ctx()),
    (err: unknown) => {
      assert.equal((err as Error).message, message);
      return true;
    },
  );
  assert.deepEqual(approvalsForSession(sessionId), []);
}

describe("prepare: one frozen source, bound, becomes the local card", () => {
  test("the remote tool is the local definition", () => {
    const tool = remote();
    assert.equal(tool.label, GOOGLE_DRIVE_UPLOAD_LABEL);
    assert.equal(tool.label, googleDriveUploadTool.label);
    assert.equal(tool.description, GOOGLE_DRIVE_UPLOAD_DESCRIPTION);
    assert.deepEqual(tool.parameters, googleDriveUploadParamsSchema);
  });

  test("a session attachment is declared beside prepare; the card binds the subject in its context, not its body", async () => {
    const record = attachment();
    const args = {
      items: [
        {
          operation: "create",
          sourceAttachmentId: record.id,
          parentId: FOLDER.id,
        },
      ],
    };
    const result = await remote().execute(args, ctx());
    assert.equal(prepared.length, 1);
    assert.deepEqual(prepared[0]!.uploads, [
      {
        stagedAttachmentId: record.id,
        name: "Plan.docx",
        mimeType: DOCX,
        size: BYTES.byteLength,
        sha256: sha(BYTES),
        source: prepared[0]!.uploads![0]!.source,
      },
    ]);
    const [card] = approvalsForSession(sessionId);
    assert.ok(card);
    assert.equal(card.kind, "googleDriveUpload");
    assert.equal(card.title, "Upload Plan.docx to Google Drive");
    assert.equal(card.summary, "Plan.docx into Team Folder");
    assert.deepEqual(card.body, {
      kind: "googleDriveUpload",
      items: [edgeItem(prepared[0]!.uploads![0]!)],
    });
    assert.ok(!JSON.stringify(card.body).includes(SUBJECT));
    assert.deepEqual(approvalStore.get(card.id)?.context, {
      googleSubject: SUBJECT,
      ...GATEWAY_CONTEXT,
    });
    assert.equal(result.terminate, true);
  });

  test("a host file is copied under a staging id; the Drive card keeps the copy", async () => {
    const path = hostFile("Plan.docx");
    await remote().execute(
      { items: [{ operation: "create", sourcePath: path }] },
      ctx(),
    );
    const declared = prepared[0]!.uploads!;
    assert.equal(declared.length, 1);
    const sent = prepared[0]!.args.items as Record<string, unknown>[];
    assert.equal(sent[0]!.sourcePath, undefined);
    assert.equal(sent[0]!.sourceAttachmentId, declared[0]!.stagedAttachmentId);
    assert.equal(approvalsForSession(sessionId)[0]?.kind, "googleDriveUpload");
    // discardUnlessCommitted keeps a Drive card's copy.
    assert.ok(stagedIds().includes(declared[0]!.stagedAttachmentId));
  });

  test("a row not bound to its frozen source is refused before any card, and the host copy goes", async () => {
    const tampers: ((item: ReturnType<typeof edgeItem>) => object)[] = [
      (item) => ({
        ...item,
        attachment: { ...item.attachment, sha256: "a".repeat(64) },
      }),
      (item) => ({
        ...item,
        attachment: { ...item.attachment, size: item.attachment.size + 1 },
      }),
      (item) => ({
        ...item,
        attachment: { ...item.attachment, stagedAttachmentId: "gup-other" },
      }),
      (item) => ({
        ...item,
        attachment: { ...item.attachment, fileName: "Other.docx" },
      }),
      (item) => ({
        ...item,
        attachment: { ...item.attachment, mediaType: "text/plain" },
      }),
      (item) => ({
        ...item,
        attachment: { ...item.attachment, source: "/etc/passwd" },
      }),
      (item) => ({
        operation: "replace",
        attachment: item.attachment,
        target: {
          id: "fileQRS",
          name: "Target.pdf",
          mimeType: "application/pdf",
          headRevisionId: "0Brev",
        },
      }),
    ];
    for (const tamper of tampers) {
      sessionId = `remote-drive-${randomUUID()}`;
      sessionStore.upsert({
        id: sessionId,
        harness: "pi",
        agentType: "assistant",
        title: sessionId,
      });
      prepareAnswer = (uploads) => ({
        ok: true,
        site: SUBJECT,
        items: uploads.map((source) => tamper(edgeItem(source))),
        warnings: [],
      });
      await refusedPrepare(
        { items: [{ operation: "create", sourcePath: hostFile("Plan.docx") }] },
        UNEXPECTED_ANSWER,
      );
      assert.deepEqual(stagedIds(), [], tamper.toString());
    }
  });

  test("warnings, a second item or an unbindable subject never become a card", async () => {
    const answers: ((uploads: RemoteUploadSource[]) => unknown)[] = [
      (uploads) => ({
        ok: true,
        site: SUBJECT,
        items: uploads.map(edgeItem),
        warnings: ["careful"],
      }),
      (uploads) => ({
        ok: true,
        site: SUBJECT,
        items: [...uploads.map(edgeItem), ...uploads.map(edgeItem)],
        warnings: [],
      }),
      (uploads) => ({
        ok: true,
        site: "s".repeat(254),
        items: uploads.map(edgeItem),
        warnings: [],
      }),
      (uploads) => ({
        ok: true,
        site: "evil host",
        items: uploads.map(edgeItem),
        warnings: [],
      }),
    ];
    for (const answer of answers) {
      prepareAnswer = answer;
      const record = attachment();
      await refusedPrepare(
        { items: [{ operation: "create", sourceAttachmentId: record.id }] },
        UNEXPECTED_ANSWER,
      );
    }
  });
});

function driveCard(
  item: object,
  context: Record<string, unknown> = { googleSubject: SUBJECT },
): ApprovalCard {
  return createApproval({
    sessionId,
    kind: "googleDriveUpload",
    title: "Upload Plan.docx to Google Drive",
    body: { kind: "googleDriveUpload", items: [item] as never },
    context: { ...context, ...GATEWAY_CONTEXT },
  });
}

function stagedItem() {
  const record = attachment();
  return edgeItem({
    stagedAttachmentId: record.id,
    name: "Plan.docx",
    mimeType: DOCX,
    size: BYTES.byteLength,
    sha256: sha(BYTES),
    source: "Plan.docx",
  });
}

const approve = (card: ApprovalCard) => resolveApproval(card.id, "approved");

async function failedWith(card: ApprovalCard): Promise<string> {
  const { card: decided } = await approve(card);
  assert.equal(decided.status, "failed");
  return decided.error!;
}

describe("apply: an approved card uploads through the gateway", () => {
  test("the copy is opened, put and sealed, then applied naming the upload; the Docs link is the result", async () => {
    const item = stagedItem();
    const card = driveCard(item);
    const { card: decided } = await approve(card);
    assert.equal(decided.status, "executed");
    assert.equal(decided.resultSummary, "Uploaded Plan.docx to Google Drive.");
    assert.equal(
      decided.resultUrl,
      "https://docs.google.com/document/d/newFile1/edit",
    );
    assert.deepEqual(
      events.map((event) => event.call),
      ["open", "put", "apply"],
    );
    assert.deepEqual(events[0], {
      call: "open",
      streams: [
        {
          stagedAttachmentId: item.attachment.stagedAttachmentId,
          size: BYTES.byteLength,
          sha256: sha(BYTES),
        },
      ],
      work: BYTES.byteLength,
    });
    const apply = events[2] as Extract<Event, { call: "apply" }>;
    assert.equal(apply.site, SUBJECT);
    assert.deepEqual(apply.items, [item]);
    assert.deepEqual(apply.upload, {
      uploadId: "upl-drive-1",
      work: BYTES.byteLength,
    });
  });

  test("a Drive link is kept as the result; a foreign one is never shown", async () => {
    applyOutcome = () =>
      uploaded("https://drive.google.com/file/d/newFile1/view");
    const { card: kept } = await approve(driveCard(stagedItem()));
    assert.equal(
      kept.resultUrl,
      "https://drive.google.com/file/d/newFile1/view",
    );

    applyOutcome = () => uploaded("https://evil.example/file/d/newFile1/view");
    // The record's closed check refuses the link, so nothing confirmed it.
    const { card: foreign } = await approve(driveCard(stagedItem()));
    assert.equal(foreign.status, "failed");
    assert.equal(foreign.error, MAY_HAVE_UPLOADED);
    assert.equal(foreign.resultUrl, undefined);
    assert.ok(
      !JSON.stringify(foreign).includes("evil.example"),
      "the foreign link is nowhere on the card",
    );
  });

  test("an edge refusal before the PUT says nothing was written", async () => {
    applyOutcome = () => ({
      outcome: "answer",
      json: {
        ok: false,
        code: "tool_error",
        message: NOT_STARTED_EDGE,
        effects: "none",
        itemEffects: ["none"],
      },
    });
    assert.equal(await failedWith(driveCard(stagedItem())), NOT_STARTED_EDGE);
  });

  test("every uncertain outcome says the file may already be in Drive, with the three-minute wait", async () => {
    const outcomes: [string, typeof applyOutcome][] = [
      [
        "edge unconfirmed",
        () => ({
          outcome: "answer",
          json: {
            ok: false,
            code: "tool_error",
            message: NOT_CONFIRMED_EDGE,
            effects: "possible",
            itemEffects: ["possible"],
          },
        }),
      ],
      ["link timeout", () => ({ outcome: "timeout" })],
      ["lost", () => ({ outcome: "lost" })],
      ["undecodable", () => ({ outcome: "undecodable" })],
      [
        "an extra key",
        () => ({
          outcome: "answer",
          json: {
            ok: true,
            effects: "possible",
            results: [
              {
                effects: "possible",
                fileId: "newFile1",
                name: "Plan.docx",
                mimeType: DOCX,
                url: "x",
              },
            ],
          },
        }),
      ],
      [
        "no record",
        () => ({
          outcome: "answer",
          json: { ok: true, effects: "possible", results: [] },
        }),
      ],
    ];
    for (const [label, outcome] of outcomes) {
      applyOutcome = outcome;
      assert.equal(
        await failedWith(driveCard(stagedItem())),
        MAY_HAVE_UPLOADED,
        label,
      );
    }
  });

  test("a card without a bindable subject or a closed item is never sent", async () => {
    for (const context of [
      {},
      { googleSubject: "s".repeat(254) },
      { googleSubject: 7 },
    ])
      assert.equal(
        await failedWith(driveCard(stagedItem(), context)),
        CANNOT_SEND,
      );
    assert.equal(
      await failedWith(driveCard({ ...stagedItem(), extra: 1 })),
      CANNOT_SEND,
    );
    assert.deepEqual(events, []);
  });
});
