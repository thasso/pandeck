/**
 * The GitHub fake's git routes (Task-1447 M1), against a real git and raw
 * TLS clients on loopback: receive-pack lands pushes in the per-fake bare
 * repository; every git record carries the raw bytes' sha256 and length with
 * their framing beside the de-chunked body's; the push and read refusals;
 * and the opt-in private-read mode (F008). Run it through
 * `pnpm test:loopback` while developing it.
 *
 * Every credential is one the fake issued in this process, held in memory and
 * handed to git only through its environment; nothing is written to a file
 * or to git config.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { createModelPipeline } from "../relay/modelPipeline.ts";
import {
  FAKE_GITHUB_CODE,
  FAKE_GITHUB_USER,
  startGithubFake,
  type GithubFake,
} from "./githubFake.ts";

let fake: GithubFake;
let dir: string;
let caFile: string;
let runs = 0;

beforeAll(async () => {
  // Keep the pipelined requests in one TLS write. Bun's handed parser needs
  // the relay's gate between messages; the fake still taps before that gate.
  fake = await startGithubFake({ handedPipeline: createModelPipeline });
  dir = mkdtempSync(join(tmpdir(), "github-fake-git-test-"));
  mkdirSync(join(dir, "home"));
  // The fake's CA certificate: public material, no credential.
  caFile = join(dir, "ca.pem");
  writeFileSync(caFile, fake.endpoint.ca);
});

afterEach(() => fake.reset());

afterAll(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const port = (): number => fake.endpoint.connect.port;

/** `https://github.com:<port>/<fullName>.git`, which git reaches on loopback. */
const repoUrl = (fullName: string): string =>
  `https://github.com:${port()}/${fullName}.git`;

/** One request to the fake as `host`, its status, headers and body. */
function call(
  host: "github.com" | "api.github.com",
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((done, fail) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port: port(),
        servername: host,
        ca: fake.endpoint.ca,
        method,
        path,
        agent: false,
        headers: { host, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", fail);
    req.end(options.body);
  });
}

/** A user token the fake issued to its identity, through the code exchange. */
async function userToken(): Promise<string> {
  const answer = await call("github.com", "POST", "/login/oauth/access_token", {
    body: new URLSearchParams({ code: FAKE_GITHUB_CODE }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  return (JSON.parse(answer.body) as { access_token: string }).access_token;
}

/** An installation token minted for `ids` with `permissions`. */
async function mint(
  ids: number[],
  permissions: Record<string, string> = { contents: "read", metadata: "read" },
): Promise<string> {
  const answer = await call(
    "api.github.com",
    "POST",
    "/app/installations/7001/access_tokens",
    {
      body: JSON.stringify({ repository_ids: ids, permissions }),
      headers: { "content-type": "application/json" },
    },
  );
  assert.equal(answer.status, 201);
  return (JSON.parse(answer.body) as { token: string }).token;
}

const basicHeader = (login: string, password: string) => ({
  authorization: `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`,
});

/**
 * git with no user or system config, trusting the fake's CA and resolving
 * github.com to loopback. With `credential`, a helper answers it from the
 * child's environment only.
 */
function git(
  cwd: string,
  args: string[],
  credential?: { login: string; password: string },
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  const helper = credential
    ? [
        "-c",
        "credential.helper=",
        "-c",
        'credential.helper=!f() { test "$1" = get || exit 0; echo "username=$FAKE_GIT_LOGIN"; echo "password=$FAKE_GIT_PASSWORD"; }; f',
      ]
    : [];
  return new Promise((done, fail) => {
    const child = spawn(
      "git",
      [
        "-c",
        `http.sslCAInfo=${caFile}`,
        "-c",
        `http.curloptResolve=github.com:${port()}:127.0.0.1`,
        "-c",
        "protocol.version=2",
        ...helper,
        ...args,
      ],
      {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: join(dir, "home"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Fake",
          GIT_AUTHOR_EMAIL: "fake@example.invalid",
          GIT_COMMITTER_NAME: "Fake",
          GIT_COMMITTER_EMAIL: "fake@example.invalid",
          ...(credential
            ? {
                FAKE_GIT_LOGIN: credential.login,
                FAKE_GIT_PASSWORD: credential.password,
              }
            : {}),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", fail);
    child.on("close", (code) => done({ code, stderr, stdout }));
  });
}

/** A fresh local repository with one commit of `bytes` random bytes. */
async function localRepo(bytes: number): Promise<string> {
  runs += 1;
  const cwd = join(dir, `local-${runs}`);
  mkdirSync(cwd);
  assert.equal((await git(cwd, ["init", "-q", "-b", "main"])).code, 0);
  writeFileSync(join(cwd, "data.bin"), randomBytes(bytes));
  assert.equal((await git(cwd, ["add", "data.bin"])).code, 0);
  assert.equal((await git(cwd, ["commit", "-q", "-m", "data"])).code, 0);
  return cwd;
}

async function head(cwd: string, ref = "HEAD"): Promise<string> {
  const result = await git(cwd, ["rev-parse", ref]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

test("receive-pack: a pusher's chunked push lands in the bare repository; the raw bytes after the head are recorded with their framing", async () => {
  const token = await userToken();
  fake.addRepository("castlabs/fake-repo", 11, [], [FAKE_GITHUB_USER.login]);
  // 3 MiB of incompressible data exceeds git's 1 MiB post buffer: a 4-byte
  // probe with Content-Length, then the pack chunked.
  const cwd = await localRepo(3 * 1024 * 1024);
  const pushed = await git(
    cwd,
    ["push", repoUrl("castlabs/fake-repo"), "HEAD:refs/heads/main"],
    { login: FAKE_GITHUB_USER.login, password: token },
  );
  assert.equal(pushed.code, 0, pushed.stderr);
  assert.equal(
    await head(fake.bareDir("castlabs/fake-repo"), "refs/heads/main"),
    await head(cwd),
  );

  const posts = fake.on("gitReceivePack");
  const chunked = posts.find((one) => one.framing === "chunked");
  const length = posts.find((one) => one.framing === "length");
  assert.ok(chunked && length, posts.map((one) => one.framing).join(","));
  for (const one of [chunked, length]) {
    assert.equal(one.complete, true);
    assert.equal(one.bodySha256, sha256(one.bodyBytes!));
    assert.deepEqual(one.basic, {
      login: FAKE_GITHUB_USER.login,
      password: token,
    });
  }
  // Content-Length framing: the raw bytes are the body.
  assert.equal(length.rawBodyLength, length.bodyBytes!.length);
  assert.equal(length.rawBodySha256, length.bodySha256);
  // Chunked: size lines and CRLFs on top of the 3 MiB pack.
  assert.ok(chunked.bodyBytes!.length > 3 * 1024 * 1024);
  assert.ok(chunked.rawBodyLength! > chunked.bodyBytes!.length);
  assert.notEqual(chunked.rawBodySha256, chunked.bodySha256);
  assert.equal(fake.on("gitInfoRefs").length >= 1, true);
});

test("raw bytes: a hand-framed chunked request (extensions, a split size line, a trailer) and a pipelined Content-Length request each record exactly their wire bytes", async () => {
  const payload = [randomBytes(7), randomBytes(70_000), randomBytes(1)];
  const chunkedBody = Buffer.concat([
    ...payload.flatMap((part, index) => [
      Buffer.from(
        `${part.length.toString(16)}${index === 1 ? ";ext=1" : ""}\r\n`,
      ),
      part,
      Buffer.from("\r\n"),
    ]),
    Buffer.from("0\r\nx-trailer: t\r\n\r\n"),
  ]);
  const plain = randomBytes(5_000);
  const target = "/castlabs/raw-repo.git/git-receive-pack";
  const headOf = (framing: string) =>
    Buffer.from(
      `POST ${target} HTTP/1.1\r\nhost: github.com\r\ncontent-type: application/x-git-receive-pack-request\r\n${framing}\r\n\r\n`,
    );
  const wire = Buffer.concat([
    headOf("transfer-encoding: chunked"),
    chunkedBody,
    headOf(`content-length: ${plain.length}`),
    plain,
  ]);
  const socket = tls.connect({
    host: "127.0.0.1",
    port: port(),
    servername: "github.com",
    ca: fake.endpoint.ca,
  });
  await new Promise<void>((ready, fail) => {
    socket.once("secureConnect", ready);
    socket.once("error", fail);
  });
  // Both requests in pieces that cut through a size line and both heads.
  const cuts = [3, 160, 161, 40_000, wire.length - plain.length - 20];
  let at = 0;
  for (const cut of [...cuts, wire.length]) {
    socket.write(wire.subarray(at, cut));
    at = cut;
    await new Promise((settle) => setImmediate(settle));
  }
  const answered = (): number => fake.on("gitReceivePack").length;
  for (let waited = 0; answered() < 2 && waited < 5_000; waited += 10)
    await new Promise((settle) => setTimeout(settle, 10));
  socket.destroy();

  const [first, second] = fake.on("gitReceivePack");
  assert.ok(first && second);
  assert.equal(first.framing, "chunked");
  assert.equal(first.rawBodySha256, sha256(chunkedBody));
  assert.equal(first.rawBodyLength, chunkedBody.length);
  assert.equal(first.bodySha256, sha256(Buffer.concat(payload)));
  assert.equal(second.framing, "length");
  assert.equal(second.rawBodySha256, sha256(plain));
  assert.equal(second.rawBodyLength, plain.length);
  // No credential: both refused as GitHub refuses them, after recording.
  assert.equal(first.basic, undefined);
});

test("receive-pack refusals: no or a wrong credential 401, a user without push 403, an unknown or uninstalled repository 404", async () => {
  const token = await userToken();
  fake.addRepository("castlabs/fake-repo", 11, [FAKE_GITHUB_USER.login], []);
  fake.addRepository("castlabs/pushable", 12, [], [FAKE_GITHUB_USER.login]);
  fake.repositories.get("castlabs/pushable")!.noApp = true;
  const infoRefs = (fullName: string, headers: Record<string, string> = {}) =>
    call(
      "github.com",
      "GET",
      `/${fullName}.git/info/refs?service=git-receive-pack`,
      { headers },
    );
  const user = basicHeader(FAKE_GITHUB_USER.login, token);
  const none = await infoRefs("castlabs/fake-repo");
  assert.equal(none.status, 401);
  assert.match(String(none.headers["www-authenticate"]), /^Basic /);
  assert.equal(
    (
      await infoRefs(
        "castlabs/fake-repo",
        basicHeader(FAKE_GITHUB_USER.login, `${token}x`),
      )
    ).status,
    401,
  );
  assert.equal(
    (await infoRefs("castlabs/fake-repo", basicHeader("someone", token)))
      .status,
    401,
  );
  assert.equal((await infoRefs("castlabs/fake-repo", user)).status, 403);
  assert.equal((await infoRefs("castlabs/pushable", user)).status, 404);
  assert.equal((await infoRefs("castlabs/unknown", user)).status, 404);
  fake.revokeAccess(token);
  assert.equal((await infoRefs("castlabs/fake-repo", user)).status, 401);
});

test("reads: public by default (none, a live user or installation token); F008 private reads take only a live scoped read installation token", async () => {
  const token = await userToken();
  fake.addRepository("castlabs/fake-repo", 11, [FAKE_GITHUB_USER.login], []);
  fake.addRepository("castlabs/other", 12, [FAKE_GITHUB_USER.login], []);
  const scoped = await mint([11]);
  const otherRepo = await mint([12]);
  const writeScoped = await mint([11], { contents: "write", metadata: "read" });
  const extra = await mint([11], {
    contents: "read",
    metadata: "read",
    workflows: "read",
  });
  const advertise = (headers: Record<string, string> = {}) =>
    call(
      "github.com",
      "GET",
      "/castlabs/fake-repo.git/info/refs?service=git-upload-pack",
      { headers },
    );
  const ok = (answer: { status: number; headers: object }) => {
    assert.equal(answer.status, 200);
    assert.equal(
      (answer.headers as Record<string, string>)["content-type"],
      "application/x-git-upload-pack-advertisement",
    );
  };

  // Public: no credential, a user token, any live installation token.
  ok(await advertise());
  ok(await advertise(basicHeader(FAKE_GITHUB_USER.login, token)));
  ok(await advertise(basicHeader("x-access-token", otherRepo)));
  assert.equal(
    (await advertise(basicHeader("x-access-token", `${scoped}x`))).status,
    401,
  );

  // Private (F008).
  fake.privateReads = true;
  assert.equal((await advertise()).status, 401);
  for (const password of [token, otherRepo, writeScoped, extra, `${scoped}x`])
    assert.equal(
      (await advertise(basicHeader("x-access-token", password))).status,
      401,
    );
  ok(await advertise(basicHeader("x-access-token", scoped)));
  // Real git reads with it, and fails without it.
  const cwd = join(dir, "home");
  const listed = await git(cwd, ["ls-remote", repoUrl("castlabs/fake-repo")], {
    login: "x-access-token",
    password: scoped,
  });
  assert.equal(listed.code, 0, listed.stderr);
  const refused = await git(cwd, ["ls-remote", repoUrl("castlabs/fake-repo")]);
  assert.notEqual(refused.code, 0);
  // A revoked installation token is refused from then on.
  assert.equal(
    (
      await call("api.github.com", "DELETE", "/installation/token", {
        headers: { authorization: `Bearer ${scoped}` },
      })
    ).status,
    204,
  );
  assert.equal(
    (await advertise(basicHeader("x-access-token", scoped))).status,
    401,
  );
  // reset() turns the mode off again.
  fake.reset();
  assert.equal(fake.privateReads, false);
});
