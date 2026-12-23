/** Jira client-mode uploads through the real approval runner, edge host and upload store. */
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
import type {
  ApprovalCard,
  JiraIssueMutationItemDisplay,
} from "@assistant/shared";
import { updateConfluenceSettings } from "../../confluenceSettings.ts";
import { approvalStore } from "../../db/approvalStore.ts";
import { sessionStore } from "../../db/sessionStore.ts";
import * as link from "../../gateway/clientMethods.ts";
import { encodeAtlassianCredential } from "../../gatewayTools/atlassian.ts";
import { createFileBudget } from "../../gatewayTools/host.ts";
import { createEdgeTools } from "../../gatewayTools/index.ts";
import { updateJiraSettings } from "../../jiraSettings.ts";
import type { ToolCallContext } from "../../mcp/tool.ts";
import {
  approvalForId,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  runAutoApprovals,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
  subscribePendingApprovalChanges,
} from "../../pendingApprovals.ts";
import {
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
} from "../../remoteTools.ts";
import {
  discardStagedAttachment,
  listSessionAttachments,
  resolveSessionAttachment,
  sessionAttachmentsDir,
  stageSessionAttachment,
} from "../../sessionAttachments.ts";
import { stubConfluenceWriteFetch } from "../../test/confluenceMutateFetch.ts";
import { edgeRemotePort } from "../../test/edgeRemotePort.ts";
import {
  FIXTURE_API_CONFIG,
  FIXTURE_SITE,
  paddedJson,
  sha256,
} from "../../test/jiraAttachmentFixtures.ts";
import {
  json,
  stubJiraFetch,
  type JiraResponder,
  type SeenJiraRequest,
} from "../../test/jiraEdgeFetch.ts";
import { fakeJiraAnswer, isWrite } from "../../test/jiraMutateFetch.ts";
import { UPLOAD_TOO_LARGE_NOTHING_WRITTEN } from "../gateway/remoteUploads.ts";
import { remoteToolsFor } from "../gateway/remoteToolGroup.ts";
import { jiraMutateIssueTool } from "./jiraTools.ts";

vi.mock("../../jiraSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraSettings.ts")>()),
  getJiraToolConfig: () => FIXTURE_API_CONFIG,
}));
vi.mock("../../sessionAttachments.ts", async (importActual) => {
  const real =
    await importActual<typeof import("../../sessionAttachments.ts")>();
  return {
    ...real,
    discardStagedAttachment: vi.fn(real.discardStagedAttachment),
  };
});

const BYTES = Buffer.from(
  Array.from({ length: 3072 }, (_, index) => index % 256),
);
const ISSUE = "/rest/api/3/issue/OPS-7";
const POST = `${ISSUE}/attachments`;
const UPLOAD = { operation: "uploadAttachment", issue: "OPS-7" } as const;
const COMMENT = { operation: "comment", issue: "OPS-7", commentBody: "Done" };
const UNEXPECTED =
  "The gateway answered something this server can't show as a proposal; nothing was prepared.";
const S32 =
  "Uploading attachments to Jira is not available through this gateway yet; nothing was written to Jira.";
const listing = ["jira", "confluence"].map((product) => ({
  name: product === "jira" ? "jira_mutate_issue" : "confluence_mutate_page",
  effect: "write",
  actionKey: `${product}:write`,
  twoPhase: true,
}));

let hostDir: string;
let sessionId: string;
let sessions = 0;
let port: ReturnType<typeof connect>["port"];
let close: () => void;
let reserved: () => number;

function connect() {
  const fileBudget = createFileBudget();
  const edge = createEdgeTools({
    log: () => {},
    atlassianScopes: [],
    fileBudget,
  });
  const scope = edge.uploads.scope("fixture");
  const credential = encodeAtlassianCredential({
    site: FIXTURE_SITE,
    email: FIXTURE_API_CONFIG.atlassianEmail,
    token: FIXTURE_API_CONFIG.atlassianToken,
  });
  const real = edgeRemotePort(
    edge.host,
    () => ({
      clientId: "fixture",
      exposed: () => true,
      credential: async () => ({ ok: true as const, credential }),
    }),
    link,
    scope,
  );
  const port = {
    ...real,
    prepare: vi.fn(real.prepare),
    apply: vi.fn(real.apply),
    uploads: {
      open: vi.fn(real.uploads.open),
      put: vi.fn(real.uploads.put),
      release: vi.fn(real.uploads.release),
    },
  };
  const uninstall = installRemoteToolPort(port);
  applyListing(acceptRemoteTools(listing));
  return {
    port,
    close: () => {
      uninstall();
      scope.end();
    },
    reserved: () => fileBudget.reserved,
  };
}

beforeEach(async () => {
  hostDir = mkdtempSync(join(tmpdir(), "jira-upload-gateway-"));
  sessionId = `jira-upload-gateway-${++sessions}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
  setApprovalBroadcastForTests(() => {});
  setAutoApprovalDrainForTests(async () => {});
  await updateJiraSettings({ enabled: true });
  updateConfluenceSettings({ enabled: true });
  ({ port, close, reserved } = connect());
});

afterEach(async () => {
  close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  await updateJiraSettings({ enabled: false });
  updateConfluenceSettings({ enabled: false });
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  rmSync(hostDir, { recursive: true, force: true });
});

function hostUpload(name = "report.bin") {
  const sourcePath = join(hostDir, name);
  writeFileSync(sourcePath, BYTES);
  return { ...UPLOAD, sourcePath };
}

function pin() {
  return stageSessionAttachment(sessionId, {
    name: "pinned.bin",
    mimeType: "application/octet-stream",
    bytes: BYTES,
    source: "upload",
  });
}

const fakeJira = (answer?: JiraResponder) =>
  stubJiraFetch((request) => answer?.(request) ?? fakeJiraAnswer(request));
const context = () =>
  ({ session: { sessionId }, toolCallId: "call-upload" }) as ToolCallContext;
const propose = (items: object[], product: "jira" | "confluence" = "jira") =>
  remoteToolsFor(product)
    .find(({ name }) => name.includes("mutate"))!
    .execute({ items }, context());
const attachments = () => listSessionAttachments(sessionId);

function card() {
  const cards = approvalsForSession(sessionId);
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

function attachmentOf(card: ApprovalCard, index = 0) {
  assert.ok(
    card.body.kind === "jiraIssue" || card.body.kind === "confluencePage",
  );
  const attachment = card.body.items[index]?.attachment;
  assert.ok(attachment);
  return attachment;
}

function expectCopy(card: ApprovalCard, index = 0) {
  const id = attachmentOf(card, index).stagedAttachmentId!;
  const copy = resolveSessionAttachment(sessionId, id);
  assert.ok(copy);
  expect(readFileSync(copy.path)).toEqual(BYTES);
}

function expectPost(seen: SeenJiraRequest[], fileName: string) {
  const posts = seen.filter(
    ({ method, path }) => method === "POST" && path === POST,
  );
  expect(posts).toHaveLength(1);
  expect(posts[0]?.upload).toEqual({
    fileName,
    mediaType: "application/octet-stream",
    bytes: BYTES,
    fields: [],
    atlassianTokenHeader: "no-check",
  });
  return posts[0]!.upload;
}

const approve = async (target: ApprovalCard) =>
  (await resolveApproval(target.id, "approved")).card;

async function refused(
  items: object[],
  message: string,
  before = attachments(),
) {
  await expect(propose(items)).rejects.toThrow(
    expect.objectContaining({ message }),
  );
  expect(approvalsForSession(sessionId)).toEqual([]);
  expect(attachments()).toEqual(before);
  expect(port.apply).not.toHaveBeenCalled();
  expect(port.uploads.open).not.toHaveBeenCalled();
}

test("freezes a host file, declares only its metadata, and sends the approved bytes once", async () => {
  const seen = fakeJira();
  const request = hostUpload();
  await propose([request]);
  const proposed = card();
  expect(proposed.status).toBe("pending");
  expect(proposed.kind).toBe("jiraIssue");
  expect(approvalStore.get(proposed.id)?.context).toEqual({ via: "gateway" });
  const id = attachmentOf(proposed).stagedAttachmentId;
  expect(id).toMatch(/^p8a-[0-9a-f]{16}$/);
  expect(port.prepare).toHaveBeenCalledExactlyOnceWith(
    "jira_mutate_issue",
    { items: [{ ...UPLOAD, sourceAttachmentId: id }] },
    expect.any(AbortSignal),
    [
      {
        stagedAttachmentId: id,
        name: "report.bin",
        mimeType: "application/octet-stream",
        size: 3072,
        sha256: sha256(BYTES),
        source: request.sourcePath,
      },
    ],
  );
  expect(attachmentOf(proposed)).toEqual({
    fileName: "report.bin",
    mediaType: "application/octet-stream",
    size: 3072,
    sha256: sha256(BYTES),
    source: request.sourcePath,
    stagedAttachmentId: id,
  });
  expect(seen.filter(isWrite)).toEqual([]);
  expect(port.uploads.open).not.toHaveBeenCalled();
  // Approval reads the frozen source, not a second version of the original path.
  writeFileSync(request.sourcePath, Buffer.alloc(BYTES.length));
  const applied = await approve(proposed);
  expect(applied.status, applied.error).toBe("executed");
  expect(attachmentOf(applied).resultId).toBe("10077");
  expect(seen.filter(isWrite)).toHaveLength(1);
  expectPost(seen, "report.bin");
  expect(port.uploads.release).not.toHaveBeenCalled();
  expect(reserved()).toBe(0);
  expectCopy(applied);
});

test("a mixed card sends its comment and renamed session attachment in order", async () => {
  const seen = fakeJira();
  // New writes infer MIME; an older indexed attachment can have no type.
  const { path, ...stored } = pin();
  stored.mimeType = "";
  writeFileSync(
    join(sessionAttachmentsDir(sessionId), "index.json"),
    JSON.stringify([stored]),
  );
  const pinned = { ...stored, path };
  await propose([
    COMMENT,
    { ...UPLOAD, sourceAttachmentId: pinned.id, fileName: "renamed.bin" },
  ]);
  const proposed = card();
  expect(attachmentOf(proposed, 1)).toMatchObject({
    fileName: "renamed.bin",
    mediaType: null,
    stagedAttachmentId: pinned.id,
    source: "session attachment pinned.bin",
  });
  expect(port.prepare.mock.calls[0]?.[3]).toEqual([
    {
      name: "pinned.bin",
      mimeType: "",
      stagedAttachmentId: pinned.id,
      source: "session attachment pinned.bin",
      size: 3072,
      sha256: sha256(BYTES),
    },
  ]);
  expect(seen.filter(isWrite)).toEqual([]);
  const applied = await approve(proposed);
  expect(applied.status, applied.error).toBe("executed");
  expect(attachmentOf(applied, 1).resultId).toBe("10077");
  expect(
    seen.filter(isWrite).map(({ method, path }) => [method, path]),
  ).toEqual([
    ["POST", `${ISSUE}/comment`],
    ["POST", POST],
  ]);
  expectPost(seen, "renamed.bin");
  expect(attachments()).toEqual([pinned]);
});

test("local and client approval produce the same Jira card and multipart file", async () => {
  const request = hostUpload();
  const edgeSeen = fakeJira();
  await propose([request]);
  const gateway = await approve(card());
  expect(gateway.status, gateway.error).toBe("executed");
  close();
  sessionId += "-local";
  const localSeen = fakeJira();
  await jiraMutateIssueTool.execute({ items: [request] }, context());
  const local = await approve(card());
  expect(local.status, local.error).toBe("executed");
  const normalized = ({ body }: ApprovalCard) => {
    assert.ok(body.kind === "jiraIssue");
    return {
      ...body,
      items: body.items.map((row) => ({
        ...row,
        attachment: {
          ...row.attachment,
          stagedAttachmentId: "stage",
          source: "host path",
        },
      })),
    };
  };
  expect(normalized(gateway)).toEqual(normalized(local));
  expect(expectPost(edgeSeen, "report.bin")).toEqual(
    expectPost(localSeen, "report.bin"),
  );
});

test("an oversized answer after a drained POST keeps the Jira success and S21 warning", async () => {
  const seen = fakeJira(({ method, path }) =>
    method === "POST" && path === POST
      ? new Response(paddedJson([{ id: "10077" }], 300 * 1024), { status: 201 })
      : undefined,
  );
  await propose([hostUpload()]);
  const applied = await approve(card());
  expect(applied.status, applied.error).toBe("executed");
  expect(attachmentOf(applied).resultId).toBeNull();
  assert.ok(applied.body.kind === "jiraIssue");
  expect(applied.body.items[0]?.warning).toBe(
    "Jira accepted report.bin, but its answer was too large to read the new attachment's id.",
  );
  expectPost(seen, "report.bin");
  expectCopy(applied);
});

test.each([
  ["tool_error", S32, S32],
  [
    "invalid_params",
    "items[0].operation is not an allowed value.",
    "items[0].operation is not an allowed value. Nothing was written.",
  ],
] as const)(
  "old edge refusal (%s) discards only this call's copies",
  async (code, message, shown) => {
    const seen = fakeJira();
    const pinned = pin();
    port.prepare.mockResolvedValueOnce({ ok: false, code, message });
    await refused([hostUpload()], shown, [pinned]);
    expect(port.prepare).toHaveBeenCalledTimes(1);
    expect(port.prepare.mock.calls[0]?.[3]).toHaveLength(1);
    expect(seen).toEqual([]);
    expect(readFileSync(pinned.path)).toEqual(BYTES);
  },
);

test("the edge's Jira site limit refuses before the card and the client discards its copy", async () => {
  const seen = fakeJira(({ path }) =>
    path === "/rest/api/3/attachment/meta"
      ? json({ enabled: true, uploadLimit: 3071 })
      : undefined,
  );
  await expect(propose([hostUpload()])).rejects.toThrow(
    "larger than this Jira site's 3071-byte attachment limit; nothing was prepared.",
  );
  expect(port.prepare).toHaveBeenCalledTimes(1);
  expect(attachments()).toEqual([]);
  expect(approvalsForSession(sessionId)).toEqual([]);
  expect(seen.filter(isWrite)).toEqual([]);
});

test("Jira refuses unbound edge rows and discards only owned path copies", async () => {
  const seen = fakeJira();
  const pinned = pin();
  const request = hostUpload();
  const prepare = port.prepare.getMockImplementation()!;
  type Attachment = NonNullable<JiraIssueMutationItemDisplay["attachment"]>;
  const changes: Partial<Attachment>[] = [
    { stagedAttachmentId: pinned.id },
    { sha256: "b".repeat(64) },
    { size: 7 },
    { source: pinned.path },
    { mediaType: "text/plain" },
    { fileName: "other.bin" },
  ];
  for (const change of [...changes, "operation", "count"] as const) {
    port.prepare.mockImplementationOnce(async (...args) => {
      const answer = await prepare(...args);
      if (!answer.ok) throw new Error(answer.message);
      const [row] = answer.items as JiraIssueMutationItemDisplay[];
      assert.ok(row?.attachment);
      const { attachment, ...rest } = row;
      const items =
        change === "count"
          ? [row, row]
          : change === "operation"
            ? [{ ...rest, operation: "comment", commentBody: "Done" }]
            : [{ ...row, attachment: { ...attachment, ...change } }];
      return { ...answer, items };
    });
    await refused([request], UNEXPECTED, [pinned]);
  }
  expect(port.prepare).toHaveBeenCalledTimes(changes.length + 2);
  expect(seen.filter(isWrite)).toEqual([]);
  expect(readFileSync(pinned.path)).toEqual(BYTES);
});

test("Jira freeze refuses invalid sources and the proposal work cap before prepare", async () => {
  const seen = fakeJira();
  const empty = hostUpload("empty.bin").sourcePath;
  truncateSync(empty, 0);
  const large = hostUpload("large.bin");
  truncateSync(large.sourcePath, 104_857_601);
  const exclusive =
    "uploadAttachment needs exactly one of sourceAttachmentId or sourcePath. Nothing was written.";
  const cases: [object, string][] = [
    [UPLOAD, exclusive],
    [
      { ...UPLOAD, sourcePath: empty, sourceAttachmentId: "missing" },
      exclusive,
    ],
    [
      { ...UPLOAD, sourceAttachmentId: "missing" },
      'No session attachment found for id "missing". Use list_attachments to see available attachments. Nothing was written.',
    ],
    [
      { ...UPLOAD, sourcePath: "relative.bin" },
      "sourcePath must be an absolute path on this host. Nothing was written.",
    ],
    [
      { ...UPLOAD, sourcePath: hostDir },
      `"${hostDir}" is not a file. Nothing was written.`,
    ],
    [
      { ...UPLOAD, sourcePath: empty },
      `"${empty}" is empty. Nothing was written.`,
    ],
    [
      large,
      `"${large.sourcePath}" is larger than 104857600 bytes; attachments above that are not uploaded. Nothing was written.`,
    ],
  ];
  for (const [request, message] of cases) await refused([request], message);
  truncateSync(large.sourcePath, 60 * 1024 * 1024);
  await refused([large, large], UPLOAD_TOO_LARGE_NOTHING_WRITTEN);
  expect(port.prepare).not.toHaveBeenCalled();
  expect(seen).toEqual([]);
});

for (const product of ["jira", "confluence"] as const) {
  test.each(["committed listener", "pre-insert", "unreadable store"] as const)(
    `${product} proposal cleanup after %s`,
    async (point) => {
      if (product === "jira") fakeJira();
      else stubConfluenceWriteFetch();
      const pinned = pin();
      const request = hostUpload();
      const items =
        product === "jira"
          ? [request]
          : [
              {
                operation: "uploadAttachment",
                page: "123",
                sourcePath: request.sourcePath,
              },
            ];
      const failure = new Error("fixture proposal failure");
      const unsubscribe =
        point === "committed listener"
          ? subscribePendingApprovalChanges((id) => {
              if (id === sessionId) throw failure;
            })
          : () => {};
      const insert =
        point !== "committed listener"
          ? vi.spyOn(approvalStore, "insert").mockImplementationOnce(() => {
              expect(attachments()).toHaveLength(2);
              throw failure;
            })
          : undefined;
      const read =
        point === "unreadable store"
          ? vi.spyOn(approvalStore, "forSession").mockImplementationOnce(() => {
              throw new Error("fixture store unreadable");
            })
          : undefined;
      try {
        await expect(propose(items, product)).rejects.toBe(failure);
        if (insert) expect(insert).toHaveBeenCalledTimes(1);
        if (read) expect(read).toHaveBeenCalledWith(sessionId);
      } finally {
        unsubscribe();
        insert?.mockRestore();
        read?.mockRestore();
      }
      if (point === "committed listener") expectCopy(card());
      else expect(approvalsForSession(sessionId)).toEqual([]);
      expect(attachments()).toHaveLength(point === "pre-insert" ? 1 : 2);
      expect(readFileSync(pinned.path)).toEqual(BYTES);
      if (point === "unreadable store")
        expect(
          readFileSync(attachments().find(({ id }) => id !== pinned.id)!.path),
        ).toEqual(BYTES);
      expect(port.apply).not.toHaveBeenCalled();
    },
  );
}

test("a failed discard preserves the original error and still tries the other copy", async () => {
  const seen = fakeJira();
  const pinned = pin();
  const saveFailed = new Error("fixture failed before insert");
  vi.spyOn(approvalStore, "insert").mockImplementationOnce(() => {
    throw saveFailed;
  });
  const discard = vi.mocked(discardStagedAttachment);
  discard.mockImplementationOnce(() => {
    throw new Error("fixture discard failed");
  });
  await expect(propose([hostUpload(), hostUpload("second.bin")])).rejects.toBe(
    saveFailed,
  );
  const declared = port.prepare.mock.calls[0]?.[3];
  expect(declared).toHaveLength(2);
  expect(discard.mock.calls).toEqual(
    declared?.map(({ stagedAttachmentId }) => [sessionId, stagedAttachmentId]),
  );
  expect(
    attachments()
      .map(({ id }) => id)
      .sort(),
  ).toEqual([pinned.id, declared![0]!.stagedAttachmentId].sort());
  expect(approvalsForSession(sessionId)).toEqual([]);
  expect(seen.filter(isWrite)).toEqual([]);
});

test.each([false, true])(
  "client Jira upload grant is enough only for an all-upload card (mixed=%s)",
  async (mixed) => {
    const seen = fakeJira();
    grantApprovalForSession(sessionId, "jira:uploadAttachment");
    await propose(mixed ? [hostUpload(), COMMENT] : [hostUpload()]);
    const proposed = card();
    expect(proposed.status).toBe("pending");
    expect(proposed.autoApproved).toBe(mixed ? undefined : true);
    expect(seen.filter(isWrite)).toEqual([]);
    await runAutoApprovals(sessionId, false);
    expect(approvalForId(proposed.id)?.status).toBe(
      mixed ? "pending" : "executed",
    );
    expect(port.uploads.open).toHaveBeenCalledTimes(mixed ? 0 : 1);
    expect(port.apply).toHaveBeenCalledTimes(mixed ? 0 : 1);
    if (mixed) expect(seen.filter(isWrite)).toEqual([]);
    else expectPost(seen, "report.bin");
  },
);
