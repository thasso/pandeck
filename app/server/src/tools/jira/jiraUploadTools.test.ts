/** Local Jira upload through the public tool, approval store, and real transport (T1/T4). */
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ApprovalCard } from "@assistant/shared";
import { approvalStore } from "../../db/approvalStore.ts";
import type { JiraMutationParams } from "../../jiraMutate.ts";
import type { ToolCallContext } from "../../mcp/tool.ts";
import {
  approvalForId,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  runAutoApprovals,
  setApprovalBroadcastForTests,
  subscribePendingApprovalChanges,
} from "../../pendingApprovals.ts";
import {
  discardStagedAttachment,
  listSessionAttachments,
  resolveSessionAttachment,
  stageSessionAttachment,
} from "../../sessionAttachments.ts";
import {
  FIXTURE_API_CONFIG,
  paddedJson,
  sha256,
} from "../../test/jiraAttachmentFixtures.ts";
import {
  json,
  pendingUntilAbort,
  stubJiraFetch,
  type JiraResponder,
  type SeenJiraRequest,
} from "../../test/jiraEdgeFetch.ts";
import { fakeJiraAnswer, isWrite } from "../../test/jiraMutateFetch.ts";
import {
  freezeUploadSource,
  readStagedBytes,
  statUploadSource,
} from "../confluence/confluenceAttachments.ts";
import { jiraMutateIssueTool } from "./jiraTools.ts";

vi.mock("../../jiraSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraSettings.ts")>()),
  getJiraToolConfig: () => FIXTURE_API_CONFIG,
}));
vi.mock("../confluence/confluenceAttachments.ts", async (importActual) => {
  const real =
    await importActual<
      typeof import("../confluence/confluenceAttachments.ts")
    >();
  return {
    ...real,
    statUploadSource: vi.fn(real.statUploadSource),
    freezeUploadSource: vi.fn(real.freezeUploadSource),
  };
});
vi.mock("../../sessionAttachments.ts", async (importActual) => {
  const real =
    await importActual<typeof import("../../sessionAttachments.ts")>();
  return {
    ...real,
    stageSessionAttachment: vi.fn(real.stageSessionAttachment),
    discardStagedAttachment: vi.fn(real.discardStagedAttachment),
  };
});

const BYTES = Buffer.from(
  Array.from({ length: 3072 }, (_, index) => index % 256),
);
const CHANGED = Buffer.alloc(BYTES.length, 0x96);
const ISSUE = "/rest/api/3/issue/OPS-7";
const META = "/rest/api/3/attachment/meta";
const PERMISSIONS = "/rest/api/3/mypermissions";
const GONE =
  "The file proposed for report.bin is no longer available. Propose the upload again.";
const TAMPERED =
  "The file proposed for report.bin changed after it was approved for upload. Propose the upload again.";

let hostDir: string;
let sessionId: string;
let sessions = 0;
beforeEach(() => {
  hostDir = mkdtempSync(join(tmpdir(), "jira-upload-tools-"));
  sessionId = `jira-upload-${++sessions}`;
  setApprovalBroadcastForTests(() => {});
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setApprovalBroadcastForTests(null);
  rmSync(hostDir, { recursive: true, force: true });
});

function hostFile(name = "report.bin", bytes = BYTES): string {
  const path = join(hostDir, name);
  writeFileSync(path, bytes);
  return path;
}

const upload = {
  operation: "uploadAttachment",
  issue: "OPS-7",
} as const;

type Item = NonNullable<JiraMutationParams["items"]>[number];

function run(items: Item[], signal?: AbortSignal) {
  return jiraMutateIssueTool.execute({ items }, {
    session: { sessionId },
    toolCallId: "upload-call",
    signal,
  } as ToolCallContext);
}

function fakeJira(answer?: JiraResponder) {
  return stubJiraFetch(
    (request) => answer?.(request) ?? fakeJiraAnswer(request),
  );
}

function card() {
  const cards = approvalsForSession(sessionId);
  expect(cards).toHaveLength(1);
  const result = cards[0]!;
  assert.ok(result.body.kind === "jiraIssue");
  return { ...result, body: result.body };
}

function attachmentOf(card: ApprovalCard, index = 0) {
  assert.ok(card.body.kind === "jiraIssue");
  const attachment = card.body.items[index]?.attachment;
  assert.ok(attachment);
  return attachment;
}

function stagedFile(card: ApprovalCard, index = 0) {
  const staged = resolveSessionAttachment(
    sessionId,
    attachmentOf(card, index).stagedAttachmentId,
  );
  assert.ok(staged);
  return staged;
}

const store = () => listSessionAttachments(sessionId);
const noCard = () => expect(approvalsForSession(sessionId)).toEqual([]);

function assertUpload(seen: SeenJiraRequest[], fileName = "report.bin") {
  const writes = seen.filter(isWrite);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    method: "POST",
    path: `${ISSUE}/attachments`,
    upload: { fileName, atlassianTokenHeader: "no-check", fields: [] },
  });
  expect(writes[0]?.upload?.bytes.equals(BYTES)).toBe(true);
}

function expectExactError(run: Promise<unknown>, message: string) {
  return expect(run).rejects.toHaveProperty("message", message);
}

test.each([
  { name: "host path (T1a)", editOriginal: false },
  { name: "host path edited after proposal (T1b)", editOriginal: true },
  {
    name: "file name override (T1c)",
    editOriginal: false,
    override: "renamed.bin",
  },
])(
  "uploads the frozen binary bytes: $name",
  async ({ editOriginal, override }) => {
    const seen = fakeJira();
    const sourcePath = hostFile();
    const fileName = override ?? "report.bin";
    await run([
      { ...upload, sourcePath, ...(override ? { fileName: override } : {}) },
    ]);
    const proposed = card();
    expect(proposed.status).toBe("pending");
    expect(proposed.title).toBe(`Attach ${fileName} to OPS-7`);
    expect(proposed.summary).toBe(`attach ${fileName} to OPS-7`);
    expect(seen.filter(isWrite)).toEqual([]);
    expect(attachmentOf(proposed)).toMatchObject({
      fileName,
      source: sourcePath,
      size: 3072,
      sha256: sha256(BYTES),
      stagedAttachmentId: expect.stringMatching(/^jup-[a-f0-9]{16}$/),
    });
    const staged = stagedFile(proposed);
    expect(staged.path).not.toBe(sourcePath);
    if (editOriginal) writeFileSync(sourcePath, CHANGED);
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    assertUpload(seen, fileName);
    expect(resolved.status).toBe("executed");
    expect(attachmentOf(resolved).resultId).toBe("10077");
    expect(readFileSync(staged.path).equals(BYTES)).toBe(true);
  },
);

const pin = (id = sessionId) =>
  stageSessionAttachment(id, {
    name: "report.bin",
    mimeType: "application/octet-stream",
    bytes: BYTES,
    source: "agent",
  });

const missingIssue: JiraResponder = (request) =>
  request.path === "/rest/api/3/issue/OPS-404" ? json({}, 404) : undefined;

test("pins an existing session attachment on both the refused and approved paths (T1d)", async () => {
  const seen = fakeJira(missingIssue);
  const pinned = pin();
  const before = store();
  const item = { ...upload, sourceAttachmentId: pinned.id };
  await expect(
    run([item, { ...upload, issue: "OPS-404", sourceAttachmentId: pinned.id }]),
  ).rejects.toThrow("HTTP 404");
  noCard();
  expect(store()).toEqual(before);
  expect(discardStagedAttachment).not.toHaveBeenCalled();
  await run([item]);
  const proposed = card();
  expect(attachmentOf(proposed)).toMatchObject({
    source: "session attachment report.bin",
    stagedAttachmentId: pinned.id,
  });
  await resolveApproval(proposed.id, "approved");
  expect(card().status).toBe("executed");
  expect(store()).toEqual(before);
  assertUpload(seen);
});

test.each([false, true])(
  "missing or changed staged bytes fail the card before any POST (T1e/f, missing=%s)",
  async (missing) => {
    const seen = fakeJira();
    await run([{ ...upload, sourcePath: hostFile() }]);
    const proposed = card();
    const staged = stagedFile(proposed);
    if (missing) discardStagedAttachment(sessionId, staged.id);
    else writeFileSync(staged.path, CHANGED);
    const { card: resolved } = await resolveApproval(proposed.id, "approved");
    expect(resolved.status).toBe("failed");
    const persisted = card();
    expect(persisted.id).toBe(proposed.id);
    expect(persisted.status).toBe("failed");
    // The approval error persists even when every item failed.
    expect(persisted.error).toContain(missing ? GONE : TAMPERED);
    expect(seen.filter(isWrite)).toEqual([]);
  },
);

type BadSource = { request: Partial<Item>; message: string };
const badSources: [string, () => BadSource][] = [
  [
    "relative path",
    () => ({
      request: { sourcePath: "report.bin" },
      message: "sourcePath must be an absolute path on this host.",
    }),
  ],
  [
    "directory",
    () => ({
      request: { sourcePath: hostDir },
      message: `"${hostDir}" is not a file.`,
    }),
  ],
  [
    "empty file",
    () => {
      const sourcePath = hostFile("empty.bin", Buffer.alloc(0));
      return { request: { sourcePath }, message: `"${sourcePath}" is empty.` };
    },
  ],
  [
    "past 100 MiB",
    () => {
      const sourcePath = hostFile("huge.bin");
      truncateSync(sourcePath, 104857601);
      return {
        request: { sourcePath },
        message: `"${sourcePath}" is larger than 104857600 bytes; attachments above that are not uploaded.`,
      };
    },
  ],
  ...["unknown attachment id", "another session's attachment id"].map(
    (name): [string, () => BadSource] => [
      name,
      () => {
        const sourceAttachmentId =
          name === "unknown attachment id"
            ? "not-staged"
            : pin(`${sessionId}-other`).id;
        return {
          request: { sourceAttachmentId },
          message: `No session attachment found for id "${sourceAttachmentId}". Use list_attachments to see available attachments.`,
        };
      },
    ],
  ),
  [
    "both sources",
    () => ({
      request: { sourcePath: hostFile(), sourceAttachmentId: "both" },
      message:
        "uploadAttachment needs exactly one of sourceAttachmentId or sourcePath.",
    }),
  ],
  [
    "neither source",
    () => ({
      request: {},
      message:
        "uploadAttachment needs exactly one of sourceAttachmentId or sourcePath.",
    }),
  ],
];

test.each(badSources)(
  "refuses %s without freezing or raising a card (T1g)",
  async (_name, make) => {
    fakeJira();
    pin();
    const { request, message } = make();
    const before = store();
    await expectExactError(run([{ ...upload, ...request }]), message);
    noCard();
    expect(freezeUploadSource).not.toHaveBeenCalled();
    expect(store()).toEqual(before);
  },
);

test("a file that outgrows the stat check is refused before writing a copy (T1h)", async () => {
  fakeJira(({ path }) =>
    path === META ? json({ enabled: true, uploadLimit: 4096 }) : undefined,
  );
  const sourcePath = hostFile("grown.bin", Buffer.alloc(8192));
  vi.mocked(statUploadSource).mockReturnValueOnce({
    size: 4096,
    key: sourcePath,
    kind: "path",
  });
  const before = store();
  await expectExactError(
    run([{ ...upload, sourcePath }]),
    "The file for uploadAttachment item item-1 is larger than this Jira site's 4096-byte attachment limit; nothing was prepared.",
  );
  noCard();
  expect(freezeUploadSource).toHaveBeenCalledExactlyOnceWith(
    sessionId,
    expect.objectContaining({ sourcePath }),
    {
      limitBytes: 4096,
      stageId: expect.stringMatching(/^jup-[a-f0-9]{16}$/),
    },
  );
  expect(stageSessionAttachment).not.toHaveBeenCalled();
  expect(store()).toEqual(before);
});

test("a later issue refusal discards the earlier path copy, not unrelated attachments (T1h)", async () => {
  fakeJira(missingIssue);
  pin();
  const before = store();
  await expect(
    run([
      { ...upload, sourcePath: hostFile() },
      { ...upload, issue: "OPS-404", sourcePath: hostFile("second.bin") },
    ]),
  ).rejects.toThrow("HTTP 404");
  noCard();
  const stagedId = vi.mocked(freezeUploadSource).mock.calls[0]?.[2]?.stageId;
  expect(stagedId).toMatch(/^jup-[a-f0-9]{16}$/);
  expect(discardStagedAttachment).toHaveBeenCalledExactlyOnceWith(
    sessionId,
    stagedId,
  );
  expect(store()).toEqual(before);
});

test("cancellation reaches the pending meta request and never freezes (T1i)", async () => {
  const controller = new AbortController();
  const reason = new Error("fixture cancelled");
  const seen = fakeJira((request) => {
    if (request.path !== META) return;
    const pending = pendingUntilAbort(request);
    queueMicrotask(() => controller.abort(reason));
    return pending;
  });
  const before = store();
  await expect(
    run([{ ...upload, sourcePath: hostFile() }], controller.signal),
  ).rejects.toBe(reason);
  noCard();
  expect(store()).toEqual(before);
  expect(freezeUploadSource).not.toHaveBeenCalled();
  expect(seen.find(({ path }) => path === META)).toMatchObject({
    signal: controller.signal,
    abortedAtStart: false,
  });
  expect(seen.find(({ path }) => path === META)?.signal?.aborted).toBe(true);
});

test("an abort on a later non-upload item still cleans up the upload before creating a card", async () => {
  const controller = new AbortController();
  const reason = new Error("fixture cancelled before card creation");
  fakeJira((request) => {
    if (
      request.path === PERMISSIONS &&
      request.query.permissions === "ADD_COMMENTS"
    ) {
      expect(request.signal).toBeUndefined();
      controller.abort(reason);
    }
    return undefined;
  });
  const before = store();
  await expect(
    run(
      [
        { ...upload, sourcePath: hostFile() },
        { operation: "comment", issue: "OPS-7", commentBody: "Done" },
      ],
      controller.signal,
    ),
  ).rejects.toBe(reason);
  noCard();
  expect(store()).toEqual(before);
  expect(discardStagedAttachment).toHaveBeenCalledTimes(1);
});

test("an oversized permission answer leaves no card or copy (T1j)", async () => {
  const seen = fakeJira(({ path }) =>
    path === PERMISSIONS
      ? new Response(paddedJson({}, 64 * 1024 + 1))
      : undefined,
  );
  const before = store();
  await expectExactError(
    run([{ ...upload, sourcePath: hostFile() }]),
    "Jira's permission answer for OPS-7 is larger than the 64 KiB read limit; nothing was prepared.",
  );
  noCard();
  expect(store()).toEqual(before);
  expect(freezeUploadSource).not.toHaveBeenCalled();
  expect(seen.map(({ path }) => path)).toEqual([ISSUE, PERMISSIONS]);
});

test("one changed copy fails without stopping the next upload (T1k)", async () => {
  const seen = fakeJira();
  await run([
    { ...upload, sourcePath: hostFile() },
    { ...upload, sourcePath: hostFile("second.bin") },
  ]);
  const proposed = card();
  writeFileSync(stagedFile(proposed).path, CHANGED);
  const { card: resolved } = await resolveApproval(proposed.id, "approved");
  expect(resolved.status).toBe("executed");
  expect(resolved.resultSummary).toBe("Applied 1 change(s); 1 failed");
  assert.ok(resolved.body.kind === "jiraIssue");
  expect(resolved.body.items[0]?.error).toBe(TAMPERED);
  expect(attachmentOf(resolved, 1).resultId).toBe("10077");
  assertUpload(seen, "second.bin");
});

test("a throwing post-insert listener cannot discard a committed card's copy (T1l)", async () => {
  const seen = fakeJira();
  const notifyFailed = new Error("fixture notification failed");
  const unsubscribe = subscribePendingApprovalChanges((id) => {
    if (id === sessionId) throw notifyFailed;
  });
  try {
    await expect(run([{ ...upload, sourcePath: hostFile() }])).rejects.toBe(
      notifyFailed,
    );
  } finally {
    unsubscribe();
  }
  const proposed = card();
  expect(proposed.status).toBe("pending");
  expect(store()).toEqual([stagedFile(proposed)]);
  expect(discardStagedAttachment).not.toHaveBeenCalled();
  expect(
    (await readStagedBytes(sessionId, attachmentOf(proposed))).equals(BYTES),
  ).toBe(true);
  await resolveApproval(proposed.id, "approved");
  expect(card().status).toBe("executed");
  assertUpload(seen);
});

test("abort after the insert does not reject the committed proposal", async () => {
  fakeJira();
  const controller = new AbortController();
  const unsubscribe = subscribePendingApprovalChanges((id) => {
    if (id === sessionId)
      controller.abort(new Error("fixture cancelled after insert"));
  });
  try {
    await expect(
      run([{ ...upload, sourcePath: hostFile() }], controller.signal),
    ).resolves.toMatchObject({ terminate: true });
  } finally {
    unsubscribe();
  }
  expect(controller.signal.aborted).toBe(true);
  const proposed = card();
  const staged = stagedFile(proposed);
  await resolveApproval(proposed.id, "rejected");
  expect(card().status).toBe("rejected");
  expect(readFileSync(staged.path).equals(BYTES)).toBe(true);
});

test("a real pre-insert failure discards only this proposal's path copy (T1m)", async () => {
  fakeJira();
  const pinned = pin();
  const before = store();
  const saveFailed = new Error("fixture failed before insert");
  const insert = vi
    .spyOn(approvalStore, "insert")
    .mockImplementationOnce(({ card }) => {
      const owned = stagedFile(card, 1);
      expect(store()).toEqual(expect.arrayContaining([pinned, owned]));
      expect(owned.id).toMatch(/^jup-[a-f0-9]{16}$/);
      throw saveFailed;
    });
  await expect(
    run([
      { ...upload, sourceAttachmentId: pinned.id },
      { ...upload, sourcePath: hostFile() },
    ]),
  ).rejects.toBe(saveFailed);
  expect(insert).toHaveBeenCalledTimes(1);
  noCard();
  expect(store()).toEqual(before);
  expect(readFileSync(pinned.path).equals(BYTES)).toBe(true);
});

test("a failed discard does not mask the refusal or skip the other owned copies", async () => {
  fakeJira(missingIssue);
  const pinned = pin();
  vi.mocked(discardStagedAttachment).mockImplementationOnce(() => {
    throw new Error("fixture discard failed");
  });
  await expect(
    run([
      { ...upload, sourcePath: hostFile() },
      { ...upload, sourcePath: hostFile("second.bin") },
      { ...upload, issue: "OPS-404", sourceAttachmentId: pinned.id },
    ]),
  ).rejects.toThrow("HTTP 404");
  noCard();
  const ids = vi
    .mocked(freezeUploadSource)
    .mock.calls.map(([, , options]) => options?.stageId);
  expect(vi.mocked(discardStagedAttachment).mock.calls).toEqual(
    ids.map((id) => [sessionId, id]),
  );
  expect(
    store()
      .map(({ id }) => id)
      .sort(),
  ).toEqual([pinned.id, ids[0]].sort());
});

test.each([false, true])(
  "the upload grant runs an all-upload card, not a batch with an ungranted comment (T4, mixed=%s)",
  async (mixed) => {
    const seen = fakeJira();
    grantApprovalForSession(sessionId, "jira:uploadAttachment");
    const items: Item[] = [{ ...upload, sourcePath: hostFile() }];
    if (mixed)
      items.push({ operation: "comment", issue: "OPS-7", commentBody: "Done" });
    await run(items);
    const proposed = card();
    expect(proposed.status).toBe("pending");
    expect(proposed.autoApproved).toBe(mixed ? undefined : true);
    expect(seen.filter(isWrite)).toEqual([]);
    await runAutoApprovals(sessionId, false);
    expect(approvalForId(proposed.id)?.status).toBe(
      mixed ? "pending" : "executed",
    );
    if (mixed) expect(seen.filter(isWrite)).toEqual([]);
    else assertUpload(seen);
  },
);
