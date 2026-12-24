/**
 * `github_download_file` on the edge (Task-1566 plan-v03 §6, V6a): loopback
 * HTTP servers stand for GitHub's API and two raw-content origins; a `fetch`
 * wrapper sends each logical origin to its server on 127.0.0.1 with the
 * request's init whole, so only the client's own handling decides which
 * credential, if any, each origin sees. The Contents answers are shaped like
 * the F5 measurement's (`type: "file"`, `sha`, `encoding: "none"`, empty
 * `content`, a `download_url` on the raw origin) or carry inline base64.
 *
 * Opens sockets on loopback only; run under `pnpm test:loopback`. Every
 * token, login, id and repository is fake; the personal access token and
 * the `download_url`'s `?token=` value are built at run time from parts.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import { encodeGithubPatRecord, githubPatKind } from "../gateway/githubPat.ts";
import { githubClientStateHolds } from "../githubClient.ts";
import { gitBlobSha, GITHUB_DOWNLOAD_MAX_BYTES } from "../githubDownload.ts";
import { GITHUB_BINARY_NOTE } from "../githubReadContent.ts";
import { GITHUB_GET_CONTENT_DESCRIPTION } from "../githubReadSchemas.ts";
import { classifyFile, MCP_FILE_MAX_BYTES } from "./mcpFileResult.ts";
import { createFileBudget, createToolHost, type ToolCaller } from "./host.ts";
import { createMcpTransfers } from "./mcpTransfers.ts";
import { createUploadStore } from "./uploads.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const API = "https://api.github.com";
const RAW = "https://raw.download.test";
const RAW2 = "https://raw2.download.test";
const USER_TOKEN = "FAKE-USER-TOKEN-DOWNLOAD-SENTINEL";
const PAT = ["gh", "p_"].join("") + "FAKEPATDOWNLOADSENTINEL".padEnd(40, "0");
/** The private `download_url`'s short-lived query value: a secret. */
const QUERY_TOKEN = ["FAKE", "RAW", "QUERY", "SENTINEL", "77"].join("-");
const ME = { login: "acme-dev", id: 101 };
const REPO = "acme/app";
const realFetch = globalThis.fetch;

const NOT_FILE =
  "That path is not a file: a directory, symlink or submodule cannot be downloaded. List a directory with github_get_content.";
const INTEGRITY =
  "GitHub's bytes did not match the file's size and sha; nothing was saved. Try again.";
const DOWNLOAD_FAILED = "GitHub did not return the file; try again later.";
const NOT_FOUND =
  "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.";
const T3 =
  "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page.";
const tooLarge = (limit: number, cap: number) =>
  `The file is larger than the ${limit}-byte limit; nothing was saved. Raise maxBytes (at most ${cap}) to fetch it.`;

// --- the loopback origins ----------------------------------------------------

interface Seen {
  path: string;
  /** `user`, `pat`, `none` or `other`, from the Authorization header. */
  who: string;
  /** Any header holds a token. */
  tokenInHeaders: boolean;
}
interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}
interface Fake {
  origin: string;
  port: number;
  seen: Seen[];
  answer: (path: string, who: string) => Reply;
  server: http.Server;
}

const notFound = (): Reply => ({ status: 404, body: "{}" });
const fakes: Fake[] = [];

async function startFake(origin: string): Promise<Fake> {
  const fake = { origin, seen: [], answer: notFound } as unknown as Fake;
  fake.server = http.createServer((req, res) => {
    const authorization = req.headers.authorization;
    const headers = Object.values(req.headers).flat().join("\n");
    const who =
      authorization === undefined
        ? "none"
        : authorization === `Bearer ${USER_TOKEN}`
          ? "user"
          : authorization === `Bearer ${PAT}`
            ? "pat"
            : "other";
    fake.seen.push({
      path: req.url ?? "",
      who,
      tokenInHeaders: headers.includes(USER_TOKEN) || headers.includes(PAT),
    });
    req.resume();
    const reply = fake.answer(req.url ?? "", who);
    res.writeHead(reply.status, reply.headers ?? {});
    res.end(reply.body ?? "");
  });
  await new Promise<void>((resolve) =>
    fake.server.listen(0, "127.0.0.1", resolve),
  );
  fake.port = (fake.server.address() as AddressInfo).port;
  fakes.push(fake);
  return fake;
}

let api: Fake;
let raw: Fake;
let raw2: Fake;
let strays: string[] = [];
let following: string[] = [];

beforeAll(async () => {
  api = await startFake(API);
  raw = await startFake(RAW);
  raw2 = await startFake(RAW2);
});

afterAll(async () => {
  // Over every test: no secret reached any answer or log.
  assertCustody();
  for (const fake of fakes)
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
});

beforeEach(() => {
  strays = [];
  following = [];
  for (const fake of fakes) {
    fake.seen = [];
    fake.answer = notFound;
  }
  vi.stubGlobal(
    "fetch",
    (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const fake = fakes.find((one) => one.origin === url.origin);
      if (!fake) {
        strays.push(url.origin);
        return Promise.reject(new TypeError("fetch failed"));
      }
      if (init?.redirect !== "manual") following.push(url.origin);
      return realFetch(
        `http://127.0.0.1:${fake.port}${url.pathname}${url.search}`,
        init,
      );
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- the caller --------------------------------------------------------------

const VIEW: CredentialOutcome = {
  ok: true,
  credential: JSON.stringify({
    kind: "github-oauth",
    login: ME.login,
    githubUserId: ME.id,
    accessToken: USER_TOKEN,
  }),
};
const PAT_RECORD: CredentialOutcome = {
  ok: true,
  credential: encodeGithubPatRecord({
    login: ME.login,
    githubUserId: ME.id,
    tokenKind: githubPatKind(PAT)!,
    token: PAT,
    addedAt: 1_900_000_000_000,
  }),
};

/**
 * A caller with the output seam whose vault answers `user` and, with the
 * switch on, `pat`; counts its credential reads.
 */
function callerOf(
  user: CredentialOutcome = VIEW,
  pat?: CredentialOutcome,
): ToolCaller & { reads: string[] } {
  const reads: string[] = [];
  return {
    clientId: "client-download-1",
    exposed: () => true,
    reads,
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve(user);
    },
    ...(pat
      ? {
          githubPat: () => {
            reads.push("github-pat");
            return Promise.resolve(pat);
          },
        }
      : {}),
    onSettled: (fn: () => void) => queueMicrotask(fn),
  };
}

/** Every answer and log line a test saw, for the custody checks. */
const seen: string[] = [];

function edge() {
  const lines: string[] = [];
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  return {
    lines,
    call: async (args: Record<string, unknown>, caller = callerOf()) => {
      const answer = await host.call("github_download_file", args, caller);
      seen.push(JSON.stringify({ ...answer, file: undefined }), ...lines);
      return answer;
    },
    mcpCall: async (args: Record<string, unknown>, caller = callerOf()) => {
      const answer = await host.mcpCall("github_download_file", args, caller);
      seen.push(JSON.stringify({ ...answer, file: undefined }), ...lines);
      if (answer.ok && answer.file) seen.push(answer.file.uri);
      return answer;
    },
  };
}

// --- the Contents answers ----------------------------------------------------

const CONTENTS = `/repos/${REPO}/contents/`;

/** A Contents API file answer for `bytes`, in the F5 shape unless inline. */
function fileAnswer(
  path: string,
  bytes: Buffer,
  options: {
    inline?: boolean;
    size?: number;
    sha?: string;
    downloadUrl?: string;
  } = {},
): Reply {
  const body = {
    type: "file",
    name: path.split("/").pop(),
    path,
    sha: options.sha ?? gitBlobSha(bytes),
    size: options.size ?? bytes.byteLength,
    url: `${API}${CONTENTS}${path}`,
    html_url: `https://github.com/${REPO}/blob/main/${path}`,
    download_url:
      options.downloadUrl ?? `${RAW}/${REPO}/main/${path}?token=${QUERY_TOKEN}`,
    ...(options.inline
      ? {
          encoding: "base64",
          // GitHub wraps the base64 at 60 columns.
          content: (bytes.toString("base64").match(/.{1,60}/g) ?? []).join(
            "\n",
          ),
        }
      : { encoding: "none", content: "" }),
  };
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const TREES = `/repos/${REPO}/git/trees/`;
/** A directory's fake tree sha, from its path. */
const treeSha = (dir: string) =>
  createHash("sha1").update(`tree ${dir}`).digest("hex");
const json = (body: unknown): Reply => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** How the Git trees show the Contents answer's path (F009). */
interface TreeShape {
  /** The file's entry: a regular blob with the Contents sha unless set. */
  mode?: string;
  type?: string;
  sha?: string;
  /** The file's tree answers `truncated: true` without the entry. */
  truncated?: boolean;
  /** A directory on the way is this mode instead of a tree. */
  dirMode?: string;
  /** The trees answer this body instead. */
  malformed?: boolean;
}

/**
 * The Git trees for `path`: the root (any ref name) and each directory by
 * its fake sha, the file's own entry last, each beside an unrelated entry.
 */
function treesFor(
  path: string,
  sha: string,
  shape: TreeShape,
): (id: string) => Reply {
  const segments = path.split("/").filter(Boolean);
  const trees = new Map<string, unknown[]>();
  let id = "";
  for (const [index, segment] of segments.entries()) {
    const dir = segments.slice(0, index + 1).join("/");
    const last = index === segments.length - 1;
    const entry = last
      ? {
          path: segment,
          mode: shape.mode ?? "100644",
          type: shape.type ?? "blob",
          sha: shape.sha ?? sha,
          size: 1,
        }
      : {
          path: segment,
          mode: shape.dirMode ?? "040000",
          type: shape.dirMode ? "blob" : "tree",
          sha: treeSha(dir),
        };
    const other = {
      path: `${segment}.other`,
      mode: "100644",
      type: "blob",
      sha: "1".repeat(40),
    };
    trees.set(
      id,
      last && shape.truncated
        ? [other]
        : [other, entry, { ...other, path: "zz" }],
    );
    id = treeSha(dir);
  }
  const fileTree =
    segments.length > 1 ? treeSha(segments.slice(0, -1).join("/")) : "";
  return (requested) => {
    if (shape.malformed) return json({ message: "odd" });
    const key = trees.has(requested) ? requested : "";
    return json({
      sha: key || "f".repeat(40),
      tree: trees.get(key) ?? [],
      truncated: key === fileTree && shape.truncated === true,
    });
  };
}

/**
 * The API answers `contents` for the file's path, the repository (with its
 * default branch `main`) for the preflight, and the Git trees of the
 * Contents answer's path. The preflight's status applies to the user token.
 */
function serveContents(
  contents: Reply,
  options: { preflight?: number; tree?: TreeShape } = {},
): void {
  let trees: ((id: string) => Reply) | undefined;
  try {
    const body = JSON.parse(String(contents.body)) as Record<string, unknown>;
    if (typeof body.path === "string" && typeof body.sha === "string")
      trees = treesFor(body.path, body.sha, options.tree ?? {});
  } catch {
    // Not JSON: no trees.
  }
  api.answer = (path, who) => {
    if (path === `/repos/${REPO}`) {
      const status = who === "user" ? (options.preflight ?? 200) : 200;
      return status === 200
        ? json({ full_name: REPO, default_branch: "main" })
        : { status, body: "{}" };
    }
    if (path.startsWith(CONTENTS)) return contents;
    if (path.startsWith(TREES) && trees)
      return trees(decodeURIComponent(path.slice(TREES.length)));
    return notFound();
  };
}

/** The raw origin answers `bytes` for any path. */
function serveRaw(fake: Fake, bytes: Buffer): void {
  fake.answer = () => ({
    status: 200,
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** A binary with NULs and every byte value, `size` long. */
function binary(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 7) % 256;
  bytes[0] = 0;
  return bytes;
}

const JSON_KEYS = [
  "status",
  "repository",
  "path",
  "ref",
  "sha",
  "size",
  "lfsPointer",
];

/** No answer, log or kept state held a credential or the query value. */
function assertCustody(): void {
  const all = seen.join("\n");
  for (const secret of [USER_TOKEN, PAT, QUERY_TOKEN])
    assert.ok(!all.includes(secret), "no secret in any answer or log");
  assert.ok(!all.includes("raw.download.test"), "the raw host is never named");
  assert.equal(githubClientStateHolds(USER_TOKEN), false);
  assert.equal(githubClientStateHolds(PAT), false);
  assert.deepEqual(strays, []);
  assert.deepEqual(following, []);
}

// --- V6a ------------------------------------------------------------------------

test("an inline base64 text file: the exact bytes, the blob sha checked, the JSON keys exact", async () => {
  const bytes = Buffer.from("# acme\nhello, world\n", "utf8");
  serveContents(fileAnswer("README.md", bytes, { inline: true }));
  const answer = await edge().call({ repo: REPO, path: "README.md" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  const json = JSON.parse(answer.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), JSON_KEYS);
  assert.deepEqual(json, {
    status: "saved_file",
    repository: REPO,
    path: "README.md",
    ref: null,
    sha: gitBlobSha(bytes),
    size: bytes.byteLength,
    lfsPointer: false,
  });
  assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.equal(answer.file!.name, "README.md");
  assert.equal(answer.file!.sha256, sha256(bytes));
  assert.equal(answer.file!.size, bytes.byteLength);
  assert.deepEqual(raw.seen, [], "inline: no raw request");
  assertCustody();
});

test("an inline binary with NULs: the byte stream equals the source and the sha matches", async () => {
  const bytes = binary(4096);
  serveContents(fileAnswer("img/logo.png", bytes, { inline: true }));
  const answer = await edge().call({
    repo: REPO,
    path: "img/logo.png",
    ref: "v1.2",
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.equal(gitBlobSha(answer.file!.bytes), gitBlobSha(bytes));
  assert.equal(answer.file!.sha256, sha256(bytes));
  assert.equal(answer.file!.name, "logo.png");
  assert.equal(JSON.parse(answer.text).ref, "v1.2");
  assert.deepEqual(
    api.seen.map((one) => one.path),
    [
      `${CONTENTS}img/logo.png?ref=v1.2`,
      `${TREES}v1.2`,
      `${TREES}${treeSha("img")}`,
    ],
  );
});

test('encoding "none": the bytes come from download_url without a credential, whole and checked', async () => {
  const bytes = binary(1_048_576 + 12_345);
  serveContents(fileAnswer("data/blob.bin", bytes));
  serveRaw(raw, bytes);
  const answer = await edge().call({ repo: REPO, path: "data/blob.bin" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.equal(answer.file!.sha256, sha256(bytes));
  // Contents, the default branch, the root tree, data/'s tree: one token.
  assert.deepEqual(
    api.seen.map(({ path, who, tokenInHeaders }) => ({
      path,
      who,
      tokenInHeaders,
    })),
    [
      `${CONTENTS}data/blob.bin`,
      `/repos/${REPO}`,
      `${TREES}main`,
      `${TREES}${treeSha("data")}`,
    ].map((path) => ({ path, who: "user", tokenInHeaders: true })),
  );
  assert.deepEqual(raw.seen, [
    {
      path: `/${REPO}/main/data/blob.bin?token=${QUERY_TOKEN}`,
      who: "none",
      tokenInHeaders: false,
    },
  ]);
  assertCustody();
});

test("download_url's redirect is followed without a credential too", async () => {
  const bytes = binary(70_000);
  serveContents(fileAnswer("data/moved.bin", bytes));
  raw.answer = () => ({
    status: 302,
    headers: { location: `${RAW2}/blob/moved.bin?token=${QUERY_TOKEN}` },
  });
  serveRaw(raw2, bytes);
  const answer = await edge().call({ repo: REPO, path: "data/moved.bin" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.deepEqual(
    [...raw.seen, ...raw2.seen].map(({ who, tokenInHeaders }) => ({
      who,
      tokenInHeaders,
    })),
    [
      { who: "none", tokenInHeaders: false },
      { who: "none", tokenInHeaders: false },
    ],
  );
  assertCustody();
});

test("a redirect to plain http is refused, nothing fetched there, no URL in the text", async () => {
  serveContents(fileAnswer("data/a.bin", binary(70_000)));
  raw.answer = () => ({
    status: 302,
    headers: {
      location: `http://raw2.download.test/a.bin?token=${QUERY_TOKEN}`,
    },
  });
  const answer = await edge().call({ repo: REPO, path: "data/a.bin" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: DOWNLOAD_FAILED,
  });
  assert.deepEqual(raw2.seen, []);
  assertCustody();
});

test("a raw origin failure answers the fixed text, never its status or URL", async () => {
  serveContents(fileAnswer("data/a.bin", binary(70_000)));
  raw.answer = () => ({ status: 500, body: `oops ${QUERY_TOKEN}` });
  const answer = await edge().call({ repo: REPO, path: "data/a.bin" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: DOWNLOAD_FAILED,
  });
  assertCustody();
});

test.each([
  ["a directory", [{ type: "file", name: "a", path: "dir/a" }]],
  ["a symlink", { type: "symlink", target: "../x", path: "link", size: 4 }],
  [
    "a submodule",
    { type: "submodule", path: "vendor/lib", submodule_git_url: "https://x" },
  ],
])("%s is refused before any byte is fetched", async (_name, body) => {
  serveContents({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await edge().call({ repo: REPO, path: "dir" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: NOT_FILE,
  });
  assert.deepEqual(raw.seen, []);
});

test("a file over the limit is refused with the limit and cap, zero download requests", async () => {
  const bytes = binary(5000);
  serveContents(fileAnswer("big.bin", bytes));
  serveRaw(raw, bytes);
  const answer = await edge().call({
    repo: REPO,
    path: "big.bin",
    maxBytes: 4999,
  });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: tooLarge(4999, GITHUB_DOWNLOAD_MAX_BYTES),
  });
  assert.deepEqual(raw.seen, []);
});

test("maxBytes above the cap is clamped to it", async () => {
  // Declared over 100 MiB: refused at the cap, nothing fetched.
  serveContents(
    fileAnswer("huge.bin", Buffer.from("x"), {
      size: GITHUB_DOWNLOAD_MAX_BYTES + 1,
    }),
  );
  const answer = await edge().call({
    repo: REPO,
    path: "huge.bin",
    maxBytes: 10 ** 12,
  });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: tooLarge(GITHUB_DOWNLOAD_MAX_BYTES, GITHUB_DOWNLOAD_MAX_BYTES),
  });
  assert.deepEqual(raw.seen, []);
});

test.each([
  ["a body longer than size", binary(3000), { size: 2999 }, binary(3000)],
  ["a body shorter than size", binary(3000), {}, binary(2999)],
  [
    "a sha that does not match",
    binary(3000),
    { sha: "0".repeat(40) },
    binary(3000),
  ],
  ["no sha at all", binary(3000), { sha: "" }, binary(3000)],
] as const)(
  "%s: the integrity text, nothing saved",
  async (_name, declared, options, served) => {
    serveContents(fileAnswer("x.bin", declared, options));
    serveRaw(raw, served);
    const answer = await edge().call({ repo: REPO, path: "x.bin" });
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: INTEGRITY,
    });
  },
);

test("a body past the limit is refused, never cut to fit", async () => {
  const declared = binary(2000);
  serveContents(fileAnswer("x.bin", declared));
  serveRaw(raw, binary(500_000));
  const answer = await edge().call({
    repo: REPO,
    path: "x.bin",
    maxBytes: 2000,
  });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: INTEGRITY,
  });
});

test("inline base64 that does not decode to size falls back to download_url", async () => {
  const bytes = binary(3000);
  const contents = fileAnswer("x.bin", bytes, { inline: true });
  const body = JSON.parse(String(contents.body)) as Record<string, unknown>;
  body.content = "AAAA";
  serveContents({ ...contents, body: JSON.stringify(body) });
  serveRaw(raw, bytes);
  const answer = await edge().call({ repo: REPO, path: "x.bin" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (answer.ok) assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.equal(raw.seen.length, 1);
});

test("a Git LFS pointer is saved as the file with lfsPointer true", async () => {
  const pointer = Buffer.from(
    "version https://git-lfs.github.com/spec/v1\noid sha256:" +
      "a".repeat(64) +
      "\nsize 123456789\n",
  );
  serveContents(fileAnswer("assets/video.mp4", pointer, { inline: true }));
  const answer = await edge().call({ repo: REPO, path: "assets/video.mp4" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.equal(JSON.parse(answer.text).lfsPointer, true);
  assert.deepEqual(Buffer.from(answer.file!.bytes), pointer);
});

test("404 answers the not-found text", async () => {
  serveContents(notFound());
  const answer = await edge().call({ repo: REPO, path: "missing.bin" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: NOT_FOUND,
  });
});

// --- F009: a regular Git file, proven by the trees ----------------------------

test("a symlink Contents follows (type file, the target's bytes and sha) is refused: its entry is mode 120000", async () => {
  const target = Buffer.from("the target's text\n");
  serveContents(fileAnswer("docs/link.md", target, { inline: true }), {
    tree: { mode: "120000" },
  });
  const answer = await edge().call({ repo: REPO, path: "docs/link.md" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: NOT_FILE,
  });
  assert.deepEqual(raw.seen, []);
});

test("a symlinked directory on the way is refused", async () => {
  const bytes = Buffer.from("x\n");
  serveContents(fileAnswer("linked/dir/a.txt", bytes, { inline: true }), {
    tree: { dirMode: "120000" },
  });
  const answer = await edge().call({ repo: REPO, path: "linked/dir/a.txt" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: NOT_FILE,
  });
});

test("a submodule answered as type file is refused: by submodule_git_url before any tree, or by its 160000 entry", async () => {
  serveContents(
    json({
      type: "file",
      name: "lib",
      path: "vendor/lib",
      sha: "2".repeat(40),
      size: 0,
      download_url: null,
      submodule_git_url: "https://github.com/acme/lib.git",
    }),
  );
  const first = await edge().call({ repo: REPO, path: "vendor/lib" });
  assert.deepEqual(first, { ok: false, code: "tool_error", message: NOT_FILE });
  assert.deepEqual(
    api.seen.filter((one) => one.path.startsWith(TREES)),
    [],
    "refused on the Contents answer",
  );

  api.seen = [];
  serveContents(
    json({
      type: "file",
      name: "lib",
      path: "vendor/lib",
      sha: "2".repeat(40),
      size: 0,
      download_url: null,
    }),
    { tree: { mode: "160000", type: "commit" } },
  );
  const second = await edge().call({ repo: REPO, path: "vendor/lib" });
  assert.deepEqual(second, {
    ok: false,
    code: "tool_error",
    message: NOT_FILE,
  });
  assert.deepEqual(raw.seen, []);
});

test("an entry sha other than the Contents sha (the branch moved between reads) is an integrity refusal", async () => {
  const bytes = binary(5000);
  serveContents(fileAnswer("a.bin", bytes), { tree: { sha: "3".repeat(40) } });
  serveRaw(raw, bytes);
  const answer = await edge().call({ repo: REPO, path: "a.bin" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: INTEGRITY,
  });
  assert.deepEqual(raw.seen, [], "nothing downloaded");
});

test("a truncated tree without the entry fails closed as not a file", async () => {
  const bytes = binary(5000);
  serveContents(fileAnswer("big/dir/a.bin", bytes), {
    tree: { truncated: true },
  });
  serveRaw(raw, bytes);
  const answer = await edge().call({ repo: REPO, path: "big/dir/a.bin" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: NOT_FILE,
  });
  assert.deepEqual(raw.seen, []);
});

test("a malformed tree answer is the download-failed text", async () => {
  const bytes = Buffer.from("x\n");
  serveContents(fileAnswer("a.txt", bytes, { inline: true }), {
    tree: { malformed: true },
  });
  const answer = await edge().call({ repo: REPO, path: "a.txt" });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: DOWNLOAD_FAILED,
  });
});

test("request counts: a root file at a ref with a slash is Contents and one tree; an executable file is regular", async () => {
  const bytes = Buffer.from("#!/bin/sh\ntrue\n");
  serveContents(fileAnswer("run.sh", bytes, { inline: true }), {
    tree: { mode: "100755" },
  });
  const answer = await edge().call({
    repo: REPO,
    path: "run.sh",
    ref: "feature/x",
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(
    api.seen.map((one) => one.path),
    [`${CONTENTS}run.sh?ref=feature%2Fx`, `${TREES}feature%2Fx`],
  );
});

test("an uncovered private repository goes through the personal access token (R1); the raw origin sees neither token", async () => {
  const bytes = binary(80_000);
  serveContents(fileAnswer("private.bin", bytes), { preflight: 404 });
  serveRaw(raw, bytes);
  const caller = callerOf(VIEW, PAT_RECORD);
  const { call, lines } = edge();
  const answer = await call({ repo: REPO, path: "private.bin" }, caller);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (answer.ok) assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assert.deepEqual(
    api.seen.map(({ path, who }) => `${who} ${path}`),
    [
      `user /repos/${REPO}`,
      `pat ${CONTENTS}private.bin`,
      `pat /repos/${REPO}`,
      `pat ${TREES}main`,
    ],
  );
  assert.deepEqual(
    raw.seen.map(({ who, tokenInHeaders }) => ({ who, tokenInHeaders })),
    [{ who: "none", tokenInHeaders: false }],
  );
  assert.ok(
    lines.includes(
      "github route github_download_file client client-download-1 pat",
    ),
    lines.join("\n"),
  );
  assertCustody();
});

test("a T3 row (connection rejected, token stored): the T3 text and zero requests", async () => {
  serveContents(fileAnswer("x.bin", binary(10)));
  const caller = callerOf({ ok: false, rejected: true }, PAT_RECORD);
  const answer = await edge().call({ repo: REPO, path: "x.bin" }, caller);
  assert.deepEqual(answer, { ok: false, code: "tool_error", message: T3 });
  assert.deepEqual(api.seen, []);
  assert.deepEqual(raw.seen, []);
});

test("input is checked before any credential read or request", async () => {
  for (const args of [
    { repo: REPO, path: "  " },
    { repo: REPO, path: "a".repeat(4097) },
    { repo: REPO, path: "x.bin", ref: "r".repeat(256) },
    { repo: "app", path: "x.bin" },
  ]) {
    const caller = callerOf();
    const answer = await edge().call(args, caller);
    assert.equal(answer.ok, false, JSON.stringify(args).slice(0, 80));
    assert.deepEqual(caller.reads, []);
  }
  assert.deepEqual(api.seen, []);
});

test("/mcp: the projection's keys exactly, a URI without path or query, the bytes whole", async () => {
  const bytes = binary(70_000);
  serveContents(fileAnswer("data/report.bin", bytes));
  serveRaw(raw, bytes);
  const answer = await edge().mcpCall({ repo: REPO, path: "data/report.bin" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  const json = JSON.parse(answer.text) as Record<string, unknown>;
  assert.deepEqual(json, {
    status: "downloaded_file",
    repository: REPO,
    path: "data/report.bin",
    ref: null,
    sha: gitBlobSha(bytes),
    size: bytes.byteLength,
    lfsPointer: false,
  });
  assert.equal(
    answer.file!.uri,
    `pandeck-gateway://github/blob/${gitBlobSha(bytes)}`,
  );
  assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
  assertCustody();
});

test("the file's MIME type: by its name, else text/plain for UTF-8 without a NUL", async () => {
  const pointer = Buffer.from(
    `version https://git-lfs.github.com/spec/v1\noid sha256:${"c".repeat(64)}\nsize 9\n`,
  );
  const cases: [string, Buffer, string][] = [
    ["README.md", Buffer.from("# acme\n"), "text/markdown"],
    ["img/logo.png", binary(64), "image/png"],
    ["src/main.ts", Buffer.from("export const a = 1;\n"), "text/plain"],
    ["Makefile", Buffer.from("all:\n\ttrue\n"), "text/plain"],
    ["data/report.bin", binary(64), "application/octet-stream"],
    [
      "data/latin1.dat",
      Buffer.from([0x63, 0x61, 0x66, 0xe9]),
      "application/octet-stream",
    ],
    ["assets/video.mp4", pointer, "text/plain"],
  ];
  for (const [path, bytes, mimeType] of cases) {
    serveContents(fileAnswer(path, bytes, { inline: true }));
    const answer = await edge().call({ repo: REPO, path });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    if (!answer.ok) return;
    assert.equal(answer.file!.mimeType, mimeType, path);
  }
});

/**
 * F008: `size` bytes of ASCII with a two-byte U+0100 split across the first
 * 64 KiB boundary, then `tail`. The UTF-8 check must see the file in chunks.
 */
function chunkedText(size: number, tail: number[] = []): Buffer {
  const bytes = Buffer.alloc(size, 0x61);
  bytes[65_535] = 0xc4;
  bytes[65_536] = 0x80;
  Buffer.from(tail).copy(bytes, size - tail.length);
  return bytes;
}

test("F008: the UTF-8 check decodes in bounded chunks, never the whole file, with the same types", async () => {
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  try {
    const cases: [string, Buffer, string][] = [
      ["data/whole.dat", chunkedText(200_000), "text/plain"],
      // Invalid UTF-8 after the first chunk, and a sequence cut at the end.
      [
        "data/bad.dat",
        chunkedText(200_000, [0xff, 0x61]),
        "application/octet-stream",
      ],
      [
        "data/cut.dat",
        chunkedText(200_000, [0xc4]),
        "application/octet-stream",
      ],
    ];
    for (const [path, bytes, mimeType] of cases) {
      raw.seen = [];
      serveContents(fileAnswer(path, bytes));
      serveRaw(raw, bytes);
      decode.mockClear();
      const answer = await edge().call({ repo: REPO, path });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      if (!answer.ok) return;
      assert.equal(answer.file!.mimeType, mimeType, path);
      assert.deepEqual(Buffer.from(answer.file!.bytes), bytes);
      const sizes = decode.mock.calls.map(([input]) =>
        input instanceof ArrayBuffer || ArrayBuffer.isView(input)
          ? input.byteLength
          : 0,
      );
      const largest = Math.max(0, ...sizes);
      assert.ok(largest <= 65_536, `${path}: one decode saw ${largest} bytes`);
      assert.ok(sizes.includes(65_536), `${path}: the check ran in chunks`);
    }
  } finally {
    decode.mockRestore();
  }
});

test("/mcp: a small source file classifies as text and a PNG as an image", async () => {
  const source = Buffer.from("export const answer = 42;\n");
  serveContents(fileAnswer("src/answer.ts", source, { inline: true }));
  const text = await edge().mcpCall({ repo: REPO, path: "src/answer.ts" });
  assert.equal(text.ok, true, JSON.stringify(text));
  if (!text.ok) return;
  assert.equal(classifyFile(text.file!.bytes, text.file!.mimeType).as, "text");
  // A PNG signature and an IHDR of 2 x 3 pixels: enough to classify.
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(2, 16);
  png.writeUInt32BE(3, 20);
  serveContents(fileAnswer("img/dot.png", png, { inline: true }));
  const image = await edge().mcpCall({ repo: REPO, path: "img/dot.png" });
  assert.equal(image.ok, true, JSON.stringify(image));
  if (!image.ok) return;
  assert.equal(image.file!.mimeType, "image/png");
  assert.equal(
    classifyFile(image.file!.bytes, image.file!.mimeType).as,
    "image",
  );
});

test("/mcp: the client cap, which the over-limit text names (Task-1714 AC1)", async () => {
  serveContents(
    fileAnswer("big.bin", Buffer.from("x"), {
      size: GITHUB_DOWNLOAD_MAX_BYTES + 1,
    }),
  );
  const answer = await edge().mcpCall({
    repo: REPO,
    path: "big.bin",
    maxBytes: GITHUB_DOWNLOAD_MAX_BYTES,
  });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: tooLarge(GITHUB_DOWNLOAD_MAX_BYTES, GITHUB_DOWNLOAD_MAX_BYTES),
  });
  assert.deepEqual(raw.seen, []);
});

test("/mcp: an 11534337-byte file gets a download address, not a file part (Task-1714 AC1)", async () => {
  const bytes = binary(MCP_FILE_MAX_BYTES + 1);
  serveContents(fileAnswer("data/big.bin", bytes));
  serveRaw(raw, bytes);
  const fileBudget = createFileBudget();
  const transfers = createMcpTransfers({
    store: createUploadStore({ fileBudget }).transfers,
    admits: () => true,
    log: () => {},
  });
  const host = createToolHost(EDGE_TOOLS, {
    log: () => {},
    fileBudget,
    downloads: transfers,
  });
  const outputs: (() => void)[] = [];
  const answer = await host.mcpCall(
    "github_download_file",
    { repo: REPO, path: "data/big.bin" },
    {
      ...callerOf(),
      // The output settles only after the answer, as on `/mcp`.
      onSettled: (fn) => outputs.push(fn),
      transferCaller: {
        userId: "user-1",
        binding: { path: "relay", clientId: "client-1" },
        origin: "https://edge.test:4443",
      },
      onDelivered: () => {},
    },
  );
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.equal(answer.file, undefined);
  const json = JSON.parse(answer.text) as {
    sha: string;
    transport: Record<string, unknown>;
    download: { method: string; expiresInSeconds: number };
  };
  assert.equal(json.sha, gitBlobSha(bytes));
  assert.deepEqual(json.transport, {
    name: "big.bin",
    mimeType: "application/octet-stream",
    size: bytes.byteLength,
    sha256: sha256(bytes),
    deliveredAs: "address",
  });
  assert.equal(json.download.method, "GET");
  assert.equal(json.download.expiresInSeconds, 120);
  assert.equal(transfers.addresses, 1);
  assert.equal(fileBudget.reserved, 2 * 25 * 1024 * 1024 + 2 * 1024 * 1024);
});

test("V6d: the binary note and the edge's github_get_content description name github_download_file", () => {
  assert.equal(
    GITHUB_BINARY_NOTE,
    "Binary file; its contents are not returned here. Download it with github_download_file.",
  );
  const listed = EDGE_TOOLS.find((tool) => tool.name === "github_get_content");
  assert.ok(listed?.description.includes("github_download_file"));
  // The local description is unchanged: it stages binaries itself.
  assert.ok(!GITHUB_GET_CONTENT_DESCRIPTION.includes("github_download_file"));
});
