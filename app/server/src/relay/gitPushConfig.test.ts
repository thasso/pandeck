/**
 * V6 (Task-1447 plan v02 §6): the documented push config on the real git,
 * read only from the test's own system and global files. Nothing leaves the
 * machine: no remote is fetched, and the one push goes to a loopback
 * stand-in for the relay's listener with `GIT_ALLOW_PROTOCOL=http`, so a URL
 * that missed its rewrite fails instead of reaching github.com.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";

let dir: string;
let repo: string;
let relay: http.Server;
let port = 0;
let skipReason: string | undefined;
const seen: { method: string; url: string }[] = [];

function run(
  args: string[],
  extra: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      args,
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          HOME: join(dir, "home"),
          XDG_CONFIG_HOME: join(dir, "xdg"),
          GIT_CONFIG_SYSTEM: join(dir, "system"),
          GIT_CONFIG_GLOBAL: join(dir, "global"),
          GIT_TERMINAL_PROMPT: "0",
          ...extra,
        },
      },
      (err, stdout, stderr) =>
        done({
          code: err ? Number((err as { code?: unknown }).code ?? 1) : 0,
          stdout,
          stderr,
        }),
    );
  });
}

async function git(...args: string[]): Promise<string> {
  const result = await run(args);
  assert.equal(result.code, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A helper that is never asked here: no request in these tests gets a 401. */
function quietHelper(name: string): string {
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\necho "quit=1"\n');
  chmodSync(file, 0o755);
  return file;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "relay-push-config-"));
  repo = join(dir, "repo");
  for (const sub of ["home", "xdg", "repo"]) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, "system"), "");
  relay = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    req.resume();
    const text = "Pandeck gateway: stand-in\n";
    res.writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  port = (relay.address() as { port: number }).port;
  // PR3's read block, Task-1451's read rewrite for SSH-form remotes, then
  // §6's push blocks, as the docs place them.
  writeFileSync(
    join(dir, "global"),
    [
      '[credential "https://github.com"]',
      "\thelper =",
      `\thelper = "!${quietHelper("read-helper")}"`,
      "\tuseHttpPath = true",
      '[url "https://github.com/"]',
      "\tinsteadOf = git@github.com:",
      `[credential "http://127.0.0.1:${port}"]`,
      "\thelper =",
      `\thelper = "!${quietHelper("push-helper")}"`,
      "\tuseHttpPath = true",
      `[url "http://127.0.0.1:${port}/github-git/castlabs/"]`,
      "\tpushInsteadOf = https://github.com/castlabs/",
      "\tpushInsteadOf = git@github.com:castlabs/",
      "\tpushInsteadOf = ssh://git@github.com/castlabs/",
      "",
    ].join("\n"),
  );
  try {
    const { stdout } = await run(["--version"]);
    const [, major, minor] = /(\d+)\.(\d+)/.exec(stdout) ?? [];
    if (Number(major) < 2 || (Number(major) === 2 && Number(minor) < 32))
      skipReason = `git too old: ${stdout.trim()}`;
  } catch {
    skipReason = "git is not installed";
  }
  if (skipReason) return;
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "test@example.org");
  await git("config", "user.name", "Test");
  await git("commit", "-q", "--allow-empty", "-m", "one");
});

afterAll(async () => {
  await new Promise<void>((resolve) => relay.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

test("V6: the three castlabs forms push to the route, fetch keeps https; other owners, other casing and an explicit pushurl stay", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const route = `http://127.0.0.1:${port}/github-git/castlabs/`;
  const remotes: [string, string, string, string][] = [
    // name, url, push URL, fetch URL
    [
      "https",
      "https://github.com/castlabs/r.git",
      `${route}r.git`,
      "https://github.com/castlabs/r.git",
    ],
    [
      "scp",
      "git@github.com:castlabs/r.git",
      `${route}r.git`,
      "https://github.com/castlabs/r.git",
    ],
    [
      "ssh",
      "ssh://git@github.com/castlabs/r",
      `${route}r`,
      "ssh://git@github.com/castlabs/r",
    ],
    [
      "other-https",
      "https://github.com/other/r.git",
      "https://github.com/other/r.git",
      "https://github.com/other/r.git",
    ],
    [
      "other-ssh",
      "ssh://git@github.com/other/r.git",
      "ssh://git@github.com/other/r.git",
      "ssh://git@github.com/other/r.git",
    ],
    [
      "cased",
      "https://github.com/Castlabs/r.git",
      "https://github.com/Castlabs/r.git",
      "https://github.com/Castlabs/r.git",
    ],
    [
      "cased-scp",
      "git@github.com:Castlabs/r.git",
      // Task-1451's read rewrite applies to pushes too where no
      // pushInsteadOf matches: https, but never the route.
      "https://github.com/Castlabs/r.git",
      "https://github.com/Castlabs/r.git",
    ],
  ];
  for (const [name, url] of remotes) await git("remote", "add", name, url);
  for (const [name, , push, fetch] of remotes) {
    assert.equal(await git("remote", "get-url", "--push", name), push, name);
    assert.equal(await git("remote", "get-url", name), fetch, name);
  }
  // An explicit pushurl is outside the route, even a castlabs one.
  await git("remote", "add", "pinned", "https://github.com/castlabs/r.git");
  await git(
    "remote",
    "set-url",
    "--push",
    "pinned",
    "https://github.com/castlabs/r.git",
  );
  assert.equal(
    await git("remote", "get-url", "--push", "pinned"),
    "https://github.com/castlabs/r.git",
  );
});

test("V6: an SSH-form non-castlabs remote pushes over https through the read rewrite, never the route", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  await git("remote", "add", "other-scp", "git@github.com:other/r.git");
  const push = await git("remote", "get-url", "--push", "other-scp");
  assert.ok(!push.startsWith(`http://127.0.0.1:${port}/`), push);
  assert.equal(push, "https://github.com/other/r.git");
});

test("V6: a command-line castlabs URL is rewritten too: the relay's listener sees the push", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  seen.length = 0;
  const result = await run(
    [
      "push",
      "--dry-run",
      "https://github.com/castlabs/r.git",
      "HEAD:refs/heads/t1",
    ],
    { GIT_ALLOW_PROTOCOL: "http" },
  );
  assert.notEqual(result.code, 0);
  assert.deepEqual(seen, [
    {
      method: "GET",
      url: "/github-git/castlabs/r.git/info/refs?service=git-receive-pack",
    },
  ]);
  // git shows the route's text/plain refusal as a remote line.
  assert.match(result.stderr, /remote: Pandeck gateway: stand-in/);
});

test("V6: both credential blocks' helper lines come last, from the global file", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const lines = (
    await git(
      "config",
      "--show-origin",
      "--get-regexp",
      "^credential\\..*helper$",
    )
  ).split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines)
    assert.ok(line.startsWith(`file:${join(dir, "global")}\t`), line);
  assert.match(lines[0]!, /credential\.https:\/\/github\.com\.helper $/);
  assert.match(lines[1]!, /read-helper$/);
  assert.match(
    lines[2]!,
    new RegExp(`credential\\.http://127\\.0\\.0\\.1:${port}\\.helper $`),
  );
  assert.match(lines[3]!, /push-helper$/);
});
