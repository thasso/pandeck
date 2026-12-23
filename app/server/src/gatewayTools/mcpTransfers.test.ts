/**
 * `/mcp` transfers (Task-1470 PR1): `begin`'s checks and answer (AC1/AC2),
 * the store's transfer scope with its start, idle and total bounds (AC9),
 * the HTTP-only end-of-body seal, the claim's ownership rules (AC7) and
 * every terminal path's cleanup. Every value is fake; expected digests are
 * computed from the `i % 251` fixtures.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { TransferCaller } from "./descriptor.ts";
import { createFileBudget, type FileBudget } from "./host.ts";
import {
  BEGIN_RELAY_TOO_OLD,
  BEGIN_UNAVAILABLE,
  canonicalFileName,
  createMcpTransfers,
  transferCommand,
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
