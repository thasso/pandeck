/**
 * The edge's Google Drive upload (Task-1713 M2) through the tool host over
 * the real edge tools and upload store, with global `fetch` stubbed by a
 * fake Drive (`test/driveUploadFetch.ts`) and refusing by default: prepare's
 * order (the declared source before the credential, then the subject, the
 * scope and the reads), apply's bound, closed check, upload, fence and
 * ledger, each refusal code's fixed text, the sentinels (the token and the
 * session URI in no answer or log line), and the routes (a client's
 * `tools.call` is two-phase only). M3: `/mcp`'s form, classify, the claim
 * (mismatches discard; unknown, foreign, receiving and attached refs are
 * refused untouched), create and replace with the answer's echo, the type
 * from the name, and the used-up refusals after the claim.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GOOGLE_DRIVE_UPLOAD_DESCRIPTION,
  DRIVE_UPLOAD_EDGE_TEXT,
  googleDriveUploadParamsSchema,
  type DriveUploadRefusalCode,
} from "../googleDriveUpload.ts";
import { DriveUploadRefusal } from "../googleDriveWrite.ts";
import { GoogleHttpError } from "../googleApi.ts";
import {
  DOCX,
  DRIVE_FOLDER,
  DRIVE_SESSION_ID,
  DRIVE_SUBJECT,
  DRIVE_TARGET,
  DRIVE_TOKEN,
  NEW_FILE_ID,
  NEW_FILE_LINK,
  driveJson,
  driveSessionUri,
  driveView,
  driveWrites,
  refuseNetwork,
  stubDriveFetch,
  type SeenDrive,
} from "../test/driveUploadFetch.ts";
import type { TransferCaller } from "./descriptor.ts";
import { GATEWAY_UPLOAD_BEGIN } from "./gatewayUploadBegin.ts";
import {
  DRIVE_UPLOAD_NOTE,
  DRIVE_UPLOAD_USED_UP,
  classifyDriveUploadItem,
  googleDriveUpload,
  mcpDriveUploadParamsSchema,
} from "./googleDriveUpload.ts";
import {
  UPLOAD_ITEM_INVALID,
  createFileBudget,
  mcpDeadlineMs,
  type ToolCaller,
} from "./host.ts";
import { createEdgeTools } from "./index.ts";
import {
  ITEMS_INVALID,
  STOPPED,
  TWO_PHASE_ONLY,
  type ApplyAnswer,
} from "./twoPhase.ts";
import {
  TRANSFER_MISMATCH,
  TRANSFER_RECEIVING,
  TRANSFER_UNKNOWN,
  UPLOAD_APPLY_MAX_MS,
  UPLOAD_EXPIRED,
  UPLOAD_MISMATCH,
  UPLOAD_SOURCE_MISSING,
  UploadMismatchError,
  uploadApplyDeadlineMs,
  type UploadEntry,
  type UploadScope,
} from "./uploads.ts";
import { STOP_TEXT, WRITE_DEADLINE_MS } from "./writeCall.ts";

/** Lets a test make the shared core throw; the real core otherwise. */
const core = vi.hoisted(() => ({
  plan: undefined as undefined | (() => Promise<never>),
  apply: undefined as undefined | (() => Promise<never>),
}));
vi.mock("../googleDriveWrite.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../googleDriveWrite.ts")>();
  return {
    ...real,
    planDriveUpload: (...args: Parameters<typeof real.planDriveUpload>) =>
      core.plan ? core.plan() : real.planDriveUpload(...args),
    applyDriveUpload: (...args: Parameters<typeof real.applyDriveUpload>) =>
      core.apply ? core.apply() : real.applyDriveUpload(...args),
  };
});

const NAME = "google_drive_upload";
const SOURCE = new TextEncoder().encode("DOCX-BYTES-quarterly-0123456789");
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const ENTRY: UploadEntry = {
  stagedAttachmentId: "stage-drive-1",
  name: "Quarterly Plan.docx",
  mimeType: DOCX,
  size: SOURCE.byteLength,
  sha256: sha(SOURCE),
  source: "/home/ada/Quarterly Plan.docx",
};
const CREATE = {
  operation: "create",
  sourceAttachmentId: ENTRY.stagedAttachmentId,
  parentId: DRIVE_FOLDER.id,
};
const REPLACE = {
  operation: "replace",
  sourceAttachmentId: ENTRY.stagedAttachmentId,
  fileId: DRIVE_TARGET.id,
};
const MIB = 1024 * 1024;

const SUBJECT_UNBOUND =
  "The gateway's Google account id cannot be bound to a proposal; nothing was written.";
const SCOPE_TEXT =
  "Google did not grant Google Drive upload permission; connect Google again on the gateway's page and allow full Drive access.";
const ACCOUNT_CHANGED =
  "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.";
const NO_ANSWER = "Google Drive did not answer; nothing was written.";
const MCP_UNAVAILABLE =
  "Uploading to Google Drive isn't available on this connection; nothing was written.";
const WRITE_TIMEOUT =
  "The tool timed out; some changes may have been applied, so check before retrying.";
const NOT_FOUND = "Google found no such item, or this user cannot read it.";
/** Names the local texts carry and an edge text never does. */
const PRIVATE = [
  DRIVE_TOKEN,
  DRIVE_SESSION_ID,
  DRIVE_FOLDER.name,
  DRIVE_TARGET.name,
  "Quarterly Plan",
];

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  refuseNetwork();
});

afterEach(() => {
  core.plan = undefined;
  core.apply = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // No line, ever, carries the token or the session URI.
  for (const secret of [DRIVE_TOKEN, DRIVE_SESSION_ID])
    assert.ok(!lines.join("\n").includes(secret), "a log line names a secret");
});

/** No answer names the token, the session, a file, folder or source. */
function expectFixed(answer: unknown) {
  const text = JSON.stringify(answer);
  for (const secret of PRIVATE) expect(text).not.toContain(secret);
}

function edge() {
  const fileBudget = createFileBudget();
  const set = createEdgeTools({
    log: (line) => lines.push(line),
    fileBudget,
  });
  return { ...set, fileBudget, scope: set.uploads.scope("user-1") };
}

/**
 * A client caller: counted credential reads (held until `release` when
 * `held`), and an output seam whose holds run on `settleOutput`.
 */
function client(
  view: object = driveView(),
  options: { signal?: AbortSignal; held?: boolean } = {},
) {
  const holds: (() => void)[] = [];
  let reads = 0;
  let release: () => void = () => {};
  const answer = () => ({
    ok: true as const,
    credential: JSON.stringify(view),
  });
  const caller: ToolCaller = {
    clientId: "client-drive-1",
    exposed: () => true,
    ...(options.signal ? { signal: options.signal } : {}),
    credential: () => {
      reads += 1;
      return options.held
        ? new Promise((resolve) => {
            release = () => resolve(answer());
          })
        : Promise.resolve(answer());
    },
    onSettled: (fn) => void holds.push(fn),
  };
  return {
    caller,
    reads: () => reads,
    release: () => release(),
    settleOutput: () => holds.splice(0).forEach((fn) => fn()),
  };
}

async function prepared(set: ReturnType<typeof edge>, item: object = CREATE) {
  const seen = stubDriveFetch();
  const answer = await set.host.prepare(
    NAME,
    { items: [item] },
    client().caller,
    { uploads: [ENTRY] },
  );
  if (!answer.ok) throw new Error(answer.message);
  expect(driveWrites(seen)).toEqual([]);
  return answer;
}

function sealed(scope: UploadScope, bytes = SOURCE) {
  const opened = scope.open({
    streams: [
      {
        stagedAttachmentId: ENTRY.stagedAttachmentId,
        size: bytes.byteLength,
        sha256: sha(bytes),
      },
    ],
    work: bytes.byteLength,
  });
  if (!opened.ok) throw new Error(opened.message);
  expect(
    scope.put(
      {
        uploadId: opened.uploadId,
        stagedAttachmentId: ENTRY.stagedAttachmentId,
        offset: 0,
      },
      bytes,
    ),
  ).toMatchObject({ ok: true, sealed: true });
  return opened.uploadId;
}

/** Prepare, seal the upload, then apply with `who`; the Drive it saw. */
async function applied(
  options: {
    item?: object;
    who?: ReturnType<typeof client>;
    site?: string;
    override?: Parameters<typeof stubDriveFetch>[0];
    items?: (items: unknown[]) => unknown[];
  } = {},
): Promise<{
  answer: ApplyAnswer;
  seen: SeenDrive[];
  set: ReturnType<typeof edge>;
}> {
  const set = edge();
  const proposal = await prepared(set, options.item);
  const uploadId = sealed(set.scope);
  const seen = stubDriveFetch(options.override);
  const who = options.who ?? client();
  const answer = await set.host.apply(
    NAME,
    {
      site: options.site ?? proposal.site,
      items: options.items ? options.items(proposal.items) : proposal.items,
    },
    who.caller,
    { upload: { id: uploadId, scope: set.scope } },
  );
  who.settleOutput();
  return { answer, seen, set };
}

describe("google_drive_upload prepare", () => {
  test("a create reads the folder and answers the closed item bound to the subject, sending no write and no token", async () => {
    const set = edge();
    const seen = stubDriveFetch();
    const who = client();
    const answer = await set.host.prepare(
      NAME,
      { items: [CREATE] },
      who.caller,
      { uploads: [ENTRY] },
    );
    expect(answer).toEqual({
      ok: true,
      site: DRIVE_SUBJECT,
      warnings: [],
      items: [
        {
          operation: "create",
          attachment: {
            fileName: ENTRY.name,
            mediaType: DOCX,
            size: ENTRY.size,
            sha256: ENTRY.sha256,
            source: ENTRY.source,
            stagedAttachmentId: ENTRY.stagedAttachmentId,
          },
          name: ENTRY.name,
          folder: expect.objectContaining({ id: DRIVE_FOLDER.id }),
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain(DRIVE_TOKEN);
    expect(who.reads()).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
    expect(driveWrites(seen)).toEqual([]);
    expect(lines[0]).toMatch(
      /^google view google_drive_upload client client-drive-1 expires /,
    );
    expect(lines[1]).toMatch(
      /^tool google_drive_upload prepare client client-drive-1 ok \d+ms$/,
    );
  });

  test("a replace answers the target with its head revision", async () => {
    const answer = await prepared(edge(), REPLACE);
    expect(answer.items).toEqual([
      expect.objectContaining({
        operation: "replace",
        target: expect.objectContaining({
          id: DRIVE_TARGET.id,
          headRevisionId: DRIVE_TARGET.headRevisionId,
        }),
      }),
    ]);
  });

  test.each<[string, unknown[], readonly UploadEntry[] | undefined]>([
    ["no declared sources", [CREATE], undefined],
    [
      "a sourcePath",
      [{ operation: "create", sourcePath: "/etc/passwd" }],
      [ENTRY],
    ],
    [
      "an undeclared source",
      [{ ...CREATE, sourceAttachmentId: "other" }],
      [ENTRY],
    ],
    [
      "a declared source the item does not name",
      [CREATE],
      [ENTRY, { ...ENTRY, stagedAttachmentId: "stage-drive-2" }],
    ],
    ["a source over 100 MiB", [CREATE], [{ ...ENTRY, size: 100 * MIB + 1 }]],
  ])(
    "%s is refused before the credential, sending nothing",
    async (_what, items, uploads) => {
      const seen = stubDriveFetch();
      const who = client();
      const answer = await edge().host.prepare(
        NAME,
        { items },
        who.caller,
        uploads ? { uploads } : {},
      );
      expect(answer).toEqual({
        ok: false,
        code: "tool_error",
        message: UPLOAD_SOURCE_MISSING,
      });
      expect(who.reads()).toBe(0);
      expect(seen).toEqual([]);
    },
  );

  test("the leaf's argument refusals come before the credential", async () => {
    for (const item of [
      { operation: "create" },
      { ...CREATE, sourcePath: "/home/ada/x.docx" },
      { ...REPLACE, name: "Renamed" },
      { operation: "replace", sourceAttachmentId: ENTRY.stagedAttachmentId },
      { ...CREATE, fileId: DRIVE_TARGET.id },
    ]) {
      const seen = stubDriveFetch();
      const who = client();
      const answer = await edge().host.prepare(
        NAME,
        { items: [item] },
        who.caller,
        { uploads: [ENTRY] },
      );
      expect(answer).toMatchObject({ ok: false, code: "invalid_params" });
      expect(who.reads()).toBe(0);
      expect(seen).toEqual([]);
    }
  });

  test("then the subject, then the scope, each before any read", async () => {
    for (const [view, message] of [
      // The view admits 255 characters; a proposal binds at most 253.
      [driveView({ subject: "s".repeat(254) }), SUBJECT_UNBOUND],
      [driveView({ subject: "s".repeat(255) }), SUBJECT_UNBOUND],
      [
        driveView({
          scope:
            "openid https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file",
        }),
        SCOPE_TEXT,
      ],
    ] as const) {
      const seen = stubDriveFetch();
      const who = client(view);
      expect(
        await edge().host.prepare(NAME, { items: [CREATE] }, who.caller, {
          uploads: [ENTRY],
        }),
      ).toEqual({ ok: false, code: "tool_error", message });
      expect(who.reads()).toBe(1);
      expect(seen).toEqual([]);
    }
  });

  test("the reads' refusals are fixed texts naming nothing", async () => {
    const cases: [object, Parameters<typeof stubDriveFetch>[0], string][] = [
      [
        CREATE,
        (seen) =>
          seen.url.includes(`/files/${DRIVE_FOLDER.id}?`)
            ? driveJson({ ...DRIVE_FOLDER, mimeType: "text/plain" })
            : undefined,
        DRIVE_UPLOAD_EDGE_TEXT["parent-unusable"],
      ],
      [
        { ...CREATE, convertTo: "spreadsheet" },
        undefined,
        DRIVE_UPLOAD_EDGE_TEXT.conversion,
      ],
      [
        REPLACE,
        (seen) =>
          seen.url.includes(`/files/${DRIVE_TARGET.id}?`)
            ? driveJson({
                ...DRIVE_TARGET,
                mimeType: "application/vnd.google-apps.document",
              })
            : undefined,
        DRIVE_UPLOAD_EDGE_TEXT["workspace-target"],
      ],
      [
        { ...REPLACE, fileId: "missingFile" },
        undefined,
        DRIVE_UPLOAD_EDGE_TEXT["target-unusable"],
      ],
    ];
    for (const [item, override, message] of cases) {
      const seen = stubDriveFetch(override);
      const answer = await edge().host.prepare(
        NAME,
        { items: [item] },
        client().caller,
        { uploads: [ENTRY] },
      );
      expect(answer, message).toEqual({
        ok: false,
        code: "tool_error",
        message,
      });
      expectFixed(answer);
      expect(driveWrites(seen)).toEqual([]);
    }
  });

  test("a read Google refuses answers the read core's fixed text", async () => {
    const seen = stubDriveFetch((request) =>
      request.url.includes(`/files/${DRIVE_FOLDER.id}?`)
        ? driveJson({ error: { code: 404, message: DRIVE_FOLDER.name } }, 404)
        : undefined,
    );
    const answer = await edge().host.prepare(
      NAME,
      { items: [CREATE] },
      client().caller,
      { uploads: [ENTRY] },
    );
    expect(answer).toEqual({
      ok: false,
      code: "tool_error",
      message: DRIVE_UPLOAD_EDGE_TEXT["parent-unusable"],
    });
    expectFixed(answer);
    expect(driveWrites(seen)).toEqual([]);
  });
});

describe("google_drive_upload apply", () => {
  test("a create sends the initiation with the token, then exactly the approved bytes to the session without it", async () => {
    const { answer, seen, set } = await applied();
    expect(answer).toEqual({
      ok: true,
      effects: "possible",
      results: [
        {
          effects: "possible",
          fileId: NEW_FILE_ID,
          name: ENTRY.name,
          mimeType: DOCX,
          webViewLink: NEW_FILE_LINK,
        },
      ],
    });
    const writes = driveWrites(seen);
    expect(writes.map((request) => request.method)).toEqual(["POST", "PUT"]);
    const [post, put] = writes as [SeenDrive, SeenDrive];
    expect(post.authorization).toBe(`Bearer ${DRIVE_TOKEN}`);
    expect(JSON.parse(post.body!)).toEqual({
      name: ENTRY.name,
      parents: [DRIVE_FOLDER.id],
    });
    expect(put.url).toBe(driveSessionUri());
    expect(put.authorization).toBeNull();
    expect(put.bytes?.equals(Buffer.from(SOURCE))).toBe(true);
    expect(JSON.stringify(answer)).not.toContain(DRIVE_TOKEN);
    expect(JSON.stringify(answer)).not.toContain(DRIVE_SESSION_ID);
    expect(lines.at(-1)).toMatch(
      /^tool google_drive_upload apply client client-drive-1 ok \d+ms$/,
    );
    // Both holds settled: the permit is back.
    expect(set.fileBudget.reserved).toBe(0);
  });

  test("a replace rechecks the head revision and sends a PATCH initiation", async () => {
    const { answer, seen } = await applied({ item: REPLACE });
    expect(answer).toMatchObject({
      ok: true,
      results: [{ fileId: DRIVE_TARGET.id, effects: "possible" }],
    });
    expect(driveWrites(seen).map((request) => request.method)).toEqual([
      "PATCH",
      "PUT",
    ]);
  });

  test("another account is refused unread and unsent", async () => {
    const who = client();
    const { answer, seen } = await applied({ who, site: "subject-other" });
    expect(answer).toEqual({
      ok: false,
      code: "tool_error",
      message: ACCOUNT_CHANGED,
      effects: "none",
    });
    expect(seen).toEqual([]);
  });

  test("a grant without full Drive access is refused unsent", async () => {
    const who = client(
      driveView({
        scope: "openid https://www.googleapis.com/auth/drive.readonly",
      }),
    );
    const { answer, seen } = await applied({ who });
    expect(answer).toEqual({
      ok: false,
      code: "tool_error",
      message: `${SCOPE_TEXT} Nothing was written.`,
      effects: "none",
    });
    expect(seen).toEqual([]);
  });

  test("tampered items are refused unsent, the upload discarded", async () => {
    for (const items of [
      (list: unknown[]) => [{ ...(list[0] as object), extra: 1 }],
      (list: unknown[]) => [list[0], list[0]],
      (list: unknown[]) => [
        { ...(list[0] as object), name: "x".repeat(2_000) },
      ],
    ]) {
      const { answer, seen } = await applied({ items });
      expect(answer).toMatchObject({
        ok: false,
        code: "invalid_params",
        message: ITEMS_INVALID,
        effects: "none",
      });
      expect(seen).toEqual([]);
    }
  });

  test("the Drive item is matched to its upload through the tool's own predicate: a different staged copy is refused", async () => {
    const { answer, seen } = await applied({
      items: (list) => [
        {
          ...(list[0] as { attachment: object }),
          attachment: {
            ...(list[0] as { attachment: object }).attachment,
            sha256: "a".repeat(64),
          },
        },
      ],
    });
    expect(answer).toMatchObject({
      ok: false,
      code: "invalid_params",
      message: ITEMS_INVALID,
    });
    expect(seen).toEqual([]);
  });

  test("an apply without its upload, or with one the gateway no longer holds, sends nothing", async () => {
    const set = edge();
    const proposal = await prepared(set);
    const seen = stubDriveFetch();
    const request = { site: proposal.site, items: proposal.items };
    expect(await set.host.apply(NAME, request, client().caller)).toMatchObject({
      ok: false,
      code: "invalid_params",
      message: ITEMS_INVALID,
    });
    const uploadId = sealed(set.scope);
    const who = client();
    expect(
      await set.host.apply(NAME, request, who.caller, {
        upload: { id: uploadId, scope: set.scope },
      }),
    ).toMatchObject({ ok: true });
    who.settleOutput();
    // The same upload again: it is gone.
    const again = await set.host.apply(NAME, request, client().caller, {
      upload: { id: uploadId, scope: set.scope },
    });
    expect(again).toMatchObject({ ok: false, code: "invalid_params" });
    expect([ITEMS_INVALID, UPLOAD_EXPIRED]).toContain(
      !again.ok && again.message,
    );
    expect(
      await set.host.apply(NAME, request, client().caller, {
        upload: { id: "never-opened", scope: set.scope },
      }),
    ).toMatchObject({ ok: false, code: "invalid_params" });
    expect(driveWrites(seen).map((r) => r.method)).toEqual(["POST", "PUT"]);
  });

  test("a stopped caller is fenced before the initiation: nothing sent", async () => {
    const cancel = new AbortController();
    cancel.abort();
    const { answer, seen } = await applied({
      who: client(driveView(), { signal: cancel.signal }),
    });
    expect(answer).toMatchObject({
      ok: false,
      code: "tool_error",
      message: STOPPED,
      effects: "none",
    });
    expect(driveWrites(seen)).toEqual([]);
  });

  test("past the stop cutoff nothing is sent", async () => {
    const set = edge();
    const proposal = await prepared(set);
    const uploadId = sealed(set.scope);
    vi.useFakeTimers();
    const seen = stubDriveFetch();
    const who = client(driveView(), { held: true });
    const pending = set.host.apply(
      NAME,
      { site: proposal.site, items: proposal.items },
      who.caller,
      { upload: { id: uploadId, scope: set.scope } },
    );
    // 45 s plus one second per started MiB, less the 7 s cutoff.
    await vi.advanceTimersByTimeAsync(39_001);
    who.release();
    expect(await pending).toMatchObject({
      ok: false,
      code: "tool_error",
      message: STOP_TEXT,
      effects: "none",
    });
    expect(driveWrites(seen)).toEqual([]);
    who.settleOutput();
  });

  test("the deadline during the credential read ends with nothing sent", async () => {
    const set = edge();
    const proposal = await prepared(set);
    const uploadId = sealed(set.scope);
    vi.useFakeTimers();
    const seen = stubDriveFetch();
    const who = client(driveView(), { held: true });
    const pending = set.host.apply(
      NAME,
      { site: proposal.site, items: proposal.items },
      who.caller,
      { upload: { id: uploadId, scope: set.scope } },
    );
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await pending).toEqual({
      ok: false,
      code: "timeout",
      message: WRITE_TIMEOUT,
      effects: "none",
    });
    who.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
    who.settleOutput();
  });

  test("a refused initiation wrote nothing; every failure once the PUT left says the file may be there", async () => {
    const notStarted: Parameters<typeof stubDriveFetch>[0][] = [
      (seen) =>
        seen.method === "POST" ? driveJson({ error: {} }, 500) : undefined,
      (seen) =>
        seen.method === "POST"
          ? new Response(null, {
              status: 200,
              headers: {
                location: `https://evil.example/?upload_id=${DRIVE_SESSION_ID}`,
              },
            })
          : undefined,
      (seen) =>
        seen.method === "POST"
          ? Promise.reject(new TypeError("socket closed"))
          : undefined,
    ];
    for (const override of notStarted) {
      const { answer, seen } = await applied({ override });
      expect(answer).toEqual({
        ok: false,
        code: "tool_error",
        message: DRIVE_UPLOAD_EDGE_TEXT["not-started"],
        effects: "none",
        itemEffects: ["none"],
      });
      expect(driveWrites(seen).map((r) => r.method)).toEqual(["POST"]);
      expectFixed(answer);
    }
    const unconfirmed: Parameters<typeof stubDriveFetch>[0][] = [
      (seen) =>
        seen.method === "PUT" ? driveJson({ error: {} }, 500) : undefined,
      (seen) =>
        seen.method === "PUT"
          ? Promise.reject(new TypeError("socket closed"))
          : undefined,
      (seen) =>
        seen.method === "PUT"
          ? driveJson({ kind: "drive#file", id: "otherFile" })
          : undefined,
      (seen) =>
        seen.method === "PUT"
          ? new Response("not json", { status: 200 })
          : undefined,
    ];
    for (const override of unconfirmed) {
      const { answer, seen } = await applied({ override });
      expect(answer).toEqual({
        ok: false,
        code: "tool_error",
        message: DRIVE_UPLOAD_EDGE_TEXT.unconfirmed,
        effects: "possible",
        itemEffects: ["possible"],
      });
      expect(driveWrites(seen).map((r) => r.method)).toEqual(["POST", "PUT"]);
      expectFixed(answer);
    }
  });

  test("a moved head revision refuses the replace before any write", async () => {
    const { answer, seen } = await applied({
      item: REPLACE,
      override: (request) =>
        request.url.includes(`/drive/v3/files/${DRIVE_TARGET.id}?`)
          ? driveJson({ ...DRIVE_TARGET, headRevisionId: "0BrevBBB" })
          : undefined,
    });
    expect(answer).toMatchObject({
      ok: false,
      code: "tool_error",
      message: DRIVE_UPLOAD_EDGE_TEXT["target-changed"],
      effects: "none",
    });
    expect(driveWrites(seen)).toEqual([]);
  });

  test("the deadline during the PUT aborts it; the file may be there", async () => {
    const set = edge();
    const proposal = await prepared(set);
    const uploadId = sealed(set.scope);
    vi.useFakeTimers();
    const seen = stubDriveFetch((request, init) =>
      request.method === "PUT"
        ? new Promise<Response>((_, reject) =>
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            ),
          )
        : undefined,
    );
    const who = client();
    const pending = set.host.apply(
      NAME,
      { site: proposal.site, items: proposal.items },
      who.caller,
      { upload: { id: uploadId, scope: set.scope } },
    );
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await pending).toEqual({
      ok: false,
      code: "timeout",
      message: WRITE_TIMEOUT,
      effects: "possible",
      itemEffects: ["possible"],
    });
    expect(driveWrites(seen).map((r) => r.method)).toEqual(["POST", "PUT"]);
    who.settleOutput();
  });
});

describe("google_drive_upload refusal texts", () => {
  const codes = Object.keys(DRIVE_UPLOAD_EDGE_TEXT) as DriveUploadRefusalCode[];

  test("every refusal code answers its fixed edge text from prepare, never the local one", async () => {
    for (const code of codes) {
      core.plan = () =>
        Promise.reject(
          new DriveUploadRefusal(
            code,
            `Local text naming ${DRIVE_FOLDER.name}`,
          ),
        );
      stubDriveFetch();
      const answer = await edge().host.prepare(
        NAME,
        { items: [CREATE] },
        client().caller,
        { uploads: [ENTRY] },
      );
      expect(answer, code).toEqual({
        ok: false,
        code: "tool_error",
        message: DRIVE_UPLOAD_EDGE_TEXT[code],
      });
      expectFixed(answer);
    }
  });

  test("every refusal code answers its fixed edge text from apply", async () => {
    for (const code of codes) {
      core.apply = () =>
        Promise.reject(
          new DriveUploadRefusal(
            code,
            `Local text naming ${DRIVE_TARGET.name}`,
          ),
        );
      const { answer } = await applied();
      expect(answer, code).toMatchObject({
        ok: false,
        code: "tool_error",
        message: DRIVE_UPLOAD_EDGE_TEXT[code],
      });
      expectFixed(answer);
    }
  });

  test("other failures before the PUT: the store's mismatch, the read core's text, else no answer", async () => {
    const cases: [unknown, string][] = [
      [new UploadMismatchError(), UPLOAD_MISMATCH],
      [new GoogleHttpError("drive", 404, DRIVE_FOLDER.name), NOT_FOUND],
      [new Error(`boom ${DRIVE_TOKEN}`), NO_ANSWER],
    ];
    for (const [err, message] of cases) {
      core.apply = () => Promise.reject(err);
      const { answer } = await applied();
      expect(answer).toMatchObject({ ok: false, code: "tool_error", message });
      expectFixed(answer);
    }
  });
});

describe("google_drive_upload routes", () => {
  test("a client's tools.call is two-phase only", async () => {
    const seen = stubDriveFetch();
    const who = client();
    expect(
      await edge().host.callForClient(NAME, { items: [CREATE] }, who.caller),
    ).toEqual({ ok: false, code: "invalid_params", message: TWO_PHASE_ONLY });
    expect(who.reads()).toBe(0);
    expect(seen).toEqual([]);
  });

  test("the client listing is the two-phase google:write and its schema; /mcp lists its own form", () => {
    const { host } = edge();
    const listed = host.list(() => true).find((tool) => tool.name === NAME);
    expect(listed).toMatchObject({
      effect: "write",
      actionKey: "google:write",
      twoPhase: true,
      inputSchema: googleDriveUploadParamsSchema,
    });
    const mcp = host.mcpList(() => true).find((tool) => tool.name === NAME);
    expect(mcp?.inputSchema).toEqual(mcpDriveUploadParamsSchema);
    const item = mcpDriveUploadParamsSchema.properties.items.items;
    expect(Object.keys(item.properties).sort()).toEqual(
      [
        "convertTo",
        "fileId",
        "fileName",
        "operation",
        "parentId",
        "sha256",
        "size",
        "sourceUploadRef",
      ].sort(),
    );
    expect(item.required).toEqual([
      "operation",
      "sourceUploadRef",
      "fileName",
      "size",
      "sha256",
    ]);
    expect(item.additionalProperties).toBe(false);
    // Both meanings of fileName, in the description and the field.
    for (const text of [
      mcp?.description,
      item.properties.fileName.description,
    ]) {
      expect(text).toContain("gateway_upload_begin");
      expect(text).toMatch(
        /create: fileName becomes the new file's name|create: the new file's name/,
      );
      expect(text).toMatch(/without its extension when converting/);
      expect(text).toMatch(
        /replace: (fileName only names the source|the uploaded source's name only)/,
      );
    }
    expect(mcp?.description).toMatch(/keeps its name, folder and id/);
    expect(mcp?.description).not.toBe(GOOGLE_DRIVE_UPLOAD_DESCRIPTION);
    expect(mcp?.description.length).toBeLessThanOrEqual(1_024);
  });
});

/* ------------------------------ /mcp (M3) ------------------------------ */

const OWNER: TransferCaller = {
  userId: "user-mcp-1",
  binding: { path: "relay", clientId: "client-mcp-1" },
};
const MCP_SOURCE = new TextEncoder().encode("MCP-DOCX-BYTES-report-0123456789");
const REF = "ref-drive-1";

/** A `/mcp` caller: counted credential reads, both holds, the identity. */
function mcpWho(view: object = driveView(), owner: TransferCaller = OWNER) {
  const holds: (() => void)[] = [];
  let reads = 0;
  const caller: ToolCaller = {
    clientId:
      owner.binding.path === "relay" ? owner.binding.clientId : "client-mcp",
    exposed: () => true,
    credential: () => {
      reads += 1;
      return Promise.resolve({ ok: true, credential: JSON.stringify(view) });
    },
    onSettled: (fn) => void holds.push(fn),
    onDelivered: (fn) => fn(true),
    transferCaller: owner,
  };
  return {
    caller,
    reads: () => reads,
    settle: () => holds.splice(0).forEach((fn) => fn()),
  };
}

/** Begin's metadata for one file. */
function declared(
  fileName = "report.docx",
  bytes = MCP_SOURCE,
  mimeType?: string,
) {
  return {
    ref: REF,
    fileName,
    size: bytes.byteLength,
    sha256: sha(bytes),
    ...(mimeType === undefined ? {} : { mimeType }),
  };
}

/**
 * An upload in `owner`'s scope as begin and the PUT leave it: sealed unless
 * `receiving`, when `finish` completes it later.
 */
function uploaded(
  set: ReturnType<typeof edge>,
  file = declared(),
  options: {
    bytes?: Uint8Array;
    receiving?: boolean;
    owner?: TransferCaller;
  } = {},
) {
  const bytes = options.bytes ?? MCP_SOURCE;
  const owner = options.owner ?? OWNER;
  const opened = set.uploads.transfers.open(
    { userId: owner.userId, binding: owner.binding },
    [file],
    () => {},
  );
  if (!opened.ok) throw new Error(opened.message);
  opened.delivered(true);
  const writer = set.uploads.transfers.take(opened.uploadId, file.ref)!;
  writer.put(bytes);
  if (!options.receiving) writer.finish();
  return { finish: () => writer.finish() };
}

/** An answer's text; fails the test on a refusal. */
function textOf(answer: { ok: boolean; text?: string; message?: string }) {
  assert.ok(answer.ok, answer.message);
  return answer.text!;
}

/** The `/mcp` item naming `file`, with the operation's own fields. */
const mcpCreate = (file = declared(), extra: object = {}) => ({
  operation: "create",
  sourceUploadRef: file.ref,
  fileName: file.fileName,
  size: file.size,
  sha256: file.sha256,
  ...extra,
});
const mcpReplace = (file = declared("new.pdf"), extra: object = {}) => ({
  operation: "replace",
  sourceUploadRef: file.ref,
  fileName: file.fileName,
  size: file.size,
  sha256: file.sha256,
  fileId: DRIVE_TARGET.id,
  ...extra,
});

/** Records each initiation's declared type, then answers as Drive. */
function typesSeen() {
  const types: (string | null)[] = [];
  const seen = stubDriveFetch((_entry, init) => {
    const type = new Headers(init.headers).get("x-upload-content-type");
    if (type !== null) types.push(type);
    return undefined;
  });
  return { seen, types };
}

describe("google_drive_upload on /mcp (M3)", () => {
  test("classify: every well-formed create or replace is a ref, all else invalid, never none", () => {
    const file = declared();
    expect(classifyDriveUploadItem(mcpCreate(file))).toEqual({
      kind: "ref",
      ref: REF,
      fileName: file.fileName,
      size: file.size,
      sha256: file.sha256,
    });
    expect(
      classifyDriveUploadItem(
        mcpCreate(file, { parentId: DRIVE_FOLDER.id, convertTo: "document" }),
      ).kind,
    ).toBe("ref");
    expect(classifyDriveUploadItem(mcpReplace()).kind).toBe("ref");
    const invalid: unknown[] = [
      null,
      "item",
      {},
      { operation: "create" },
      { ...mcpCreate(file), operation: "rename" },
      { ...mcpCreate(file), operation: undefined },
      // create's and replace's own fields
      mcpCreate(file, { fileId: DRIVE_TARGET.id }),
      { ...mcpReplace(), fileId: undefined },
      mcpReplace(undefined, { parentId: DRIVE_FOLDER.id }),
      mcpReplace(undefined, { convertTo: "document" }),
      // each upload field missing or malformed
      ...["sourceUploadRef", "fileName", "size", "sha256"].map((key) => ({
        ...mcpCreate(file),
        [key]: undefined,
      })),
      { ...mcpCreate(file), sourceUploadRef: 7 },
      { ...mcpCreate(file), size: 0 },
      { ...mcpCreate(file), size: 1.5 },
      { ...mcpCreate(file), size: "32" },
      { ...mcpCreate(file), size: 100 * MIB + 1 },
      { ...mcpCreate(file), sha256: file.sha256.toUpperCase() },
      { ...mcpCreate(file), sha256: file.sha256.slice(1) },
      // non-canonical names
      ...[
        "",
        " report.docx",
        "report.docx ",
        "a/b.docx",
        "a\\b.docx",
        "a\u0001b",
        "x".repeat(256),
      ].map((fileName) => ({ ...mcpCreate(file), fileName })),
      ...[" new.pdf", "dir/new.pdf"].map((fileName) => ({
        ...mcpReplace(),
        fileName,
      })),
    ];
    for (const item of invalid)
      expect(classifyDriveUploadItem(item), JSON.stringify(item)).toEqual({
        kind: "invalid",
      });
  });

  test("begin is listed only while Drive's upload (or another upload tool) passes /mcp's policy", () => {
    const { host } = edge();
    const otherUploads = new Set([
      "jira_mutate_issue",
      "confluence_mutate_page",
    ]);
    const driveOff = (name: string) => name !== NAME && !otherUploads.has(name);
    const driveOn = (name: string) => !otherUploads.has(name);
    expect(host.admitsUploads(driveOff)).toBe(false);
    expect(host.mcpListing(driveOff).map((tool) => tool.name)).not.toContain(
      GATEWAY_UPLOAD_BEGIN,
    );
    expect(host.admitsUploads(driveOn)).toBe(true);
    const listing = host.mcpListing(driveOn).map((tool) => tool.name);
    expect(listing).toContain(NAME);
    expect(listing).toContain(GATEWAY_UPLOAD_BEGIN);
    // Drive adds no deadline of its own: PR1's write base and upload ceiling.
    expect(googleDriveUpload.deadlineMs).toBe(WRITE_DEADLINE_MS);
    expect(mcpDeadlineMs([googleDriveUpload])).toBe(UPLOAD_APPLY_MAX_MS);
    expect(uploadApplyDeadlineMs(100 * MIB)).toBe(UPLOAD_APPLY_MAX_MS);
  });

  test("the client form, a name or a missing upload field is invalid_params before any claim or read", async () => {
    const set = edge();
    const seen = stubDriveFetch();
    uploaded(set);
    const who = mcpWho();
    const file = declared();
    const refused = [
      { ...mcpCreate(file), sourceAttachmentId: "stage-1" },
      { ...mcpCreate(file), sourcePath: "/home/ada/report.docx" },
      { ...mcpCreate(file), name: "Other.docx" },
      { ...mcpCreate(file), fileName: undefined },
      mcpCreate(file, { fileId: DRIVE_TARGET.id }),
      mcpReplace(declared(), { convertTo: "document" }),
      { ...mcpCreate(file), fileName: " report.docx" },
    ];
    for (const item of refused) {
      const answer = await set.host.mcpCall(
        NAME,
        { items: [item] },
        who.caller,
      );
      expect(answer, JSON.stringify(item)).toMatchObject({
        ok: false,
        code: "invalid_params",
      });
    }
    // The classify refusals answer the host's fixed text.
    expect(
      await set.host.mcpCall(
        NAME,
        { items: [mcpCreate(file, { fileId: DRIVE_TARGET.id })] },
        who.caller,
      ),
    ).toEqual({
      ok: false,
      code: "invalid_params",
      message: UPLOAD_ITEM_INVALID,
    });
    expect(who.reads()).toBe(0);
    expect(seen).toEqual([]);
    // Nothing was claimed: the upload still runs.
    const answer = await set.host.mcpCall(
      NAME,
      { items: [mcpCreate(file)] },
      who.caller,
    );
    who.settle();
    expect(answer).toMatchObject({ ok: true });
  });

  test.each([
    ["fileName", { fileName: "other.docx" }],
    ["size", { size: MCP_SOURCE.byteLength + 1 }],
    ["sha256", { sha256: "0".repeat(64) }],
  ])(
    "a %s that differs from begin's discards the upload with nothing read or sent",
    async (_field, change) => {
      const set = edge();
      const seen = stubDriveFetch();
      uploaded(set);
      const who = mcpWho();
      const answer = await set.host.mcpCall(
        NAME,
        { items: [{ ...mcpCreate(), ...change }] },
        who.caller,
      );
      who.settle();
      expect(answer).toEqual({
        ok: false,
        code: "invalid_params",
        message: TRANSFER_MISMATCH,
      });
      // Discarded: the matching call now finds nothing.
      expect(
        await set.host.mcpCall(NAME, { items: [mcpCreate()] }, who.caller),
      ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
      who.settle();
      expect(who.reads()).toBe(0);
      expect(seen).toEqual([]);
    },
  );

  test("unknown, foreign, receiving and attached refs are refused, touching nothing", async () => {
    const set = edge();
    const seen = stubDriveFetch();
    const who = mcpWho();
    // Unknown.
    expect(
      await set.host.mcpCall(NAME, { items: [mcpCreate()] }, who.caller),
    ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
    // Foreign: another user's upload stays the owner's.
    uploaded(set);
    const stranger = mcpWho(driveView(), {
      userId: "user-mcp-2",
      binding: { path: "relay", clientId: "client-mcp-2" },
    });
    expect(
      await set.host.mcpCall(NAME, { items: [mcpCreate()] }, stranger.caller),
    ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
    stranger.settle();
    expect(stranger.reads()).toBe(0);
    // Attached: claimed by a call still running.
    let release: () => void = () => {};
    core.plan = () =>
      new Promise<never>((_resolve, reject) => {
        release = () => reject(new DriveUploadRefusal("input", "fixture"));
      });
    const running = set.host.mcpCall(
      NAME,
      { items: [mcpCreate()] },
      who.caller,
    );
    await vi.waitFor(() => expect(who.reads()).toBe(1));
    expect(
      await set.host.mcpCall(NAME, { items: [mcpCreate()] }, mcpWho().caller),
    ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
    release();
    expect(await running).toEqual({
      ok: false,
      code: "tool_error",
      message: `${DRIVE_UPLOAD_EDGE_TEXT.input} ${DRIVE_UPLOAD_USED_UP}`,
    });
    who.settle();
    core.plan = undefined;
    // Receiving: refused untouched; once finished, the same claim runs.
    const late = edge();
    const stream = uploaded(late, declared(), { receiving: true });
    const lateWho = mcpWho();
    expect(
      await late.host.mcpCall(NAME, { items: [mcpCreate()] }, lateWho.caller),
    ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_RECEIVING });
    expect(lateWho.reads()).toBe(0);
    expect(driveWrites(seen)).toEqual([]);
    stream.finish();
    const answer = await late.host.mcpCall(
      NAME,
      { items: [mcpCreate()] },
      lateWho.caller,
    );
    lateWho.settle();
    expect(answer).toMatchObject({ ok: true });
  });

  test('a create converts report.docx into the Google Doc "report" and echoes what fileName meant', async () => {
    const set = edge();
    const { seen, types } = typesSeen();
    const file = declared();
    uploaded(set, file);
    const who = mcpWho();
    const answer = await set.host.mcpCall(
      NAME,
      {
        items: [
          mcpCreate(file, { parentId: DRIVE_FOLDER.id, convertTo: "document" }),
        ],
      },
      who.caller,
    );
    who.settle();
    assert.ok(answer.ok, JSON.stringify(answer));
    const writes = driveWrites(seen);
    expect(writes.map((request) => request.method)).toEqual(["POST", "PUT"]);
    expect(JSON.parse(writes[0]!.body!)).toEqual({
      name: "report",
      parents: [DRIVE_FOLDER.id],
      mimeType: "application/vnd.google-apps.document",
    });
    expect(types).toEqual([DOCX]);
    expect(writes[1]!.bytes).toEqual(Buffer.from(MCP_SOURCE));
    expect(writes[1]!.authorization).toBeNull();
    expect(JSON.parse(textOf(answer))).toEqual({
      status: "uploaded",
      operation: "create",
      file: {
        id: NEW_FILE_ID,
        name: "report",
        mimeType: "application/vnd.google-apps.document",
        webViewLink: NEW_FILE_LINK,
      },
      source: { fileName: file.fileName, size: file.size, sha256: file.sha256 },
      note: DRIVE_UPLOAD_NOTE.converted,
    });
    for (const secret of [DRIVE_TOKEN, DRIVE_SESSION_ID])
      expect(JSON.stringify(answer)).not.toContain(secret);
    // Used: the ref is gone.
    expect(
      await set.host.mcpCall(NAME, { items: [mcpCreate(file)] }, who.caller),
    ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
  });

  test("a create without convertTo keeps fileName whole in My Drive's root", async () => {
    const set = edge();
    const seen = stubDriveFetch();
    const file = declared("report.docx");
    uploaded(set, file);
    const who = mcpWho();
    const answer = await set.host.mcpCall(
      NAME,
      { items: [mcpCreate(file)] },
      who.caller,
    );
    who.settle();
    assert.ok(answer.ok, JSON.stringify(answer));
    expect(JSON.parse(driveWrites(seen)[0]!.body!)).toEqual({
      name: "report.docx",
      parents: ["root-ABC"],
    });
    expect(JSON.parse(textOf(answer))).toMatchObject({
      operation: "create",
      file: { name: "report.docx" },
      note: DRIVE_UPLOAD_NOTE.create,
    });
  });

  test("a replace never renames: empty initiation metadata, the target keeps its name", async () => {
    const set = edge();
    const seen = stubDriveFetch();
    const file = declared("new.pdf");
    uploaded(set, file);
    const who = mcpWho();
    const answer = await set.host.mcpCall(
      NAME,
      { items: [mcpReplace(file)] },
      who.caller,
    );
    who.settle();
    assert.ok(answer.ok, JSON.stringify(answer));
    const writes = driveWrites(seen);
    expect(writes.map((request) => request.method)).toEqual(["PATCH", "PUT"]);
    expect(writes[0]!.url).toContain(`/files/${DRIVE_TARGET.id}?`);
    expect(JSON.parse(writes[0]!.body!)).toEqual({});
    expect(JSON.stringify(writes)).not.toContain("new.pdf");
    expect(JSON.parse(textOf(answer))).toEqual({
      status: "uploaded",
      operation: "replace",
      file: {
        id: DRIVE_TARGET.id,
        name: DRIVE_TARGET.name,
        mimeType: DRIVE_TARGET.mimeType,
        webViewLink: DRIVE_TARGET.webViewLink,
      },
      source: { fileName: "new.pdf", size: file.size, sha256: file.sha256 },
      note: DRIVE_UPLOAD_NOTE.replace,
    });
  });

  test.each([
    ["notes.md", "text/x-fixture", "text/markdown"],
    ["blob.zz9", "application/x-fixture", "application/x-fixture"],
    ["blob.zz9", "not a type", "application/octet-stream"],
    ["blob.zz9", undefined, "application/octet-stream"],
  ])(
    "%s with hint %s uploads as %s: the name first, the hint only as a fallback",
    async (fileName, hint, expected) => {
      const set = edge();
      const { types } = typesSeen();
      const file = declared(fileName, MCP_SOURCE, hint);
      uploaded(set, file);
      const who = mcpWho();
      const answer = await set.host.mcpCall(
        NAME,
        { items: [mcpCreate(file)] },
        who.caller,
      );
      who.settle();
      expect(answer).toMatchObject({ ok: true });
      expect(types).toEqual([expected]);
    },
  );

  test("a refusal after the claim says the upload was used up; the ref is refused after", async () => {
    const invalidView =
      "The stored Google credential is invalid; connect Google again on the gateway's page.";
    const cases: [object, object, string][] = [
      [
        driveView({
          scope: "openid https://www.googleapis.com/auth/drive.readonly",
        }),
        mcpCreate(),
        `${SCOPE_TEXT} ${DRIVE_UPLOAD_USED_UP}`,
      ],
      [
        // The view's own decoder refuses it, after the claim too.
        driveView({ subject: "not a subject!" }),
        mcpCreate(),
        `${invalidView} ${DRIVE_UPLOAD_USED_UP}`,
      ],
      [
        driveView(),
        mcpCreate(declared("notes.bin"), { convertTo: "document" }),
        `${DRIVE_UPLOAD_EDGE_TEXT.conversion} ${DRIVE_UPLOAD_USED_UP}`,
      ],
      [
        driveView(),
        mcpReplace(declared(), { fileId: "missingFile9" }),
        `${DRIVE_UPLOAD_EDGE_TEXT["target-unusable"]} ${DRIVE_UPLOAD_USED_UP}`,
      ],
    ];
    for (const [view, item, message] of cases) {
      const set = edge();
      const seen = stubDriveFetch();
      const typed = item as { fileName: string };
      uploaded(set, declared(typed.fileName));
      const who = mcpWho(view);
      const answer = await set.host.mcpCall(
        NAME,
        { items: [item] },
        who.caller,
      );
      who.settle();
      expect(answer, message).toEqual({
        ok: false,
        code: "tool_error",
        message,
      });
      expect(driveWrites(seen)).toEqual([]);
      expectFixed(answer);
      expect(
        await set.host.mcpCall(NAME, { items: [item] }, mcpWho().caller),
      ).toEqual({ ok: false, code: "tool_error", message: TRANSFER_UNKNOWN });
    }
  });

  test("a failure after the PUT left says only that the file may be there", async () => {
    const set = edge();
    const seen = stubDriveFetch((entry) =>
      entry.method === "PUT" ? driveJson({ error: {} }, 500) : undefined,
    );
    uploaded(set);
    const who = mcpWho();
    const answer = await set.host.mcpCall(
      NAME,
      { items: [mcpCreate()] },
      who.caller,
    );
    who.settle();
    expect(answer).toEqual({
      ok: false,
      code: "tool_error",
      message: DRIVE_UPLOAD_EDGE_TEXT.unconfirmed,
    });
    expect(driveWrites(seen).map((request) => request.method)).toEqual([
      "POST",
      "PUT",
    ]);
  });

  test("execute without a claimed upload refuses before the credential", async () => {
    let reads = 0;
    await expect(
      googleDriveUpload.execute(
        { items: [mcpCreate()] },
        {
          signal: new AbortController().signal,
          deadlineAt: Date.now() + WRITE_DEADLINE_MS,
          credential: () => {
            reads += 1;
            return Promise.resolve(driveView() as never);
          },
        },
      ),
    ).rejects.toThrow(MCP_UNAVAILABLE);
    expect(reads).toBe(0);
  });
});
