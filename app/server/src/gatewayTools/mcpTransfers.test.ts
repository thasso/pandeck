/**
 * `/mcp` transfers (Task-1470 PR1): `begin`'s checks and answer (AC1/AC2),
 * the store's transfer scope with its start, idle and total bounds (AC9),
 * the HTTP-only end-of-body seal, the claim's ownership rules (AC7) and
 * every terminal path's cleanup. Every value is fake; expected digests are
 * computed from the `i % 251` fixtures.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { TransferCaller } from "./descriptor.ts";
import { createFileBudget, type FileBudget } from "./host.ts";
import { MCP_FILE_OUTPUT_MS } from "./fileBodyWriter.ts";
import {
  BEGIN_RELAY_TOO_OLD,
  BEGIN_UNAVAILABLE,
  DOWNLOAD_TEXT,
  TRANSFER_TEXT,
  canonicalFileName,
  createMcpTransfers,
  downloadCommand,
  heldByTransfer,
  transferCommand,
  type TransferRoute,
} from "./mcpTransfers.ts";
import {
  MCP_TRANSFER_IDLE_MS,
  MCP_TRANSFER_START_MS,
  TRANSFER_MISMATCH,
  TRANSFER_MIXED,
  TRANSFER_RECEIVING,
  TRANSFER_UNKNOWN,
  UPLOAD_BUSY,
  UPLOAD_MAX_UNATTACHED_MS,
  UPLOAD_MISMATCH,
  UploadMismatchError,
  createUploadStore,
  type TransferClaimItem,
  type TransferOwner,
} from "./uploads.ts";

const MIB = 1024 * 1024;
const fixture = (size: number, seed = 0) =>
  Uint8Array.from({ length: size }, (_, i) => (i + seed) % 251);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const RELAY: TransferCaller = {
  userId: "user-1",
  binding: { path: "relay", clientId: "client-1" },
  origin: "http://127.0.0.1:4100",
};
const owner = (caller: TransferCaller = RELAY): TransferOwner => ({
  userId: caller.userId,
  binding: caller.binding,
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(
  options: {
    budget?: FileBudget;
    maxUnattachedMs?: number;
  } = {},
) {
  const fileBudget = options.budget ?? createFileBudget();
  const store = createUploadStore({
    fileBudget,
    ...(options.maxUnattachedMs === undefined
      ? {}
      : { maxUnattachedMs: options.maxUnattachedMs }),
  });
  const transfers = createMcpTransfers({
    store: store.transfers,
    admits: () => true,
    log: () => {},
  });
  /** Nothing held anywhere: budget, uploads, scopes, addresses (AC9). */
  const empty = () => {
    expect(fileBudget.reserved).toBe(0);
    expect(store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
    expect(transfers.addresses).toBe(0);
  };
  return { fileBudget, store, transfers, empty };
}

type Setup = ReturnType<typeof setup>;

/** A delivered begin of `files`, with the upload's id from the store. */
function begun(
  { transfers }: Setup,
  files: Uint8Array[],
  caller: TransferCaller = RELAY,
) {
  const outcome = transfers.begin(
    files.map((bytes, i) => ({
      fileName: `f${i}.bin`,
      size: bytes.byteLength,
      sha256: sha(bytes),
      mimeType: "application/octet-stream",
    })),
    caller,
  );
  if (!outcome.ok) throw new Error(outcome.message);
  outcome.delivered(true);
  return outcome;
}

/** An upload opened directly in the store, with its writers. */
function opened(s: Setup, files: Uint8Array[], caller: TransferCaller = RELAY) {
  let gone = 0;
  const items: TransferClaimItem[] = files.map((bytes, i) => ({
    ref: `upr_${i}`,
    fileName: `f${i}.bin`,
    size: bytes.byteLength,
    sha256: sha(bytes),
  }));
  const open = s.store.transfers.open(
    owner(caller),
    items.map((item) => ({ ...item, mimeType: "text/plain" })),
    () => {
      gone += 1;
    },
  );
  if (!open.ok) throw new Error(open.message);
  open.delivered(true);
  const send = (i: number) => {
    const writer = s.store.transfers.take(open.uploadId, `upr_${i}`);
    if (!writer) throw new Error("not taken");
    for (let offset = 0; offset < files[i]!.byteLength; offset += MIB)
      expect(writer.put(files[i]!.subarray(offset, offset + MIB))).toEqual({
        ok: true,
      });
    return writer.finish();
  };
  return { open, items, send, gone: () => gone };
}

describe("begin", () => {
  test("answers each file's ref, address and command, with one reservation", () => {
    const s = setup();
    const files = [fixture(1024), fixture(3 * MIB + 5, 7)];
    const outcome = s.transfers.begin(
      files.map((bytes, i) => ({
        fileName: i === 0 ? "notes.txt" : "notes.txt",
        size: bytes.byteLength,
        sha256: sha(bytes),
      })),
      RELAY,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const total = files[0]!.byteLength + files[1]!.byteLength;
    expect(s.fileBudget.reserved).toBe(2 * total + 2 * MIB);
    expect(s.transfers.addresses).toBe(2);
    expect(s.store.transfers.held).toEqual({ uploads: 1, scopes: 1 });
    expect(outcome.answer.expiresInSeconds).toBe(120);
    expect(outcome.answer.next).toContain("on its own, not chained");
    const urls = new Set<string>();
    outcome.answer.files.forEach((file, i) => {
      expect(file.sourceUploadRef).toMatch(/^upr_[0-9a-f]{32}$/);
      expect(file.fileName).toBe("notes.txt");
      expect(file.size).toBe(files[i]!.byteLength);
      expect(file.sha256).toBe(sha(files[i]!));
      expect(file.put.method).toBe("PUT");
      expect(file.put.url).toMatch(
        /^http:\/\/127\.0\.0\.1:4100\/mcp-transfer\/[0-9a-f]{32}$/,
      );
      urls.add(file.put.url);
      const secret = /'(pgt_[A-Za-z0-9_-]{43})'/.exec(file.put.command)?.[1];
      expect(secret).toBeDefined();
      expect(file.put.command).toBe(transferCommand(secret!, file.put.url));
      expect(file.put.command).toBe(
        `printf 'Authorization: Bearer %s\\n' '${secret}' | curl -q -fsS --max-redirs 0 -H @- -T <local file> '${file.put.url}'`,
      );
      // The URL holds only the id; no file name reaches the command.
      expect(file.put.url).not.toContain(secret!);
      expect(file.put.command).not.toContain("notes.txt");
    });
    expect(urls.size).toBe(2);
  });

  test.each([
    [
      "a padded name",
      { fileName: " a.txt" },
      "fileName must not have leading or trailing whitespace",
    ],
    [
      "a trailing space",
      { fileName: "a.txt " },
      "fileName must not have leading or trailing whitespace",
    ],
    ["an empty name", { fileName: "" }, "fileName must be 1-255 characters"],
    [
      "a blank name",
      { fileName: "   " },
      "fileName must not have leading or trailing whitespace",
    ],
    ["a slash", { fileName: "dir/a.txt" }, "fileName must not contain / or \\"],
    [
      "a backslash",
      { fileName: "dir\\a.txt" },
      "fileName must not contain / or \\",
    ],
    [
      "a control character",
      { fileName: "a\u0007.txt" },
      "fileName must not contain control characters",
    ],
    [
      "a C1 control character",
      { fileName: "a\u0085.txt" },
      "fileName must not contain control characters",
    ],
    [
      "a 256-character name",
      { fileName: "x".repeat(256) },
      "fileName must be 1-255 characters",
    ],
    ["size 0", { size: 0 }, "size must be an integer"],
    ["a fractional size", { size: 1.5 }, "size must be an integer"],
    ["size over 100 MiB", { size: 100 * MIB + 1 }, "size must be an integer"],
    [
      "an uppercase digest",
      { sha256: "A".repeat(64) },
      "sha256 must be 64 lowercase hexadecimal characters",
    ],
    [
      "a short digest",
      { sha256: "a".repeat(63) },
      "sha256 must be 64 lowercase hexadecimal characters",
    ],
    [
      "a 256-character mimeType",
      { mimeType: "m".repeat(256) },
      "mimeType must be a string",
    ],
  ])("refuses %s before any reservation", (_label, change, rule) => {
    const s = setup();
    const outcome = s.transfers.begin(
      [{ fileName: "a.txt", size: 10, sha256: "a".repeat(64), ...change }],
      RELAY,
    );
    expect(outcome).toMatchObject({
      ok: false,
      code: "invalid_params",
      message: expect.stringContaining(`File 1 ${rule}`),
    });
    s.empty();
  });

  test("refuses 0 files, 11 files and more than 100 MiB in all", () => {
    const s = setup();
    const file = { fileName: "a", size: 1, sha256: "a".repeat(64) };
    for (const files of [
      [],
      Array.from({ length: 11 }, () => file),
      [
        { ...file, size: 60 * MIB },
        { ...file, size: 60 * MIB },
      ],
      "not a list",
    ]) {
      const outcome = s.transfers.begin(files, RELAY);
      expect(outcome).toMatchObject({
        ok: false,
        code: "invalid_params",
        message: expect.stringContaining("Nothing was reserved."),
      });
      s.empty();
    }
  });

  test("accepts a 255-character name and ten files of 10 MiB", () => {
    expect(canonicalFileName("x".repeat(255))).toBe(true);
    expect(canonicalFileName("Report (final) ä.pdf")).toBe(true);
    const s = setup();
    const outcome = s.transfers.begin(
      Array.from({ length: 10 }, () => ({
        fileName: "x".repeat(255),
        size: 10 * MIB,
        sha256: "b".repeat(64),
      })),
      RELAY,
    );
    expect(outcome.ok).toBe(true);
  });

  test("a held budget answers busy and stores nothing", () => {
    const s = setup();
    const release = s.fileBudget.reserve(1)!;
    const outcome = s.transfers.begin(
      [{ fileName: "a", size: 1, sha256: "a".repeat(64) }],
      RELAY,
    );
    expect(outcome).toEqual({
      ok: false,
      code: "tool_error",
      message: UPLOAD_BUSY,
    });
    release();
    s.empty();
  });

  test("no transfer identity, or a relay without its port, refuses unreserved", () => {
    const s = setup();
    const files = [{ fileName: "a", size: 1, sha256: "a".repeat(64) }];
    expect(s.transfers.begin(files, undefined)).toMatchObject({
      ok: false,
      message: BEGIN_UNAVAILABLE,
    });
    const { origin: _origin, ...oldRelay } = RELAY;
    expect(s.transfers.begin(files, oldRelay)).toMatchObject({
      ok: false,
      message: BEGIN_RELAY_TOO_OLD,
    });
    expect(
      s.transfers.begin(files, {
        userId: "user-1",
        binding: { path: "direct", grantId: "g1" },
      }),
    ).toMatchObject({ ok: false, message: BEGIN_UNAVAILABLE });
    s.empty();
  });

  test("an answer the edge never flushed discards the upload at once", () => {
    const s = setup();
    const outcome = s.transfers.begin(
      [{ fileName: "a", size: 5, sha256: "a".repeat(64) }],
      RELAY,
    );
    if (!outcome.ok) throw new Error(outcome.message);
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
    outcome.delivered(false);
    s.empty();
  });

  test("a flushed answer keeps the upload until its start window", () => {
    vi.useFakeTimers();
    const s = setup();
    begun(s, [fixture(5)]);
    vi.advanceTimersByTime(MCP_TRANSFER_START_MS - 1);
    expect(s.transfers.addresses).toBe(1);
    vi.advanceTimersByTime(1);
    s.empty();
  });
});

describe("the transfer store", () => {
  test("a take has one winner, and a loser changes nothing", () => {
    const s = setup();
    const { open } = opened(s, [fixture(10)]);
    const writer = s.store.transfers.take(open.uploadId, "upr_0");
    expect(writer).toBeDefined();
    expect(s.store.transfers.take(open.uploadId, "upr_0")).toBeUndefined();
    expect(s.store.transfers.take(open.uploadId, "upr_9")).toBeUndefined();
    expect(s.store.transfers.take("upl-unknown", "upr_0")).toBeUndefined();
    expect(writer!.put(fixture(10))).toEqual({ ok: true });
    expect(writer!.finish()).toEqual({ ok: true, sealed: true });
  });

  test("an HTTP stream seals only at finish, never at its last put", () => {
    const s = setup();
    const bytes = fixture(2 * MIB + 3);
    const { open, items } = opened(s, [bytes]);
    const writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    for (let offset = 0; offset < bytes.byteLength; offset += MIB)
      writer.put(bytes.subarray(offset, offset + MIB));
    // Every byte is here, but the body has not ended: still receiving.
    const early = s.store.transfers.claim(owner(), items);
    expect(early).toMatchObject({ ok: false, message: TRANSFER_RECEIVING });
    expect(s.store.transfers.held.uploads).toBe(1);
    expect(writer.finish()).toEqual({ ok: true, sealed: true });
    const claimed = s.store.transfers.claim(owner(), items);
    expect(claimed.ok).toBe(true);
  });

  test("the last stream's end against a claim: receiving until it finishes", () => {
    const s = setup();
    const files = [fixture(100), fixture(200, 3)];
    const { open, items, send } = opened(s, files);
    expect(send(0)).toEqual({ ok: true, sealed: false });
    const writer = s.store.transfers.take(open.uploadId, "upr_1")!;
    writer.put(files[1]!.subarray(0, 150));
    expect(s.store.transfers.claim(owner(), items)).toMatchObject({
      ok: false,
      code: "tool_error",
      message: TRANSFER_RECEIVING,
    });
    writer.put(files[1]!.subarray(150));
    expect(writer.finish()).toEqual({ ok: true, sealed: true });
    expect(s.store.transfers.claim(owner(), items).ok).toBe(true);
  });

  test("a short body, a digest off by one byte, an overrun and an abort each discard the upload", () => {
    const bytes = fixture(1000);
    // Short.
    let s = setup();
    let { open } = opened(s, [bytes]);
    let writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    writer.put(bytes.subarray(0, 999));
    expect(writer.finish()).toMatchObject({ ok: false });
    s.empty();
    // Off by one byte.
    s = setup();
    ({ open } = opened(s, [bytes]));
    writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    const changed = bytes.slice();
    changed[500] = (changed[500]! + 1) % 256;
    writer.put(changed);
    expect(writer.finish()).toEqual({
      ok: false,
      code: "tool_error",
      message: UPLOAD_MISMATCH,
    });
    s.empty();
    // More than the declared size.
    s = setup();
    ({ open } = opened(s, [bytes]));
    writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    writer.put(bytes);
    expect(writer.put(fixture(1))).toMatchObject({ ok: false });
    s.empty();
    // Aborted mid-body.
    s = setup();
    ({ open } = opened(s, [bytes]));
    writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    writer.put(bytes.subarray(0, 10));
    writer.abort();
    s.empty();
    // A writer is spent once finished: a late put changes nothing.
    s = setup();
    const done = opened(s, [bytes]);
    expect(done.send(0)).toEqual({ ok: true, sealed: true });
    expect(s.store.transfers.held.uploads).toBe(1);
  });

  test("a start-window miss discards the whole upload while another stream progresses", () => {
    vi.useFakeTimers();
    const s = setup();
    const files = [fixture(4 * MIB), fixture(10)];
    const { open, gone } = opened(s, files);
    const writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    for (let step = 0; step < 3; step += 1) {
      vi.advanceTimersByTime(30_000);
      expect(
        writer.put(files[0]!.subarray(step * MIB, (step + 1) * MIB)),
      ).toEqual({ ok: true });
    }
    expect(gone()).toBe(0);
    // 120 s after the open: stream 1 was never taken.
    vi.advanceTimersByTime(30_000);
    expect(gone()).toBe(1);
    s.empty();
    expect(writer.put(files[0]!.subarray(3 * MIB, 3 * MIB + 1))).toMatchObject({
      ok: false,
    });
  });

  test("idle slides with progress and seal, up to the claim", () => {
    vi.useFakeTimers();
    const s = setup();
    const bytes = fixture(3 * MIB);
    const { open, items } = opened(s, [bytes]);
    const writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    for (let step = 0; step < 3; step += 1) {
      vi.advanceTimersByTime(MCP_TRANSFER_IDLE_MS - 1);
      writer.put(bytes.subarray(step * MIB, (step + 1) * MIB));
    }
    vi.advanceTimersByTime(MCP_TRANSFER_IDLE_MS - 1);
    expect(writer.finish()).toEqual({ ok: true, sealed: true });
    vi.advanceTimersByTime(MCP_TRANSFER_IDLE_MS - 1);
    expect(s.store.transfers.held.uploads).toBe(1);
    vi.advanceTimersByTime(1);
    s.empty();
    expect(s.store.transfers.claim(owner(), items)).toMatchObject({
      ok: false,
      message: TRANSFER_UNKNOWN,
    });
  });

  test("the total lifetime ends an upload that keeps progressing", () => {
    vi.useFakeTimers();
    const s = setup();
    const bytes = fixture(20 * MIB);
    const { open } = opened(s, [bytes]);
    const writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    let offset = 0;
    for (let at = 0; at < UPLOAD_MAX_UNATTACHED_MS - 60_000; at += 60_000) {
      vi.advanceTimersByTime(60_000);
      expect(writer.put(bytes.subarray(offset, offset + MIB))).toEqual({
        ok: true,
      });
      offset += MIB;
    }
    vi.advanceTimersByTime(60_000);
    s.empty();
  });

  test("an attached upload is immune to every timer", () => {
    vi.useFakeTimers();
    const s = setup();
    const { items, send } = opened(s, [fixture(10)]);
    send(0);
    const claimed = s.store.transfers.claim(owner(), items);
    expect(claimed.ok).toBe(true);
    vi.advanceTimersByTime(UPLOAD_MAX_UNATTACHED_MS * 2);
    expect(s.store.transfers.held.uploads).toBe(1);
  });
});

describe("claim", () => {
  test("names every stream once with its metadata: attached, released by both holds", async () => {
    const s = setup();
    const files = [fixture(1500), fixture(2 * MIB + 1, 9)];
    const { items, send, gone } = opened(s, files);
    send(0);
    send(1);
    const claimed = s.store.transfers.claim(owner(), [...items].reverse());
    if (!claimed.ok) throw new Error(claimed.message);
    expect(claimed.upload.work).toBe(
      files[0]!.byteLength + files[1]!.byteLength,
    );
    expect([...claimed.entries]).toEqual(
      items.map((item) => [
        item.ref,
        {
          fileName: item.fileName,
          size: item.size,
          sha256: item.sha256,
          mimeType: "text/plain",
        },
      ]),
    );
    const bytes = await claimed.upload.stagedBytes({
      stagedAttachmentId: "upr_1",
      size: files[1]!.byteLength,
      sha256: sha(files[1]!),
    });
    expect(sha(bytes)).toBe(sha(files[1]!));
    await expect(
      claimed.upload.stagedBytes({
        stagedAttachmentId: "upr_1",
        size: files[1]!.byteLength,
        sha256: sha(files[0]!),
      }),
    ).rejects.toBeInstanceOf(UploadMismatchError);
    // A second claim of the attached refs touches nothing.
    expect(s.store.transfers.claim(owner(), items)).toMatchObject({
      ok: false,
      message: TRANSFER_UNKNOWN,
    });
    claimed.outputSettled();
    expect(s.store.transfers.held.uploads).toBe(1);
    claimed.upload.executionSettled();
    expect(gone()).toBe(1);
    s.empty();
  });

  test("the execution hold first, then the output: released once", () => {
    const s = setup();
    const { items, send } = opened(s, [fixture(10)]);
    send(0);
    const claimed = s.store.transfers.claim(owner(), items);
    if (!claimed.ok) throw new Error(claimed.message);
    claimed.upload.executionSettled();
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
    claimed.outputSettled();
    claimed.outputSettled();
    s.empty();
  });

  test("a foreign scope naming a winner's refs is unknown and leaves the winner intact", () => {
    const s = setup();
    const { items, send } = opened(s, [fixture(10)]);
    send(0);
    for (const foreign of [
      { userId: "user-2", binding: RELAY.binding },
      { userId: "user-1", binding: { path: "relay", clientId: "client-2" } },
      { userId: "user-1", binding: { path: "direct", grantId: "client-1" } },
    ] as TransferOwner[]) {
      const refused = s.store.transfers.claim(foreign, items);
      expect(refused).toMatchObject({ ok: false, message: TRANSFER_UNKNOWN });
      refused.outputSettled();
    }
    expect(s.store.transfers.claim(owner(), items).ok).toBe(true);
  });

  test("an unknown ref, or none, touches nothing", () => {
    const s = setup();
    const { items, send } = opened(s, [fixture(10)]);
    send(0);
    expect(
      s.store.transfers.claim(owner(), [{ ...items[0]!, ref: "upr_x" }]),
    ).toMatchObject({ ok: false, message: TRANSFER_UNKNOWN });
    expect(
      s.store.transfers.claim(owner(), [items[0]!, { ...items[0]!, ref: "x" }]),
    ).toMatchObject({ ok: false, message: TRANSFER_UNKNOWN });
    expect(s.store.transfers.claim(owner(), [])).toMatchObject({
      ok: false,
      message: TRANSFER_UNKNOWN,
    });
    expect(s.store.transfers.claim(owner(), items).ok).toBe(true);
  });

  test("refs of two begins are mixed and touch neither", () => {
    // Two live uploads need a budget that holds two reservations.
    const s = setup({
      budget: { reserve: () => () => {}, reserved: 0 },
    });
    const first = s.store.transfers.open(
      owner(),
      [{ ref: "a", fileName: "a", size: 1, sha256: sha(fixture(1)) }],
      () => {},
    );
    const second = s.store.transfers.open(
      owner(),
      [{ ref: "b", fileName: "b", size: 1, sha256: sha(fixture(1)) }],
      () => {},
    );
    if (!first.ok || !second.ok) throw new Error("not opened");
    for (const [id, ref] of [
      [first.uploadId, "a"],
      [second.uploadId, "b"],
    ] as const) {
      const writer = s.store.transfers.take(id, ref)!;
      writer.put(fixture(1));
      writer.finish();
    }
    const items = [
      { ref: "a", fileName: "a", size: 1, sha256: sha(fixture(1)) },
      { ref: "b", fileName: "b", size: 1, sha256: sha(fixture(1)) },
    ];
    expect(s.store.transfers.claim(owner(), items)).toMatchObject({
      ok: false,
      message: TRANSFER_MIXED,
    });
    expect(s.store.transfers.held.uploads).toBe(2);
    expect(s.store.transfers.claim(owner(), [items[0]!]).ok).toBe(true);
    expect(s.store.transfers.claim(owner(), [items[1]!]).ok).toBe(true);
  });

  test.each([
    ["a missing stream", (items: TransferClaimItem[]) => [items[0]!]],
    [
      "a repeated ref",
      (items: TransferClaimItem[]) => [items[0]!, items[0]!, items[1]!],
    ],
    [
      "another fileName",
      (items: TransferClaimItem[]) => [
        { ...items[0]!, fileName: "other.bin" },
        items[1]!,
      ],
    ],
    [
      "a padded fileName",
      (items: TransferClaimItem[]) => [
        { ...items[0]!, fileName: ` ${items[0]!.fileName}` },
        items[1]!,
      ],
    ],
    [
      "another size",
      (items: TransferClaimItem[]) => [
        { ...items[0]!, size: items[0]!.size + 1 },
        items[1]!,
      ],
    ],
    [
      "another digest",
      (items: TransferClaimItem[]) => [
        { ...items[0]!, sha256: items[1]!.sha256 },
        items[1]!,
      ],
    ],
  ])(
    "%s on the owned sealed upload discards it, releasing after the refusal's output",
    (_label, change) => {
      const s = setup();
      const { items, send, gone } = opened(s, [fixture(10), fixture(20, 1)]);
      send(0);
      send(1);
      const refused = s.store.transfers.claim(owner(), change(items));
      expect(refused).toMatchObject({
        ok: false,
        code: "invalid_params",
        message: TRANSFER_MISMATCH,
      });
      expect(gone()).toBe(1);
      expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
      expect(s.fileBudget.reserved).toBeGreaterThan(0);
      refused.outputSettled();
      s.empty();
    },
  );

  test("a receiving upload is refused untouched, its streams still writable", () => {
    const s = setup();
    const files = [fixture(10)];
    const { open, items } = opened(s, files);
    expect(s.store.transfers.claim(owner(), items)).toMatchObject({
      ok: false,
      message: TRANSFER_RECEIVING,
    });
    const writer = s.store.transfers.take(open.uploadId, "upr_0")!;
    writer.put(files[0]!);
    expect(writer.finish()).toEqual({ ok: true, sealed: true });
  });
});

// --- Download addresses (Task-1714 DL2-DL8), on fake request events ---------

/**
 * A socket with an empty queue (unless a test fills it) whose `destroy`
 * closes it on a later turn, as Node's does.
 */
class FakeSocket extends EventEmitter {
  destroyed = false;
  closed = false;
  writableLength = 0;
  destroys = 0;
  destroy() {
    this.destroys += 1;
    if (this.destroyed) return;
    this.destroyed = true;
    process.nextTick(() => {
      this.closed = true;
      this.emit("close");
    });
  }
}

/** A request as `handle` reads it: url, method, headers and its socket. */
class FakeRequest extends EventEmitter {
  readonly socket = new FakeSocket();
  complete = true;
  readonly headers: Record<string, string>;
  readonly rawHeaders: string[];
  constructor(
    readonly method: string,
    readonly url: string,
    headers: Record<string, string>,
  ) {
    super();
    this.headers = headers;
    this.rawHeaders = Object.entries(headers).flat();
  }
}

/** A response that records its head and body; the test emits its events. */
class FakeResponse extends EventEmitter {
  destroyed = false;
  headersSent = false;
  writableFinished = false;
  blocked = false;
  status = 0;
  headers: Record<string, string | number> = {};
  chunks: Uint8Array[] = [];
  text = "";
  writeHead(status: number, headers: Record<string, string | number>) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  write(chunk: string | Uint8Array): boolean {
    if (typeof chunk === "string") this.text += chunk;
    else this.chunks.push(chunk);
    return !this.blocked;
  }
  end(chunk?: string) {
    if (chunk !== undefined) this.text += chunk;
    return this;
  }
  destroy() {
    this.destroyed = true;
  }
  /** The response's own end, as a socket gives it. */
  finish() {
    this.writableFinished = true;
    this.emit("finish");
    this.emit("close");
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function downloads(options: { outputMs?: number; exposes?: boolean } = {}) {
  const lines: string[] = [];
  const store = createUploadStore({ fileBudget: createFileBudget() });
  const transfers = createMcpTransfers({
    store: store.transfers,
    admits: () => true,
    log: (line) => lines.push(line),
    ...(options.outputMs === undefined ? {} : { outputMs: options.outputMs }),
  });
  let exposes = options.exposes ?? true;
  const route: TransferRoute = {
    listener: { path: "relay", userId: "user-1", clientId: "client-1" },
    exposed: () => (name) => exposes && name === "jira_download_attachment",
  };
  let releases = 0;
  const offer = (bytes: Uint8Array = fixture(5 * MIB + 3)) => {
    const offered = transfers.offerDownload({
      caller: { ...RELAY, origin: RELAY.origin! },
      originTool: "jira_download_attachment",
      bytes,
      release: () => (releases += 1),
    });
    const { url, command } = offered.answer.download;
    const secret = /'(pgt_[A-Za-z0-9_-]{43})'/.exec(command)![1]!;
    return { ...offered, url, secret, path: new URL(url).pathname, bytes };
  };
  const requests: FakeRequest[] = [];
  /** One request through `handle`, its response returned. */
  const request = (
    method: string,
    path: string,
    headers: Record<string, string>,
    res = new FakeResponse(),
  ) => {
    const req = new FakeRequest(method, path, headers);
    requests.push(req);
    transfers.handle(
      req as unknown as http.IncomingMessage,
      res as unknown as http.ServerResponse,
      route,
      { admitLongBody: () => expect.unreachable("a GET never extends") },
    );
    return res;
  };
  const get = (
    address: { path: string; secret: string },
    headers: Record<string, string> = {},
    res?: FakeResponse,
  ) =>
    request(
      "GET",
      address.path,
      { authorization: `Bearer ${address.secret}`, ...headers },
      res,
    );
  return {
    transfers,
    lines,
    offer,
    request,
    get,
    releases: () => releases,
    turnOff: () => (exposes = false),
    /** The last request's socket. */
    socket: () => requests.at(-1)!.socket,
    /** `heldByTransfer` for a later request on the last request's socket. */
    held: () =>
      heldByTransfer({
        socket: requests.at(-1)!.socket,
      } as unknown as http.IncomingMessage),
  };
}

describe("download addresses", () => {
  test("an offer answers the GET command with the secret on stdin and holds one pending address", () => {
    const d = downloads();
    const offered = d.offer();
    expect(offered.answer.download.method).toBe("GET");
    expect(offered.answer.download.expiresInSeconds).toBe(120);
    expect(offered.url).toMatch(
      /^http:\/\/127\.0\.0\.1:4100\/mcp-transfer\/[0-9a-f]{32}$/,
    );
    expect(offered.answer.download.command).toBe(
      `printf 'Authorization: Bearer %s\\n' '${offered.secret}' | curl -q -fsS --max-redirs 0 -H @- -o <output file> '${offered.url}'`,
    );
    expect(downloadCommand("S", "U")).toBe(
      transferCommand("S", "U").replace("-T <local file>", "-o <output file>"),
    );
    expect(offered.answer.next).toMatch(/on its own, not chained/);
    expect(offered.answer.next).toMatch(/120 seconds/);
    expect(offered.answer.next).toMatch(/transport\.sha256/);
    expect(d.transfers.addresses).toBe(1);
    expect(d.releases()).toBe(0);
  });

  test("pending refuses a GET and changes nothing; delivered(true) makes it ready, and the GET streams the exact bytes and headers", async () => {
    const d = downloads();
    const offered = d.offer();
    const early = d.get(offered);
    expect(early.status).toBe(404);
    expect(early.text).toBe(DOWNLOAD_TEXT.invalid);
    expect(d.transfers.addresses).toBe(1);
    offered.delivered(true);
    const res = d.get(offered);
    await tick();
    expect(res.status).toBe(200);
    expect(res.headers).toEqual({
      "content-type": "application/octet-stream",
      "content-length": offered.bytes.byteLength,
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      connection: "close",
      "x-accel-buffering": "no",
    });
    expect(sha(Buffer.concat(res.chunks))).toBe(sha(offered.bytes));
    expect(d.releases()).toBe(0);
    res.finish();
    await tick();
    expect(d.releases()).toBe(1);
    expect(d.transfers.addresses).toBe(0);
    expect(d.lines).toEqual([
      "mcp-transfer relay pending",
      "mcp-transfer relay served",
    ]);
    // Gone: a later GET finds nothing.
    expect(d.get(offered).status).toBe(404);
    expect(d.releases()).toBe(1);
  });

  test("delivered(false) burns a pending address and releases once; later calls are no-ops", () => {
    const d = downloads();
    const offered = d.offer();
    offered.delivered(false);
    expect(d.releases()).toBe(1);
    expect(d.transfers.addresses).toBe(0);
    offered.delivered(true);
    offered.delivered(false);
    expect(d.releases()).toBe(1);
    expect(d.get(offered).status).toBe(404);
    expect(d.lines).toEqual([
      "mcp-transfer relay unflushed",
      "mcp-transfer relay unknown",
    ]);
  });

  test.each(["pending", "ready"] as const)(
    "a %s address expires at 120 s from issue, releasing once; a late delivered is a no-op",
    async (state) => {
      vi.useFakeTimers();
      const d = downloads();
      const offered = d.offer();
      if (state === "ready") offered.delivered(true);
      await vi.advanceTimersByTimeAsync(MCP_TRANSFER_START_MS - 1);
      expect(d.releases()).toBe(0);
      expect(d.transfers.addresses).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(d.releases()).toBe(1);
      expect(d.transfers.addresses).toBe(0);
      offered.delivered(true);
      offered.delivered(false);
      expect(d.releases()).toBe(1);
      expect(d.lines).toEqual(["mcp-transfer relay expired"]);
    },
  );

  test("a method that does not match the kind is 405 with the kind's text and allow, and both addresses stay redeemable", async () => {
    const d = downloads();
    const offered = d.offer();
    offered.delivered(true);
    const put = d.request("PUT", offered.path, {
      authorization: `Bearer ${offered.secret}`,
      "content-length": String(offered.bytes.byteLength),
    });
    expect(put.status).toBe(405);
    expect(put.text).toBe(DOWNLOAD_TEXT.method);
    expect(put.headers.allow).toBe("GET");
    // An upload address answers a GET with its own text.
    const upload = d.transfers.begin(
      [{ fileName: "a.bin", size: 4, sha256: sha(fixture(4)) }],
      RELAY,
    );
    if (!upload.ok) throw new Error(upload.message);
    upload.delivered(true);
    const { command, url } = upload.answer.files[0]!.put;
    const uploadSecret = /'(pgt_[A-Za-z0-9_-]{43})'/.exec(command)![1]!;
    const wrong = d.get({ path: new URL(url).pathname, secret: uploadSecret });
    expect(wrong.status).toBe(405);
    expect(wrong.text).toBe(TRANSFER_TEXT.method);
    expect(wrong.headers.allow).toBe("PUT");
    expect(d.transfers.addresses).toBe(2);
    expect(d.releases()).toBe(0);
    const res = d.get(offered);
    await tick();
    expect(res.status).toBe(200);
    res.finish();
    await tick();
    expect(d.releases()).toBe(1);
  });

  test("before the lookup a GET gets the download texts, a PUT still PR1's", () => {
    const d = downloads();
    const offered = d.offer();
    const cases: [string, string, Record<string, string>, number, string][] = [
      ["GET", `${offered.path}?x=1`, {}, 400, DOWNLOAD_TEXT.request],
      [
        "GET",
        offered.path,
        { origin: "https://evil.test" },
        403,
        DOWNLOAD_TEXT.request,
      ],
      [
        "GET",
        offered.path,
        { authorization: "Bearer nope" },
        401,
        DOWNLOAD_TEXT.request,
      ],
      [
        "PUT",
        offered.path,
        { authorization: "Bearer nope" },
        401,
        TRANSFER_TEXT.request,
      ],
      ["HEAD", offered.path, {}, 405, TRANSFER_TEXT.method],
    ];
    for (const [method, path, headers, status, text] of cases) {
      const res = d.request(method, path, {
        ...(headers.authorization || headers.origin
          ? {}
          : { authorization: `Bearer ${offered.secret}` }),
        ...headers,
      });
      expect([method, path, res.status, res.text]).toEqual([
        method,
        path,
        status,
        text,
      ]);
    }
    expect(d.transfers.addresses).toBe(1);
    expect(d.releases()).toBe(0);
  });

  test("a wrong secret, a request body, or a turned-off origin tool refuse before the take; the address still serves", async () => {
    const d = downloads();
    const offered = d.offer();
    offered.delivered(true);
    const wrongSecret = d.get({ ...offered, secret: `pgt_${"A".repeat(43)}` });
    expect([wrongSecret.status, wrongSecret.text]).toEqual([
      404,
      DOWNLOAD_TEXT.invalid,
    ]);
    for (const body of [
      { "content-length": "1" },
      { "transfer-encoding": "chunked" },
    ]) {
      const res = d.get(offered, body);
      expect([res.status, res.text]).toEqual([400, DOWNLOAD_TEXT.request]);
    }
    expect(d.get(offered, { "content-length": "0" }).status).toBe(200);
    expect(d.releases()).toBe(0);
    // The GET above took it; a second address for the off case.
    const second = d.offer();
    second.delivered(true);
    d.turnOff();
    const off = d.get(second);
    expect([off.status, off.text]).toEqual([403, DOWNLOAD_TEXT.off]);
    expect(d.transfers.addresses).toBe(2);
  });

  test("a replay during an active GET is refused and touches neither the address nor the permit; the winner completes", async () => {
    const d = downloads();
    const offered = d.offer();
    offered.delivered(true);
    const winner = new FakeResponse();
    winner.blocked = true;
    d.get(offered, {}, winner);
    await tick();
    const loser = d.get(offered);
    expect([loser.status, loser.text]).toEqual([404, DOWNLOAD_TEXT.invalid]);
    expect(d.releases()).toBe(0);
    expect(d.transfers.addresses).toBe(1);
    winner.blocked = false;
    winner.emit("drain");
    await tick();
    winner.finish();
    await tick();
    expect(sha(Buffer.concat(winner.chunks))).toBe(sha(offered.bytes));
    expect(d.releases()).toBe(1);
    expect(d.lines).toEqual([
      "mcp-transfer relay taken",
      "mcp-transfer relay served",
    ]);
  });

  test("a stalled reader is cut at the output bound; the release waits for close, once", async () => {
    vi.useFakeTimers();
    const d = downloads({ outputMs: 400 });
    const offered = d.offer();
    offered.delivered(true);
    const res = new FakeResponse();
    res.blocked = true;
    d.get(offered, {}, res);
    await vi.advanceTimersByTimeAsync(399);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(res.destroyed).toBe(true);
    expect(d.releases()).toBe(0);
    res.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(d.releases()).toBe(1);
    expect(d.transfers.addresses).toBe(0);
    expect(d.lines).toEqual(["mcp-transfer relay timeout"]);
  });

  test("the default GET bound is MCP_FILE_OUTPUT_MS", async () => {
    vi.useFakeTimers();
    const d = downloads();
    const offered = d.offer();
    offered.delivered(true);
    const res = new FakeResponse();
    res.blocked = true;
    d.get(offered, {}, res);
    await vi.advanceTimersByTimeAsync(MCP_FILE_OUTPUT_MS - 1);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(res.destroyed).toBe(true);
  });

  test("the client going away mid-body: close stops the writer and the release follows its exit, once", async () => {
    const d = downloads();
    const offered = d.offer();
    offered.delivered(true);
    const res = new FakeResponse();
    res.blocked = true;
    d.get(offered, {}, res);
    await tick();
    res.destroyed = true;
    res.emit("close");
    await tick();
    expect(d.releases()).toBe(1);
    expect(d.transfers.addresses).toBe(0);
    expect(d.get(offered).status).toBe(404);
    expect(d.releases()).toBe(1);
    expect(d.lines[0]).toBe("mcp-transfer relay interrupted");
  });

  test("F001: a GET whose response finishes with the socket still queued keeps the permit, the address and an active socket until the queue is empty; then served, done", async () => {
    vi.useFakeTimers();
    const d = downloads({ outputMs: 300 });
    const offered = d.offer();
    offered.delivered(true);
    const res = d.get(offered);
    const socket = d.socket();
    await vi.advanceTimersByTimeAsync(0);
    expect(sha(Buffer.concat(res.chunks))).toBe(sha(offered.bytes));
    // Bun's handed TLS: the response finishes and closes, bytes still queued.
    socket.writableLength = 3 * MIB;
    res.finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(d.releases()).toBe(0);
    expect(d.transfers.addresses).toBe(1);
    // A later request on the socket is held, the active GET untouched.
    expect(d.held()).toBe(true);
    expect(socket.destroys).toBe(0);
    socket.writableLength = 0;
    socket.emit("drain");
    await vi.advanceTimersByTimeAsync(0);
    expect(d.releases()).toBe(1);
    expect(d.transfers.addresses).toBe(0);
    expect(d.lines).toEqual(["mcp-transfer relay served"]);
    // Done: a later request now destroys the socket.
    expect(d.held()).toBe(true);
    expect(socket.destroys).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    [300, "the injected 300 ms bound"],
    [MCP_FILE_OUTPUT_MS, "MCP_FILE_OUTPUT_MS"],
  ])(
    "F001: a queue stalled after finish is cut at %s ms (%s), not 1 ms before; the release joins the socket's close; then timeout, done",
    async (bound) => {
      vi.useFakeTimers();
      const d = downloads(bound === 300 ? { outputMs: 300 } : {});
      const offered = d.offer();
      offered.delivered(true);
      const res = d.get(offered);
      const socket = d.socket();
      await vi.advanceTimersByTimeAsync(0);
      socket.writableLength = 4096;
      res.finish();
      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(socket.destroys).toBe(0);
      expect(d.releases()).toBe(0);
      expect(d.held()).toBe(true);
      expect(socket.destroys).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.destroys).toBe(1);
      expect(res.destroyed).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(d.releases()).toBe(1);
      expect(d.transfers.addresses).toBe(0);
      expect(d.lines).toEqual(["mcp-transfer relay timeout"]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("F001: a socket that never closes after the cut keeps the permit: the release waits for the actual close", async () => {
    vi.useFakeTimers();
    const d = downloads({ outputMs: 300 });
    const offered = d.offer();
    offered.delivered(true);
    const res = new FakeResponse();
    res.blocked = true;
    d.get(offered, {}, res);
    const socket = d.socket();
    // The test closes it, not destroy().
    socket.destroy = function destroy() {
      this.destroys += 1;
      this.destroyed = true;
    };
    await vi.advanceTimersByTimeAsync(300);
    expect(socket.destroys).toBe(1);
    res.emit("close");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(d.releases()).toBe(0);
    expect(d.transfers.addresses).toBe(1);
    socket.closed = true;
    socket.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(d.releases()).toBe(1);
    expect(d.lines).toEqual(["mcp-transfer relay timeout"]);
  });

  test("no log line holds a secret or an address id", async () => {
    const d = downloads();
    const offered = d.offer();
    d.get(offered);
    offered.delivered(true);
    const res = d.get(offered);
    await tick();
    res.finish();
    await tick();
    const id = offered.path.split("/").at(-1)!;
    for (const line of d.lines) {
      expect(line).not.toContain("pgt_");
      expect(line).not.toContain(id);
    }
  });
});
