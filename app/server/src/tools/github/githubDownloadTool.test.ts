/**
 * The local `github_download_file` (Task-1566 PD6, V6c): server mode's twin
 * on the Settings PAT, against a `fetch` stub standing for GitHub's API and
 * a raw-content origin. The same cases as the edge's (`gatewayTools/
 * githubDownload.test.ts`): the bytes whole and checked, the PAT only to the
 * API, never to the raw origin, the `download_url`'s query in no result or
 * error, and one staged attachment in the edge's shape.
 *
 * Every token and repository is fake; the PAT and the query value are built
 * at run time from parts.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  gitBlobSha,
  GITHUB_DOWNLOAD_DESCRIPTION,
  GITHUB_DOWNLOAD_MAX_BYTES,
  GITHUB_DOWNLOAD_SCHEMA,
  githubDownloadResult,
} from "../../githubDownload.ts";
import type { ToolCallContext } from "../../mcp/tool.ts";
import { listSessionAttachments } from "../../sessionAttachments.ts";
import { FILE_ADAPTERS } from "../gateway/remoteFiles.ts";

// Override only the settings accessors; keep the client and tool real.
vi.mock("../../githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
  getGithubDefaultOwner: vi.fn(),
}));

const { getGithubToolConfig, getGithubDefaultOwner } =
  await import("../../githubSettings.ts");
const { githubDownloadFileTool } = await import("./githubDownloadTool.ts");

const API = "https://api.github.com";
const RAW = "https://raw.download.test";
const RAW2 = "https://raw2.download.test";
const PAT = ["gh", "p_"].join("") + "FAKELOCALDOWNLOADSENTINEL".padEnd(40, "0");
const QUERY_TOKEN = ["FAKE", "LOCAL", "QUERY", "SENTINEL", "88"].join("-");
const REPO = "acme/app";
const CONTENTS = `/repos/${REPO}/contents/`;

const INTEGRITY =
  "GitHub's bytes did not match the file's size and sha; nothing was saved. Try again.";
const NOT_FILE =
  "That path is not a file: a directory, symlink or submodule cannot be downloaded. List a directory with github_get_content.";
const DOWNLOAD_FAILED = "GitHub did not return the file; try again later.";

interface Seen {
  origin: string;
  path: string;
  authorization: string | null;
  redirect: RequestRedirect | undefined;
}
let seen: Seen[] = [];
let answer: (url: URL) => Response;
let sessions = 0;
const realFetch = globalThis.fetch;

beforeEach(() => {
  seen = [];
  answer = () => new Response("{}", { status: 404 });
  vi.mocked(getGithubToolConfig).mockReturnValue({
    token: PAT,
    apiBaseUrl: API,
  });
  vi.mocked(getGithubDefaultOwner).mockReturnValue("acme");
  globalThis.fetch = vi.fn(
    (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push({
        origin: url.origin,
        path: url.pathname + url.search,
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return Promise.resolve(answer(url));
    },
  ) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.clearAllMocks();
});

const ctx = (): ToolCallContext & { sessionId: string } => {
  const sessionId = `t1566-local-download-${sessions++}`;
  return {
    sessionId,
    toolCallId: "call",
    session: { sessionId, harness: "pi", agentType: "assistant" },
    signal: new AbortController().signal,
  };
};

function binary(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 13) % 256;
  bytes[0] = 0;
  return bytes;
}

/** The file the last Contents answer described, for the Git trees. */
let treeFile: { path: string; sha: string; mode: string } | undefined;
const TREES = `/repos/${REPO}/git/trees/`;

/** The Contents answer for `bytes` (F5 shape unless inline). */
function contents(
  path: string,
  bytes: Buffer,
  options: {
    inline?: boolean;
    size?: number;
    sha?: string;
    mode?: string;
  } = {},
): Response {
  treeFile = {
    path,
    sha: options.sha ?? gitBlobSha(bytes),
    mode: options.mode ?? "100644",
  };
  return new Response(
    JSON.stringify({
      type: "file",
      path,
      sha: options.sha ?? gitBlobSha(bytes),
      size: options.size ?? bytes.byteLength,
      download_url: `${RAW}/${REPO}/main/${path}?token=${QUERY_TOKEN}`,
      ...(options.inline
        ? { encoding: "base64", content: bytes.toString("base64") }
        : { encoding: "none", content: "" }),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/**
 * The API's other answers: the repository (default branch `main`) and the
 * Git trees of `treeFile`, the root under any ref and each directory under
 * a fake sha made from its path.
 */
function apiAnswer(url: URL): Response {
  const dirSha = (dir: string) =>
    Buffer.from(dir).toString("hex").padEnd(40, "0").slice(0, 40);
  if (url.pathname === `/repos/${REPO}`)
    return Response.json({ full_name: REPO, default_branch: "main" });
  if (url.pathname.startsWith(TREES) && treeFile) {
    const id = decodeURIComponent(url.pathname.slice(TREES.length));
    const segments = treeFile.path.split("/");
    // The root under any ref; directory i's tree under its sha.
    const index =
      segments
        .slice(0, -1)
        .findIndex(
          (_, i) => dirSha(segments.slice(0, i + 1).join("/")) === id,
        ) + 1;
    const last = index === segments.length - 1;
    const name = segments[index]!;
    return Response.json({
      sha: "f".repeat(40),
      truncated: false,
      tree: [
        last
          ? { path: name, mode: treeFile.mode, type: "blob", sha: treeFile.sha }
          : {
              path: name,
              mode: "040000",
              type: "tree",
              sha: dirSha(segments.slice(0, index + 1).join("/")),
            },
      ],
    });
  }
  return new Response("{}", { status: 404 });
}

/** The API answers `meta`; the raw origin `raw` (or redirects to RAW2). */
function serve(meta: Response, raw?: Buffer, redirect = false): void {
  answer = (url) => {
    if (url.origin === API && url.pathname.startsWith(CONTENTS)) return meta;
    if (url.origin === API) return apiAnswer(url);
    if (url.origin === RAW && redirect)
      return new Response(null, {
        status: 302,
        headers: { location: `${RAW2}/moved?token=${QUERY_TOKEN}` },
      });
    if ((url.origin === RAW || url.origin === RAW2) && raw)
      return new Response(new Uint8Array(raw), { status: 200 });
    return new Response("{}", { status: 404 });
  };
}

const textOf = (result: Awaited<ReturnType<typeof run>>) =>
  result.content[0]?.type === "text" ? result.content[0].text : "";

const run = (params: Record<string, unknown>, context = ctx()) =>
  githubDownloadFileTool.execute(params as never, context);

/** Neither the PAT nor the query value reached the raw origin or a text. */
function assertCustody(texts: string[]): void {
  for (const one of seen.filter((s) => s.origin !== API))
    assert.equal(one.authorization, null, `${one.origin} saw no credential`);
  // The raw origins only under manual redirects, followed by code.
  for (const one of seen.filter((s) => s.origin !== API))
    assert.equal(one.redirect, "manual", one.origin);
  const all = texts.join("\n");
  assert.ok(!all.includes(QUERY_TOKEN), "no query value in any text");
  assert.ok(!all.includes(PAT), "no PAT in any text");
  assert.ok(!all.includes("raw.download.test"), "no raw host in any text");
}

test("the local definition is the shared one", () => {
  assert.equal(githubDownloadFileTool.name, "github_download_file");
  assert.equal(githubDownloadFileTool.description, GITHUB_DOWNLOAD_DESCRIPTION);
  assert.equal(githubDownloadFileTool.parameters, GITHUB_DOWNLOAD_SCHEMA);
});

test("a binary with NULs via download_url: bytes whole, sha checked, staged once in the edge's shape, no PAT to the raw origin", async () => {
  const bytes = binary(1_048_576 + 999);
  serve(contents("img/logo.png", bytes), bytes);
  const context = ctx();
  const result = await run({ repo: REPO, path: "img/logo.png" }, context);
  const records = listSessionAttachments(context.sessionId);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record!.source, "github");
  assert.equal(record!.name, "logo.png");
  assert.equal(record!.size, bytes.byteLength);
  const json = JSON.parse(textOf(result)) as Record<string, unknown>;
  const fields = {
    status: "saved_file" as const,
    repository: REPO,
    path: "img/logo.png",
    ref: null,
    sha: gitBlobSha(bytes),
    size: bytes.byteLength,
    lfsPointer: false,
  };
  assert.deepEqual(json, githubDownloadResult(fields, record!));
  // The client-mode adapter builds the same result from the edge's text.
  const adapter = FILE_ADAPTERS.github_download_file.adapter;
  const checked = adapter.validateFileText(JSON.stringify(fields));
  assert.ok(checked);
  assert.deepEqual(adapter.buildFileResult(checked, record!), json);
  assert.deepEqual(
    seen.map(({ origin, authorization }) => ({
      origin,
      pat: authorization === `Bearer ${PAT}`,
    })),
    [
      // Contents, the default branch, the root tree, img/'s tree, the bytes.
      { origin: API, pat: true },
      { origin: API, pat: true },
      { origin: API, pat: true },
      { origin: API, pat: true },
      { origin: RAW, pat: false },
    ],
  );
  assertCustody([textOf(result)]);
});

test("inline base64 text, a bare repository name with the default owner, and a ref", async () => {
  const bytes = Buffer.from("hello\n");
  serve(contents("README.md", bytes, { inline: true }));
  const result = await run({ repo: "app", path: "/README.md", ref: "v2" });
  const json = JSON.parse(textOf(result)) as Record<string, unknown>;
  assert.equal(json.repository, REPO);
  assert.equal(json.path, "README.md");
  assert.equal(json.ref, "v2");
  assert.deepEqual(
    seen.map((s) => s.path),
    [`${CONTENTS}README.md?ref=v2`, `${TREES}v2`],
  );
});

test("a redirect of download_url is followed without the PAT", async () => {
  const bytes = binary(5000);
  serve(contents("a.bin", bytes), bytes, true);
  const result = await run({ repo: REPO, path: "a.bin" });
  assert.equal(JSON.parse(textOf(result)).size, 5000);
  assert.deepEqual(
    seen.map((s) => s.origin),
    [API, API, API, RAW, RAW2],
  );
  assertCustody([textOf(result)]);
});

test("refusals: not a file, too large, integrity, a failed raw download; nothing staged, no secret in a text", async () => {
  const texts: string[] = [];
  const refuse = async (
    params: Record<string, unknown>,
    message: string,
  ): Promise<void> => {
    const context = ctx();
    await assert.rejects(run(params, context), (err: Error) => {
      texts.push(err.message);
      assert.equal(err.message, message);
      return true;
    });
    assert.deepEqual(listSessionAttachments(context.sessionId), []);
  };

  answer = () =>
    new Response(JSON.stringify([{ type: "file", path: "dir/a" }]), {
      status: 200,
    });
  await refuse({ repo: REPO, path: "dir" }, NOT_FILE);
  for (const type of ["symlink", "submodule"]) {
    answer = () =>
      new Response(JSON.stringify({ type, path: "x" }), { status: 200 });
    await refuse({ repo: REPO, path: "x" }, NOT_FILE);
  }

  seen = [];
  serve(contents("big.bin", binary(10), { size: 5000 }), binary(5000));
  await refuse(
    { repo: REPO, path: "big.bin", maxBytes: 4999 },
    `The file is larger than the 4999-byte limit; nothing was saved. Raise maxBytes (at most ${GITHUB_DOWNLOAD_MAX_BYTES}) to fetch it.`,
  );
  assert.deepEqual(
    seen.filter((s) => s.origin !== API),
    [],
    "too large: no download request",
  );
  serve(
    contents("huge.bin", binary(10), { size: GITHUB_DOWNLOAD_MAX_BYTES + 1 }),
  );
  await refuse(
    { repo: REPO, path: "huge.bin", maxBytes: 10 ** 12 },
    `The file is larger than the ${GITHUB_DOWNLOAD_MAX_BYTES}-byte limit; nothing was saved. Raise maxBytes (at most ${GITHUB_DOWNLOAD_MAX_BYTES}) to fetch it.`,
  );

  serve(contents("x.bin", binary(3000)), binary(2999));
  await refuse({ repo: REPO, path: "x.bin" }, INTEGRITY);
  serve(contents("x.bin", binary(3000), { sha: "0".repeat(40) }), binary(3000));
  await refuse({ repo: REPO, path: "x.bin" }, INTEGRITY);

  serve(contents("x.bin", binary(3000)));
  const served = answer;
  answer = (url) =>
    url.origin === API
      ? served(url)
      : new Response(`denied ${QUERY_TOKEN}`, { status: 403 });
  await refuse({ repo: REPO, path: "x.bin" }, DOWNLOAD_FAILED);

  // F009: a symlink Contents follows, and a submodule shown as type file.
  serve(
    contents("docs/link.md", Buffer.from("target\n"), {
      inline: true,
      mode: "120000",
    }),
  );
  await refuse({ repo: REPO, path: "docs/link.md" }, NOT_FILE);
  serve(contents("vendor/lib", Buffer.alloc(0), { mode: "160000" }));
  await refuse({ repo: REPO, path: "vendor/lib" }, NOT_FILE);
  assertCustody(texts);
});

test("a Git LFS pointer is saved as the file with lfsPointer true", async () => {
  const pointer = Buffer.from(
    `version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 99\n`,
  );
  serve(contents("assets/a.psd", pointer, { inline: true }));
  const result = await run({ repo: REPO, path: "assets/a.psd" });
  assert.equal(JSON.parse(textOf(result)).lfsPointer, true);
});

test("F008 locally: the UTF-8 check decodes in bounded chunks with the same type", async () => {
  const bytes = Buffer.alloc(200_000, 0x61);
  bytes[65_535] = 0xc4;
  bytes[65_536] = 0x80;
  serve(contents("data/whole.dat", bytes), bytes);
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  try {
    const context = ctx();
    await run({ repo: REPO, path: "data/whole.dat" }, context);
    const [record] = listSessionAttachments(context.sessionId);
    assert.equal(record!.mimeType, "text/plain");
    const sizes = decode.mock.calls.map(([input]) =>
      input instanceof ArrayBuffer || ArrayBuffer.isView(input)
        ? input.byteLength
        : 0,
    );
    assert.ok(Math.max(0, ...sizes) <= 65_536, `largest ${Math.max(...sizes)}`);
    assert.ok(sizes.includes(65_536), "the check ran in chunks");
  } finally {
    decode.mockRestore();
  }
});
