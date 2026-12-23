/**
 * The shared Jira mutation core (Task-1463) over the REAL transport: real
 * `jiraClient.ts` → `atlassianFetch` → `fetchWithRetry`, with only the global
 * `fetch` faked, as in `jiraClient.test.ts`. These tests see what reaches the
 * network: `init.signal` and how many requests are made.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import type { JiraIssueMutationItemDisplay } from "@assistant/shared/jiraMutation";
import { AtlassianHttpError } from "./atlassian/atlassianFetch.ts";
import { errorText } from "./errors.ts";
import { setRetrySleepForTests } from "./httpRetry.ts";
import { jiraDelete, jiraPut, type JiraConfig } from "./jiraClient.ts";
import { buildJiraMutationItems } from "./jiraMutate.ts";
import {
  applyJiraMutationItems,
  type JiraApplyDeps,
} from "./jiraMutateApply.ts";
import { JiraMutationError, JiraWriteHttpError } from "./jiraMutationErrors.ts";
import { paddedJson, sha256 } from "./test/jiraAttachmentFixtures.ts";

const config: JiraConfig = {
  jiraHost: "example.atlassian.net",
  atlassianEmail: "a@b.c",
  atlassianToken: "t",
};
const originalFetch = globalThis.fetch;

type Seen = { method: string; path: string; signal: AbortSignal | undefined };

/** Fakes `fetch`, recording each request; `answer` decides the response. */
function fakeFetch(
  answer: (request: Seen, init?: RequestInit) => Response | Promise<Response>,
): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
    const request: Seen = {
      method: init?.method ?? "GET",
      path: new URL(String(url)).pathname,
      signal: init?.signal ?? undefined,
    };
    seen.push(request);
    return answer(request, init);
  }) as unknown as typeof fetch;
  return seen;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

/** What fetch does when its signal aborts mid-request. */
const abortedFetch = () =>
  new DOMException("This operation was aborted", "AbortError");

afterEach(() => {
  globalThis.fetch = originalFetch;
  setRetrySleepForTests(null);
});

describe("jiraPut and jiraDelete call options (AC5a)", () => {
  test("options.signal reaches fetch; without options the request is as before", async () => {
    const seen = fakeFetch(() => json({}));
    const { signal } = new AbortController();
    await jiraPut(
      config,
      "/rest/api/3/issue/NEB-1",
      { fields: {} },
      undefined,
      {
        signal,
      },
    );
    await jiraDelete(config, "/rest/api/3/issueLink/9001", undefined, {
      signal,
    });
    await jiraPut(config, "/rest/api/3/issue/NEB-1", { fields: {} });
    await jiraDelete(config, "/rest/api/3/issueLink/9001");
    expect(seen).toEqual([
      { method: "PUT", path: "/rest/api/3/issue/NEB-1", signal },
      { method: "DELETE", path: "/rest/api/3/issueLink/9001", signal },
      { method: "PUT", path: "/rest/api/3/issue/NEB-1", signal: undefined },
      {
        method: "DELETE",
        path: "/rest/api/3/issueLink/9001",
        signal: undefined,
      },
    ]);
  });

  test("a write still makes one attempt, with or without options", async () => {
    setRetrySleepForTests(async () => {});
    const seen = fakeFetch(() => new Response("busy", { status: 503 }));
    await expect(
      jiraPut(config, "/rest/api/3/issue/NEB-1", {}, undefined, {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/HTTP 503/);
    await expect(jiraDelete(config, "/rest/api/3/issueLink/1")).rejects.toThrow(
      /HTTP 503/,
    );
    expect(seen).toHaveLength(2);
  });

  test("an already aborted signal sends nothing", async () => {
    const seen = fakeFetch(() => json({}));
    const controller = new AbortController();
    controller.abort();
    await expect(
      jiraDelete(config, "/rest/api/3/issueLink/1", undefined, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(0);
  });
});

const linkAdd = (target: string) => ({
  op: "add" as const,
  type: "Blocks",
  direction: "outward" as const,
  relationship: "blocks",
  targetIssueKey: target,
});

function linkItem(): JiraIssueMutationItemDisplay {
  return {
    clientId: "item-1",
    issueKey: "NEB-1",
    operation: "edit",
    issueUrl: "https://example.atlassian.net/browse/NEB-1",
    fieldChanges: [],
    linkChanges: [
      linkAdd("NEB-2"),
      linkAdd("NEB-3"),
      {
        ...linkAdd("NEB-4"),
        op: "remove",
        relationship: "unlink",
        linkId: "9001",
      },
    ],
  };
}

describe("apply over the real transport (AC5b, O3, O4)", () => {
  test.each(["comment", "link"] as const)(
    "an aborted %s write propagates an AtlassianHttpError reason unchanged",
    async (operation) => {
      const controller = new AbortController();
      const reason = new AtlassianHttpError("caller abort reason", 404);
      const seen = fakeFetch(() => {
        controller.abort(reason);
        throw reason;
      });
      const item: JiraIssueMutationItemDisplay =
        operation === "comment"
          ? {
              clientId: "item-1",
              issueKey: "NEB-1",
              operation: "comment",
              commentBody: "Hi",
              fieldChanges: [],
            }
          : linkItem();
      await expect(
        applyJiraMutationItems(config, [item], {
          signal: controller.signal,
          fieldMap: async () => ({
            fetchedAt: 1,
            byId: new Map(),
            byNameLower: new Map(),
          }),
          describeError: errorText,
        }),
      ).rejects.toBe(reason);
      expect(seen).toHaveLength(1);
      expect(item.error).toBeUndefined();
      if (operation === "link")
        expect(item.linkChanges![0]!.error).toBeUndefined();
    },
  );

  test("an abort during the first link POST stops the sequence at one request", async () => {
    const controller = new AbortController();
    const thrown = abortedFetch();
    const seen = fakeFetch(() => {
      controller.abort();
      throw thrown;
    });
    const item = linkItem();
    await expect(
      applyJiraMutationItems(config, [item], {
        signal: controller.signal,
        fieldMap: async () => ({
          fetchedAt: 1,
          byId: new Map(),
          byNameLower: new Map(),
        }),
        describeError: errorText,
      }),
    ).rejects.toBe(thrown);
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/rest/api/3/issueLink",
        signal: controller.signal,
      },
    ]);
    expect(item.linkChanges![0]!.error).toBeUndefined();
    expect(item.error).toBeUndefined();
  });

  test("an abort is recognised by the signal even when the request completed", async () => {
    // fetch ignores the abort and answers; the next request is refused by the
    // transport's own pre-check with ITS AbortError, which is still propagated.
    const controller = new AbortController();
    const seen = fakeFetch(() => {
      controller.abort(new Error("caller gave up"));
      return json({});
    });
    const item = linkItem();
    await expect(
      applyJiraMutationItems(config, [item], {
        signal: controller.signal,
        fieldMap: async () => ({
          fetchedAt: 1,
          byId: new Map(),
          byNameLower: new Map(),
        }),
        describeError: errorText,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(1);
    expect(item.linkChanges![0]!.resultOk).toBe(true);
    expect(item.linkChanges![1]!.error).toBeUndefined();
    expect(item.error).toBeUndefined();
  });

  test("an abort during a rank PUT sends no later step and no observation", async () => {
    const controller = new AbortController();
    const thrown = abortedFetch();
    const seen = fakeFetch(() => {
      controller.abort();
      throw thrown;
    });
    const item: JiraIssueMutationItemDisplay = {
      clientId: "item-1",
      issueKey: "NEB-2",
      operation: "rank",
      fieldChanges: [],
      rankIssueKeys: ["NEB-2", "NEB-3"],
      rankPosition: "before",
      rankTargetIssueKey: "NEB-9",
      rankSteps: [
        { issueKey: "NEB-2", placement: "before", relativeToIssueKey: "NEB-9" },
        { issueKey: "NEB-3", placement: "after", relativeToIssueKey: "NEB-2" },
      ],
    };
    await expect(
      applyJiraMutationItems(config, [item], {
        signal: controller.signal,
        fieldMap: async () => ({
          fetchedAt: 1,
          byId: new Map(),
          byNameLower: new Map(),
        }),
        describeError: errorText,
      }),
    ).rejects.toBe(thrown);
    expect(seen).toEqual([
      {
        method: "PUT",
        path: "/rest/agile/1.0/issue/rank",
        signal: controller.signal,
      },
    ]);
    expect(item.rankSteps![0]!.error).toBeUndefined();
  });

  test("a rejected write carries Jira's status and reasons as JiraWriteHttpError", async () => {
    fakeFetch(() =>
      json({ errorMessages: ["Field 'summary' cannot be set."] }, 400),
    );
    const seen: unknown[] = [];
    const item: JiraIssueMutationItemDisplay = {
      clientId: "item-1",
      issueKey: "NEB-1",
      operation: "edit",
      fieldChanges: [
        {
          fieldId: "summary",
          label: "Summary",
          to: "New",
          operation: "set",
          value: "New",
        },
      ],
    };
    await expect(
      applyJiraMutationItems(config, [item], {
        fieldMap: async () => ({
          fetchedAt: 1,
          byId: new Map(),
          byNameLower: new Map(),
        }),
        describeError: (err) => {
          seen.push(err);
          return errorText(err);
        },
      }),
    ).rejects.toBeInstanceOf(JiraMutationError);
    expect(item.error).toBe(
      'Jira API returned HTTP 400 for PUT /rest/api/3/issue/NEB-1: {"errorMessages":["Field \'summary\' cannot be set."]}',
    );
    expect(seen[0]).toBeInstanceOf(JiraWriteHttpError);
    expect(seen[0]).toMatchObject({
      status: 400,
      reasons: ["Field 'summary' cannot be set."],
    });
  });
});

describe("prepare over the real transport (AC5c)", () => {
  test("a prepare read carries the signal to fetch", async () => {
    const seen = fakeFetch(() =>
      json({ permissions: { ADD_COMMENTS: { havePermission: true } } }),
    );
    const { signal } = new AbortController();
    await buildJiraMutationItems(
      config,
      [{ operation: "comment", issue: "NEB-1", commentBody: "Hi" }],
      {
        signal,
        fieldMap: async () => ({
          fetchedAt: 1,
          byId: new Map(),
          byNameLower: new Map(),
        }),
        issueLinkTypes: async () => [],
        describeError: errorText,
        matchesHttpStatus: () => false,
      },
    );
    expect(seen).toEqual([
      { method: "GET", path: "/rest/api/3/mypermissions", signal },
    ]);
  });
});

const bytes = Uint8Array.of(0, 0xff, 0x7f, 0x80);
const frozenFile = {
  name: "report.bin",
  mimeType: "application/octet-stream",
  size: bytes.byteLength,
  source: "session attachment report.bin",
  stagedAttachmentId: "fixture",
  sha256: sha256(bytes),
};

function uploadItem(): JiraIssueMutationItemDisplay & {
  attachment: NonNullable<JiraIssueMutationItemDisplay["attachment"]>;
} {
  const { name: fileName, mimeType: mediaType, ...source } = frozenFile;
  return {
    clientId: "item-1",
    issueKey: "NEB-1",
    operation: "uploadAttachment",
    fieldChanges: [],
    attachment: { ...source, fileName, mediaType, resultId: "111" },
  };
}

const fieldMap = async () => ({
  fetchedAt: 1,
  byId: new Map(),
  byNameLower: new Map(),
});
const applyUploadDeps = (
  overrides: Partial<JiraApplyDeps> = {},
): JiraApplyDeps => ({
  fieldMap,
  describeError: errorText,
  stagedBytes: async () => bytes,
  ...overrides,
});

const INCOMPLETE =
  "Jira answered before the whole file was sent, so this upload may be incomplete. Check the issue before trying again.";
const UPLOAD_PATH = "/rest/api/3/issue/NEB-1/attachments";

/** Read the real request body without any wrapper that could retry it. */
async function drainUpload(init: RequestInit | undefined): Promise<Response> {
  expect(init?.body).toBeInstanceOf(ReadableStream);
  const response = new Response(init?.body, {
    headers: new Headers(init?.headers),
  });
  const data = await response.arrayBuffer();
  expect(data.byteLength).toBe(Number(response.headers.get("content-length")));
  return new Response(data, {
    headers: { "content-type": response.headers.get("content-type")! },
  });
}

describe("upload apply over the real transport (T2)", () => {
  test("one multipart request sends the verified binary file, records the first id, and retires", async () => {
    const item = uploadItem();
    const stagedBytes = vi.fn(async () => bytes);
    const seen = fakeFetch(async (_request, init) => {
      expect(stagedBytes).toHaveBeenCalledExactlyOnceWith(item.attachment);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("x-atlassian-token")).toBe(
        "no-check",
      );
      const form = await (await drainUpload(init)).formData();
      expect([...form.keys()]).toEqual(["file"]);
      const file = form.get("file");
      expect(file).toBeInstanceOf(File);
      expect((file as File).name).toBe("report.bin");
      expect((file as File).type).toBe("application/octet-stream");
      expect(
        Buffer.from(await (file as File).arrayBuffer()).equals(
          Buffer.from(bytes),
        ),
      ).toBe(true);
      return json([{ id: "10077" }, { id: "10078" }], 201);
    });
    const result = await applyJiraMutationItems(
      { ...config, rejectWriteRedirects: true },
      [item],
      applyUploadDeps({ stagedBytes }),
    );
    expect(result.succeeded).toBe(1);
    expect(item.attachment.resultId).toBe("10077");
    expect(seen).toEqual([
      { method: "POST", path: UPLOAD_PATH, signal: expect.any(AbortSignal) },
    ]);
    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  test.each([
    {
      name: "503 after drain",
      drain: true,
      reply: () => json({ errorMessages: ["busy"] }, 503),
      err: /HTTP 503/,
    },
    {
      name: "201 before drain",
      drain: false,
      reply: () => json([{ id: "10077" }], 201),
      err: INCOMPLETE,
    },
    {
      name: "oversized 200 before drain",
      drain: false,
      reply: () => new Response(paddedJson([{ id: "10077" }], 300 * 1024)),
      err: INCOMPLETE,
    },
    {
      name: "network failure",
      drain: false,
      reply: () => {
        throw new Error("fixture network failure");
      },
      err: "fixture network failure",
    },
  ])(
    "$name fails, does not retry, and retires",
    async ({ drain, reply, err }) => {
      setRetrySleepForTests(async () => {});
      const seen = fakeFetch(async (_request, init) => {
        if (drain) await drainUpload(init);
        return reply();
      });
      const item = uploadItem();
      await expect(
        applyJiraMutationItems(config, [item], applyUploadDeps()),
      ).rejects.toThrow(err);
      expect(item.error).toEqual(
        typeof err === "string" ? err : expect.stringMatching(err),
      );
      expect(item.attachment.resultId).toBeUndefined();
      expect(seen).toEqual([
        { method: "POST", path: UPLOAD_PATH, signal: expect.any(AbortSignal) },
      ]);
      expect(seen[0]?.signal?.aborted).toBe(true);
    },
  );

  test("an oversized answer after drain counts as success, warns, and retires", async () => {
    const seen = fakeFetch(async (_request, init) => {
      await drainUpload(init);
      return new Response(paddedJson([{ id: "10077" }], 300 * 1024));
    });
    const item = uploadItem();
    await expect(
      applyJiraMutationItems(config, [item], applyUploadDeps()),
    ).resolves.toMatchObject({
      succeeded: 1,
      resultSummary: "Applied 1 change(s); 1 warning(s)",
    });
    expect(item.attachment.resultId).toBeNull();
    expect(item.warning).toBe(
      "Jira accepted report.bin, but its answer was too large to read the new attachment's id.",
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  test.each([
    {
      answer: [{ id: 10077 }, { id: "10078" }],
    },
    {
      answer: { id: "10077" },
    },
    {
      answer: [null],
    },
  ])(
    "a completed upload with answer $answer has no valid first id",
    async ({ answer }) => {
      fakeFetch(async (_request, init) => {
        await drainUpload(init);
        return json(answer);
      });
      const item = uploadItem();
      await expect(
        applyJiraMutationItems(config, [item], applyUploadDeps()),
      ).resolves.toMatchObject({ succeeded: 1 });
      expect(item.attachment.resultId).toBeNull();
      expect(item.warning).toBeUndefined();
    },
  );

  test("abort during the first body read propagates, retires, and prevents a second POST", async () => {
    const controller = new AbortController();
    const reason = new Error("stop first upload");
    // Leave unread file pieces even if the stream prefetches one after abort.
    const chunkBytes = 1024 * 1024;
    const largeFile = new Uint8Array(2 * chunkBytes + 1);
    let body: ReadableStream<Uint8Array> | undefined;
    const seen = fakeFetch(async ({ signal }, init) => {
      body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      try {
        expect((await reader.read()).done).toBe(false); // part header
        const reading = reader.read();
        expect(signal?.aborted).toBe(false);
        controller.abort(reason);
        expect((await reading).value?.byteLength).toBe(chunkBytes);
        signal?.throwIfAborted();
        throw new Error("fixture fetch did not receive caller abort");
      } finally {
        reader.releaseLock();
      }
    });
    const first = uploadItem();
    first.attachment.size = largeFile.byteLength;
    first.attachment.sha256 = sha256(largeFile);
    const second = { ...uploadItem(), clientId: "item-2" };
    const stagedBytes = vi.fn(async () => largeFile);
    await expect(
      applyJiraMutationItems(
        config,
        [first, second],
        applyUploadDeps({ stagedBytes, signal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(stagedBytes).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.signal?.aborted).toBe(true);
    const retired = body!.getReader();
    try {
      await expect(retired.read()).rejects.toThrow(
        "The upload body was retired before it was sent whole.",
      );
    } finally {
      retired.releaseLock();
    }
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
  });

  test("gateway config is refused before staged file access or fetch", async () => {
    const seen = fakeFetch(() => json({}));
    const stagedBytes = vi.fn(async () => bytes);
    const gateway = { jiraHost: config.jiraHost, gateway: true } as const;
    await expect(
      applyJiraMutationItems(
        gateway,
        [uploadItem()],
        applyUploadDeps({ stagedBytes }),
      ),
    ).rejects.toThrow(
      "Jira attachments are not available through the gateway's Jira API; nothing was requested.",
    );
    expect(stagedBytes).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
  });

  test("missing seam, missing target and bad digest require no fetch", async () => {
    const seen = fakeFetch(() => json({}));
    const stagedBytes = vi.fn(async () => bytes);
    const item = uploadItem();
    await expect(
      applyJiraMutationItems(config, [item], {
        fieldMap,
        describeError: errorText,
      }),
    ).rejects.toThrow(
      "uploadAttachment is not available here; nothing was uploaded.",
    );
    await expect(
      applyJiraMutationItems(
        config,
        [{ ...item, issueKey: "" }],
        applyUploadDeps({ stagedBytes }),
      ),
    ).rejects.toThrow("This attachment proposal names no issue or file.");
    expect(stagedBytes).not.toHaveBeenCalled();
    item.attachment.sha256 = item.attachment.sha256.toUpperCase();
    await expect(
      applyJiraMutationItems(config, [item], applyUploadDeps({ stagedBytes })),
    ).rejects.toThrow(
      "The proposal for report.bin recorded no valid file digest, so it cannot be uploaded safely. Propose the upload again.",
    );
    expect(seen).toHaveLength(0);
  });

  test.each([
    "The file proposed for report.bin is no longer available. Propose the upload again.",
    "The file proposed for report.bin changed after it was approved for upload. Propose the upload again.",
  ])("a staged-bytes refusal sends nothing: %s", async (message) => {
    const seen = fakeFetch(() => json({}));
    const item = uploadItem();
    const stagedBytes = vi.fn().mockRejectedValue(new Error(message));
    await expect(
      applyJiraMutationItems(config, [item], applyUploadDeps({ stagedBytes })),
    ).rejects.toThrow(message);
    expect(item.error).toBe(message);
    expect(seen).toHaveLength(0);
  });
});

const UPLOAD_READS = [
  "/rest/api/3/issue/NEB-1",
  "/rest/api/3/mypermissions",
  "/rest/api/3/attachment/meta",
] as const;
const UPLOAD_ANSWERS = [
  { fields: { summary: "Subject", attachment: [] } },
  { permissions: { CREATE_ATTACHMENTS: { havePermission: true } } },
  { enabled: true },
];
const prepareUpload = (
  uploadSignal: AbortSignal,
  freezeUpload: () => Promise<typeof frozenFile>,
) =>
  buildJiraMutationItems(
    config,
    [
      {
        operation: "uploadAttachment",
        issue: "NEB-1",
        sourceAttachmentId: "fixture",
      },
    ],
    {
      uploadSignal,
      fieldMap,
      issueLinkTypes: async () => [],
      describeError: errorText,
      matchesHttpStatus: () => false,
      freezeUpload,
    },
  );

describe("upload prepare over the real transport (T3)", () => {
  test.each([
    {
      read: 0,
      bytes: 4 * 1024 * 1024 + 1,
      message:
        "The attachment list of NEB-1 is larger than the 4 MiB read limit; nothing was prepared.",
    },
    {
      read: 1,
      bytes: 64 * 1024 + 1,
      message:
        "Jira's permission answer for NEB-1 is larger than the 64 KiB read limit; nothing was prepared.",
    },
    {
      read: 2,
      bytes: 64 * 1024 + 1,
      message:
        "Jira's attachment settings are larger than the 64 KiB read limit; nothing was prepared.",
    },
  ])(
    "read $read refuses past its bound and no source is frozen",
    async ({ read, bytes, message }) => {
      const signal = new AbortController().signal;
      const seen = fakeFetch(({ path }) => {
        const index = UPLOAD_READS.findIndex((endpoint) => endpoint === path);
        return index === read
          ? new Response(paddedJson(UPLOAD_ANSWERS[index], bytes))
          : json(UPLOAD_ANSWERS[index]);
      });
      const freezeUpload = vi.fn(async () => frozenFile);
      await expect(prepareUpload(signal, freezeUpload)).rejects.toThrow(
        message,
      );
      expect(seen).toEqual(
        UPLOAD_READS.slice(0, read + 1).map((path) => ({
          method: "GET",
          path,
          signal,
        })),
      );
      expect(freezeUpload).not.toHaveBeenCalled();
    },
  );

  test("aborting the in-flight meta fetch rejects and never freezes", async () => {
    const controller = new AbortController();
    const reason = new Error("stop upload prepare");
    const seen = fakeFetch(({ path, signal }) => {
      if (path === UPLOAD_READS[2])
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(reason), {
            once: true,
          });
          queueMicrotask(() => controller.abort(reason));
        });
      return json(
        UPLOAD_ANSWERS[UPLOAD_READS.findIndex((endpoint) => endpoint === path)],
      );
    });
    const freezeUpload = vi.fn(async () => frozenFile);
    await expect(prepareUpload(controller.signal, freezeUpload)).rejects.toBe(
      reason,
    );
    expect(seen).toEqual(
      UPLOAD_READS.map((path) => ({
        method: "GET",
        path,
        signal: controller.signal,
      })),
    );
    expect(seen[2]?.signal?.aborted).toBe(true);
    expect(freezeUpload).not.toHaveBeenCalled();
  });
});
