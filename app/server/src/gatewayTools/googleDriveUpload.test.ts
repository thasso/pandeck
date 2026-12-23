/**
 * The edge's Google Drive upload (Task-1713 M2) through the tool host over
 * the real edge tools and upload store, with global `fetch` stubbed by a
 * fake Drive (`test/driveUploadFetch.ts`) and refusing by default: prepare's
 * order (the declared source before the credential, then the subject, the
 * scope and the reads), apply's bound, closed check, upload, fence and
 * ledger, each refusal code's fixed text, the sentinels (the token and the
 * session URI in no answer or log line), and the routes (`/mcp` refuses,
 * a client's `tools.call` is two-phase only).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GOOGLE_DRIVE_UPLOAD_DESCRIPTION,
  DRIVE_UPLOAD_EDGE_TEXT,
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
import { createFileBudget, type ToolCaller } from "./host.ts";
import { createEdgeTools } from "./index.ts";
import {
  ITEMS_INVALID,
  STOPPED,
  TWO_PHASE_ONLY,
  type ApplyAnswer,
} from "./twoPhase.ts";
import {
  UPLOAD_EXPIRED,
  UPLOAD_MISMATCH,
  UPLOAD_SOURCE_MISSING,
  UploadMismatchError,
  type UploadEntry,
  type UploadScope,
} from "./uploads.ts";
import { STOP_TEXT } from "./writeCall.ts";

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
  test("/mcp refuses every call before the credential", async () => {
    const seen = stubDriveFetch();
    const who = client();
    for (const args of [{ items: [CREATE] }, { items: [REPLACE] }])
      expect(await edge().host.mcpCall(NAME, args, who.caller)).toEqual({
        ok: false,
        code: "tool_error",
        message: MCP_UNAVAILABLE,
      });
    expect(who.reads()).toBe(0);
    expect(seen).toEqual([]);
  });

  test("a client's tools.call is two-phase only", async () => {
    const seen = stubDriveFetch();
    const who = client();
    expect(
      await edge().host.callForClient(NAME, { items: [CREATE] }, who.caller),
    ).toEqual({ ok: false, code: "invalid_params", message: TWO_PHASE_ONLY });
    expect(who.reads()).toBe(0);
    expect(seen).toEqual([]);
  });

  test("the client listing is a two-phase google:write; /mcp's description says it is not available", () => {
    const { host } = edge();
    const listed = host.list(() => true).find((tool) => tool.name === NAME);
    expect(listed).toMatchObject({
      effect: "write",
      actionKey: "google:write",
      twoPhase: true,
    });
    const mcp = host.mcpList(() => true).find((tool) => tool.name === NAME);
    expect(mcp?.description).toMatch(/Not available on this connection yet/);
    expect(mcp?.description).not.toBe(GOOGLE_DRIVE_UPLOAD_DESCRIPTION);
  });
});
