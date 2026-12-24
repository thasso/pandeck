/**
 * The host's `/mcp` upload seams (Task-1470 PR1, D5/D7/D8, AC8/AC12): the
 * issuer's absence from the policy's views and its conditional listing and
 * admission, its delivery report, the per-tool `uploadRefs` claim before
 * any credential read with both settlement holds, and the upload-aware
 * deadlines. The consumer is a non-Atlassian fixture with `create|replace`
 * items (T1), so nothing here depends on an operation name. Every value is
 * fake; digests are computed from the `i % 251` fixtures.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { exposureCatalog } from "../gateway/toolExposure.ts";
import {
  ToolError,
  type ClaimedTransfer,
  type GoogleToolDescriptor,
  type ObjectSchema,
  type ToolDescriptor,
  type TransferCaller,
  type UploadRefItem,
} from "./descriptor.ts";
import {
  GATEWAY_UPLOAD_BEGIN,
  gatewayUploadBegin,
} from "./gatewayUploadBegin.ts";
import {
  NO_SUCH_TOOL,
  UPLOAD_ITEM_INVALID,
  createFileBudget,
  createToolHost,
  mcpDeadlineMs,
  type ToolCaller,
} from "./host.ts";
import { canonicalFileName, createMcpTransfers } from "./mcpTransfers.ts";
import {
  TRANSFER_MISMATCH,
  TRANSFER_RECEIVING,
  TRANSFER_UNKNOWN,
  UPLOAD_APPLY_MAX_MS,
  createUploadStore,
  uploadApplyDeadlineMs,
} from "./uploads.ts";

const MIB = 1024 * 1024;
const fixture = (size: number, seed = 0) =>
  Uint8Array.from({ length: size }, (_, i) => (i + seed) % 251);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

afterEach(() => {
  vi.useRealTimers();
});

const CONSUMER = "fixture_drive_write";
const UPLOAD_FIELDS = ["sourceUploadRef", "fileName", "size", "sha256"];

const clientItem = {
  type: "object",
  properties: {
    operation: { type: "string", enum: ["create", "replace", "rename"] },
    name: { type: "string" },
    localPath: { type: "string" },
  },
  required: ["operation"],
  additionalProperties: false,
} as const;

const mcpItem = {
  type: "object",
  properties: {
    operation: { type: "string", enum: ["create", "replace", "rename"] },
    name: { type: "string" },
    sourceUploadRef: { type: "string" },
    fileName: { type: "string" },
    size: { type: "integer" },
    sha256: { type: "string" },
  },
  required: ["operation"],
  additionalProperties: false,
} as const;

const schemaOf = (item: typeof clientItem | typeof mcpItem) =>
  ({
    type: "object",
    properties: { items: { type: "array", items: item, maxItems: 10 } },
    required: ["items"],
    additionalProperties: false,
  }) as const satisfies ObjectSchema;

/** A per-item classification by the item's own fields, as Drive's would be. */
function classify(item: unknown): UploadRefItem {
  const fields = item as Record<string, unknown>;
  const carries = UPLOAD_FIELDS.some((key) => fields[key] !== undefined);
  if (fields.operation !== "create" && fields.operation !== "replace")
    return carries ? { kind: "invalid" } : { kind: "none" };
  const { sourceUploadRef, fileName, size, sha256 } = fields;
  return typeof sourceUploadRef === "string" &&
    canonicalFileName(fileName) &&
    typeof size === "number" &&
    typeof sha256 === "string"
    ? { kind: "ref", ref: sourceUploadRef, fileName, size, sha256 }
    : { kind: "invalid" };
}

interface Seen {
  transfer: ClaimedTransfer | undefined;
  deadlineMs: number;
  digests: Record<string, string>;
}

/** The fixture consumer; `hold` keeps its execution open until released. */
function consumer(options: { deadlineMs?: number; hold?: Promise<void> } = {}) {
  const seen: Seen[] = [];
  const tool: GoogleToolDescriptor = {
    name: CONSUMER,
    description: "A fixture write that stores files.",
    inputSchema: schemaOf(clientItem),
    effect: "write",
    actionKey: "google:write",
    integration: "google",
    ...(options.deadlineMs === undefined
      ? {}
      : { deadlineMs: options.deadlineMs }),
    uploadRefs: {
      items: (params) => params.items as unknown[],
      classify,
      mcpInputSchema: schemaOf(mcpItem),
    },
    async execute(params, ctx) {
      const digests: Record<string, string> = {};
      for (const item of params.items as Record<string, unknown>[]) {
        if (item.sourceUploadRef === undefined) continue;
        if (!ctx.transfer) throw new ToolError("no transfer");
        const bytes = await ctx.transfer.stagedBytes({
          stagedAttachmentId: item.sourceUploadRef,
          size: item.size,
          sha256: item.sha256,
        });
        digests[item.sourceUploadRef as string] = sha(bytes);
      }
      seen.push({
        transfer: ctx.transfer,
        deadlineMs: ctx.deadlineAt - Date.now(),
        digests,
      });
      await options.hold;
      // The credential read comes after the claim; counted by the caller.
      await ctx.credential().catch(() => undefined);
      return { ok: true, stored: Object.keys(digests).length };
    },
  };
  return { tool, seen };
}

const plainRead: ToolDescriptor = {
  name: "fixture_read",
  description: "A plain read.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  effect: "read",
  actionKey: "google:read",
  integration: "google",
  execute: () => Promise.resolve({ ok: true }),
};

const RELAY: TransferCaller = {
  userId: "user-1",
  binding: { path: "relay", clientId: "client-1" },
  origin: "http://127.0.0.1:4100",
};

function setup(tool = consumer().tool) {
  const fileBudget = createFileBudget();
  const store = createUploadStore({ fileBudget });
  const lines: string[] = [];
  const transfers = createMcpTransfers({
    store: store.transfers,
    admits: (exposed) => host.admitsUploads(exposed),
    log: () => {},
  });
  const host = createToolHost(
    [plainRead, tool, gatewayUploadBegin(transfers)],
    {
      fileBudget,
      transfers: store.transfers,
      log: (line) => lines.push(line),
    },
  );
  return { fileBudget, store, transfers, host, lines };
}

/** A `/mcp` caller with counted credential reads and manual holds. */
function mcpCaller(
  options: {
    exposed?: (name: string) => boolean;
    onSettled?: false;
    transferCaller?: TransferCaller | false;
    onDelivered?: false;
  } = {},
) {
  const holds: (() => void)[] = [];
  const deliveries: ((flushed: boolean) => void)[] = [];
  let reads = 0;
  const caller: ToolCaller = {
    clientId: "client-1",
    exposed: options.exposed ?? (() => true),
    credential: () => {
      reads += 1;
      return Promise.resolve({ ok: false, absent: true });
    },
    ...(options.onSettled === false
      ? {}
      : { onSettled: (fn: () => void) => void holds.push(fn) }),
    ...(options.transferCaller === false
      ? {}
      : { transferCaller: options.transferCaller ?? RELAY }),
    ...(options.onDelivered === false
      ? {}
      : {
          onDelivered: (fn: (flushed: boolean) => void) =>
            void deliveries.push(fn),
        }),
  };
  return {
    caller,
    reads: () => reads,
    holds,
    settle: () => {
      for (const fn of holds.splice(0)) fn();
    },
    deliver: (flushed: boolean) => {
      for (const fn of deliveries.splice(0)) fn(flushed);
    },
  };
}

/** A sealed upload of `files` in the relay caller's scope, refs `r0`, `r1`… */
function sealed(s: ReturnType<typeof setup>, files: Uint8Array[]) {
  const items = files.map((bytes, i) => ({
    ref: `r${i}`,
    fileName: `f${i}.bin`,
    size: bytes.byteLength,
    sha256: sha(bytes),
  }));
  const opened = s.store.transfers.open(
    { userId: RELAY.userId, binding: RELAY.binding },
    items,
    () => {},
  );
  if (!opened.ok) throw new Error(opened.message);
  opened.delivered(true);
  files.forEach((bytes, i) => {
    const writer = s.store.transfers.take(opened.uploadId, `r${i}`)!;
    for (let offset = 0; offset < bytes.byteLength; offset += MIB)
      writer.put(bytes.subarray(offset, offset + MIB));
    writer.finish();
  });
  return items.map((item) => ({
    operation: "create",
    sourceUploadRef: item.ref,
    fileName: item.fileName,
    size: item.size,
    sha256: item.sha256,
  }));
}

describe("the issuer's listing and admission", () => {
  test("the policy's views never hold it; mcpNames and the listing do", () => {
    const { host } = setup();
    expect(host.list(() => true).map((tool) => tool.name)).not.toContain(
      GATEWAY_UPLOAD_BEGIN,
    );
    expect(host.mcpList(() => true).map((tool) => tool.name)).toEqual([
      "fixture_read",
      CONSUMER,
    ]);
    expect(host.mcpNames()).toEqual([
      "fixture_read",
      CONSUMER,
      GATEWAY_UPLOAD_BEGIN,
    ]);
    const catalog = exposureCatalog(host);
    expect(catalog.map((entry) => entry.name)).not.toContain(
      GATEWAY_UPLOAD_BEGIN,
    );
    expect(catalog.find((entry) => entry.name === CONSUMER)).toMatchObject({
      mcp: true,
    });
    const listing = host.mcpListing(() => true);
    expect(listing.map((tool) => tool.name)).toEqual([
      "fixture_read",
      CONSUMER,
      GATEWAY_UPLOAD_BEGIN,
    ]);
    expect(listing.at(-1)!.effect).toBe("read");
  });

  test("it is listed only while an upload tool passes the policy", () => {
    const { host } = setup();
    const noConsumer = (name: string) => name !== CONSUMER;
    expect(host.mcpListing(noConsumer).map((tool) => tool.name)).toEqual([
      "fixture_read",
    ]);
    expect(host.admitsUploads(noConsumer)).toBe(false);
    // Its own name in the policy changes nothing either way.
    expect(
      host
        .mcpListing((name) => name !== GATEWAY_UPLOAD_BEGIN)
        .map((tool) => tool.name),
    ).toContain(GATEWAY_UPLOAD_BEGIN);
    expect(host.admitsUploads((name) => name === CONSUMER)).toBe(true);
  });

  test("a host with no upload tool never lists or admits it", async () => {
    const fileBudget = createFileBudget();
    const store = createUploadStore({ fileBudget });
    const transfers = createMcpTransfers({
      store: store.transfers,
      admits: () => false,
      log: () => {},
    });
    const host = createToolHost([plainRead, gatewayUploadBegin(transfers)], {
      fileBudget,
      log: () => {},
    });
    expect(host.mcpListing(() => true).map((tool) => tool.name)).toEqual([
      "fixture_read",
    ]);
    const answer = await host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      { files: [{ fileName: "a", size: 1, sha256: "a".repeat(64) }] },
      mcpCaller().caller,
    );
    expect(answer).toMatchObject({ ok: false, code: "tool_error" });
    expect(fileBudget.reserved).toBe(0);
    expect(mcpDeadlineMs([plainRead])).toBe(30_000);
  });

  test("the call matrix: admitted, off, client-unknown, no delivery seam", async () => {
    const s = setup();
    const files = {
      files: [{ fileName: "a.txt", size: 5, sha256: sha(fixture(5)) }],
    };
    // Off: no upload tool passes the policy; nothing reserved, logged off.
    const off = await s.host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      files,
      mcpCaller({ exposed: (name) => name !== CONSUMER }).caller,
    );
    expect(off).toEqual({
      ok: false,
      code: "tool_error",
      message:
        "Uploading is turned off for /mcp on the gateway page: no tool that takes uploaded files is on.",
    });
    expect(s.lines.at(-1)).toMatch(
      /^tool gateway_upload_begin client client-1 off /,
    );
    expect(s.fileBudget.reserved).toBe(0);
    // The client link does not know it.
    expect(
      await s.host.call(GATEWAY_UPLOAD_BEGIN, files, mcpCaller().caller),
    ).toEqual({
      ok: false,
      code: "unknown_tool",
      message: NO_SUCH_TOOL,
    });
    // No delivery seam: refused before anything is reserved.
    const unseamed = await s.host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      files,
      mcpCaller({ onDelivered: false }).caller,
    );
    expect(unseamed).toMatchObject({ ok: false, code: "tool_error" });
    expect(s.fileBudget.reserved).toBe(0);
    // Schema refusal before anything is reserved.
    const invalid = await s.host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      { files: [{ fileName: "a.txt", size: 0, sha256: "x" }] },
      mcpCaller().caller,
    );
    expect(invalid).toMatchObject({ ok: false, code: "invalid_params" });
    expect(s.fileBudget.reserved).toBe(0);
    // Admitted: an answer with the refs; nothing read from the vault.
    const c = mcpCaller();
    const answer = await s.host.mcpCall(GATEWAY_UPLOAD_BEGIN, files, c.caller);
    if (!answer.ok) throw new Error(answer.message);
    const json = JSON.parse(answer.text) as {
      files: { sourceUploadRef: string; put: { url: string } }[];
    };
    expect(json.files).toHaveLength(1);
    expect(json.files[0]!.put.url).toMatch(
      /^http:\/\/127\.0\.0\.1:4100\/mcp-transfer\//,
    );
    expect(c.reads()).toBe(0);
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
  });

  test("semantic begin validation identifies the bad file and rule before reservation", async () => {
    const s = setup();
    const c = mcpCaller();
    const result = await s.host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      {
        files: [
          { fileName: "valid.txt", size: 1, sha256: "a".repeat(64) },
          { fileName: " invalid.txt", size: 1, sha256: "b".repeat(64) },
        ],
      },
      c.caller,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "tool_error",
      message: expect.stringContaining(
        "File 2 fileName must not have leading or trailing whitespace.",
      ),
    });
    expect(result.ok ? "" : result.message).not.toContain("invalid.txt");
    expect(c.reads()).toBe(0);
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
    expect(s.transfers.addresses).toBe(0);
  });

  test("an answer the edge did not flush discards the upload; a flushed one keeps it", async () => {
    const s = setup();
    const files = {
      files: [{ fileName: "a.txt", size: 5, sha256: sha(fixture(5)) }],
    };
    const lost = mcpCaller();
    expect(
      (await s.host.mcpCall(GATEWAY_UPLOAD_BEGIN, files, lost.caller)).ok,
    ).toBe(true);
    lost.deliver(false);
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.transfers.addresses).toBe(0);
    expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
    const kept = mcpCaller();
    expect(
      (await s.host.mcpCall(GATEWAY_UPLOAD_BEGIN, files, kept.caller)).ok,
    ).toBe(true);
    kept.deliver(true);
    expect(s.transfers.addresses).toBe(1);
  });

  test("a begin refused by the store reports nothing delivered", async () => {
    const s = setup();
    const release = s.fileBudget.reserve(1)!;
    const c = mcpCaller();
    const answer = await s.host.mcpCall(
      GATEWAY_UPLOAD_BEGIN,
      { files: [{ fileName: "a.txt", size: 5, sha256: sha(fixture(5)) }] },
      c.caller,
    );
    expect(answer).toMatchObject({ ok: false, code: "tool_error" });
    release();
    expect(s.transfers.addresses).toBe(0);
  });
});

describe("the claim seam", () => {
  test("the claim names the bytes; the call runs with them, then both holds release", async () => {
    const files = [fixture(1500), fixture(2 * MIB + 1, 3)];
    const { tool, seen } = consumer();
    const s = setup(tool);
    const items = sealed(s, files);
    const c = mcpCaller();
    const answer = await s.host.mcpCall(
      CONSUMER,
      { items: [{ operation: "rename", name: "x" }, ...items] },
      c.caller,
    );
    expect(answer).toEqual({
      ok: true,
      text: JSON.stringify({ ok: true, stored: 2 }),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.digests).toEqual({
      r0: sha(files[0]!),
      r1: sha(files[1]!),
    });
    expect([...seen[0]!.transfer!.entries.keys()]).toEqual(["r0", "r1"]);
    expect(seen[0]!.transfer!.work).toBe(1500 + 2 * MIB + 1);
    expect(c.reads()).toBe(1);
    expect(c.holds).toHaveLength(1);
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
    c.settle();
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
  });

  test("a call with no ref runs the ordinary path and claims nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { tool, seen } = consumer();
    const s = setup(tool);
    sealed(s, [fixture(10)]);
    const c = mcpCaller();
    const answer = await s.host.mcpCall(
      CONSUMER,
      { items: [{ operation: "rename", name: "x" }] },
      c.caller,
    );
    expect(answer.ok).toBe(true);
    expect(seen[0]!.transfer).toBeUndefined();
    expect(seen[0]!.deadlineMs).toBe(30_000);
    expect(c.holds).toHaveLength(0);
    expect(s.store.transfers.held.uploads).toBe(1);
  });

  test.each([
    [
      "a stray upload field on another item",
      [{ operation: "rename", sha256: "a" }],
    ],
    [
      "an upload item without its digest",
      [
        {
          operation: "create",
          sourceUploadRef: "r0",
          fileName: "f0.bin",
          size: 10,
        },
      ],
    ],
    [
      "a padded name",
      [
        {
          operation: "create",
          sourceUploadRef: "r0",
          fileName: " f0.bin",
          size: 10,
          sha256: "a",
        },
      ],
    ],
    [
      "a slash in the name",
      [
        {
          operation: "replace",
          sourceUploadRef: "r0",
          fileName: "a/f0.bin",
          size: 10,
          sha256: "a",
        },
      ],
    ],
    [
      "a blank name",
      [
        {
          operation: "replace",
          sourceUploadRef: "r0",
          fileName: "  ",
          size: 10,
          sha256: "a",
        },
      ],
    ],
  ])("%s is invalid before any claim or read", async (_label, items) => {
    const s = setup();
    sealed(s, [fixture(10)]);
    const c = mcpCaller();
    expect(await s.host.mcpCall(CONSUMER, { items }, c.caller)).toEqual({
      ok: false,
      code: "invalid_params",
      message: UPLOAD_ITEM_INVALID,
    });
    expect(c.reads()).toBe(0);
    expect(c.holds).toHaveLength(0);
    expect(s.store.transfers.held.uploads).toBe(1);
  });

  test("the client schema refuses the upload fields: the client link is unchanged", async () => {
    const s = setup();
    const items = sealed(s, [fixture(10)]);
    const c = mcpCaller();
    const answer = await s.host.call(CONSUMER, { items }, c.caller);
    expect(answer).toMatchObject({ ok: false, code: "invalid_params" });
    expect(
      s.host.list(() => true).find((tool) => tool.name === CONSUMER)!
        .inputSchema,
    ).toEqual(schemaOf(clientItem));
    expect(
      s.host.mcpList(() => true).find((tool) => tool.name === CONSUMER)!
        .inputSchema,
    ).toEqual(schemaOf(mcpItem));
    expect(c.reads()).toBe(0);
  });

  test.each([
    ["another fileName", { fileName: "other.bin" }],
    ["another size", { size: 11 }],
    ["another digest", { sha256: "b".repeat(64) }],
  ])(
    "%s at the write discards the upload, unread, after the refusal's output",
    async (_label, change) => {
      const s = setup();
      const [item] = sealed(s, [fixture(10)]);
      const c = mcpCaller();
      expect(
        await s.host.mcpCall(
          CONSUMER,
          { items: [{ ...item!, ...change }] },
          c.caller,
        ),
      ).toEqual({
        ok: false,
        code: "invalid_params",
        message: TRANSFER_MISMATCH,
      });
      expect(c.reads()).toBe(0);
      expect(c.holds).toHaveLength(1);
      expect(s.store.transfers.held.uploads).toBe(0);
      expect(s.fileBudget.reserved).toBeGreaterThan(0);
      c.settle();
      expect(s.fileBudget.reserved).toBe(0);
    },
  );

  test("a premature claim while a stream is receiving is refused untouched, its hold registered", async () => {
    const s = setup();
    const opened = s.store.transfers.open(
      { userId: RELAY.userId, binding: RELAY.binding },
      [{ ref: "r0", fileName: "f0.bin", size: 10, sha256: sha(fixture(10)) }],
      () => {},
    );
    if (!opened.ok) throw new Error(opened.message);
    const writer = s.store.transfers.take(opened.uploadId, "r0")!;
    writer.put(fixture(10));
    const c = mcpCaller();
    const item = {
      operation: "create",
      sourceUploadRef: "r0",
      fileName: "f0.bin",
      size: 10,
      sha256: sha(fixture(10)),
    };
    expect(await s.host.mcpCall(CONSUMER, { items: [item] }, c.caller)).toEqual(
      {
        ok: false,
        code: "tool_error",
        message: TRANSFER_RECEIVING,
      },
    );
    expect(c.holds).toHaveLength(1);
    c.settle();
    expect(c.reads()).toBe(0);
    writer.finish();
    const again = mcpCaller();
    expect(
      (await s.host.mcpCall(CONSUMER, { items: [item] }, again.caller)).ok,
    ).toBe(true);
  });

  test("another caller's scope sees unknown refs and the owner's upload stays", async () => {
    const s = setup();
    const items = sealed(s, [fixture(10)]);
    const other = mcpCaller({
      transferCaller: {
        ...RELAY,
        binding: { path: "relay", clientId: "client-2" },
      },
    });
    expect(await s.host.mcpCall(CONSUMER, { items }, other.caller)).toEqual({
      ok: false,
      code: "tool_error",
      message: TRANSFER_UNKNOWN,
    });
    expect(other.reads()).toBe(0);
    const owner = mcpCaller();
    expect((await s.host.mcpCall(CONSUMER, { items }, owner.caller)).ok).toBe(
      true,
    );
  });

  test("no output seam or no transfer identity: refused unclaimed", async () => {
    const s = setup();
    const items = sealed(s, [fixture(10)]);
    for (const options of [
      { onSettled: false },
      { transferCaller: false },
    ] as const) {
      const c = mcpCaller(options);
      const answer = await s.host.mcpCall(CONSUMER, { items }, c.caller);
      expect(answer).toEqual({
        ok: false,
        code: "tool_error",
        message:
          "Uploaded files cannot be used on this connection; nothing was written.",
      });
      expect(c.reads()).toBe(0);
    }
    expect(
      (await s.host.mcpCall(CONSUMER, { items }, mcpCaller().caller)).ok,
    ).toBe(true);
  });

  test("an off consumer is refused as off before the claim", async () => {
    const s = setup();
    const items = sealed(s, [fixture(10)]);
    const c = mcpCaller({ exposed: (name) => name !== CONSUMER });
    expect(await s.host.mcpCall(CONSUMER, { items }, c.caller)).toMatchObject({
      ok: false,
      message: "This tool is turned off for /mcp on the gateway page.",
    });
    expect(c.holds).toHaveLength(0);
    expect(s.store.transfers.held.uploads).toBe(1);
  });

  test("a late execution keeps the upload after the output settles", async () => {
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { tool, seen } = consumer({ hold });
    const s = setup(tool);
    const items = sealed(s, [fixture(10)]);
    const c = mcpCaller();
    const gone = new AbortController();
    const caller: ToolCaller = { ...c.caller, signal: gone.signal };
    // The caller goes away mid-run: the answer is the cancel, the tool runs on.
    const call = s.host.mcpCall(CONSUMER, { items }, caller);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    gone.abort();
    const answer = await call;
    expect(answer).toMatchObject({ ok: false, code: "cancelled" });
    c.settle();
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
    release();
    await vi.waitFor(() => expect(s.fileBudget.reserved).toBe(0));
  });

  test("a stalled output keeps the upload after the execution settles", async () => {
    const s = setup();
    const items = sealed(s, [fixture(10)]);
    const c = mcpCaller();
    expect((await s.host.mcpCall(CONSUMER, { items }, c.caller)).ok).toBe(true);
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
    c.settle();
    expect(s.fileBudget.reserved).toBe(0);
  });

  test("a tool failure after the claim still releases through both holds", async () => {
    const failing: GoogleToolDescriptor = {
      ...consumer().tool,
      execute: async (_params, ctx) => {
        await ctx.credential();
        return {};
      },
    };
    const s = setup(failing);
    const items = sealed(s, [fixture(10)]);
    const c = mcpCaller();
    const answer = await s.host.mcpCall(CONSUMER, { items }, c.caller);
    expect(answer).toMatchObject({ ok: false, code: "tool_error" });
    expect(c.reads()).toBe(1);
    c.settle();
    expect(s.fileBudget.reserved).toBe(0);
  });
});

describe("deadlines", () => {
  test("a claimed call runs to the upload deadline for its bytes, never below its own", async () => {
    const bytes = fixture(50 * MIB);
    for (const [deadlineMs, expected] of [
      [undefined, uploadApplyDeadlineMs(50 * MIB)],
      [200_000, 200_000],
    ] as const) {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { tool, seen } = consumer(
        deadlineMs === undefined ? {} : { deadlineMs },
      );
      const s = setup(tool);
      const items = sealed(s, [bytes]);
      const c = mcpCaller();
      expect((await s.host.mcpCall(CONSUMER, { items }, c.caller)).ok).toBe(
        true,
      );
      expect(seen[0]!.deadlineMs).toBe(expected);
      c.settle();
      vi.useRealTimers();
    }
    expect(uploadApplyDeadlineMs(50 * MIB)).toBe(95_000);
  });

  test("mcpDeadlineMs counts the upload ceiling whenever an upload tool is listed", () => {
    const { tool } = consumer();
    expect(mcpDeadlineMs([tool])).toBe(UPLOAD_APPLY_MAX_MS);
    expect(mcpDeadlineMs([plainRead, tool])).toBe(UPLOAD_APPLY_MAX_MS);
    expect(mcpDeadlineMs([plainRead])).toBe(30_000);
    expect(mcpDeadlineMs([{ ...tool, deadlineMs: 300_000 }])).toBe(300_000);
    // Not listed on `/mcp`, not counted.
    expect(mcpDeadlineMs([{ ...tool, clientOnly: true }])).toBe(30_000);
  });
});
