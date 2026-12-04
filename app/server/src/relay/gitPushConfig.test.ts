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
  cwd = repo,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      args,
      {
        cwd,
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

// --- Task-1567 V8 (F3, O7): the combined block with the namespace lines -----

/** The user's lower-case GitHub login in the namespace block. */
const LOGIN = "me";

/**
 * Task-1567 §6 on top of the blocks above, in its own global file and
 * repository: the namespace `insteadOf` lines for `LOGIN`, which rewrite
 * fetch and push.
 */
async function namespaceGit() {
  const global = join(dir, "global-namespace");
  const cwd = mkdtempSync(join(dir, "repo-namespace-"));
  const route = `http://127.0.0.1:${port}/github-git/`;
  writeFileSync(
    global,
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
      `[url "${route}castlabs/"]`,
      "\tpushInsteadOf = https://github.com/castlabs/",
      "\tpushInsteadOf = git@github.com:castlabs/",
      "\tpushInsteadOf = ssh://git@github.com/castlabs/",
      `[url "${route}${LOGIN}/"]`,
      `\tinsteadOf = https://github.com/${LOGIN}/`,
      `\tinsteadOf = git@github.com:${LOGIN}/`,
      `\tinsteadOf = ssh://git@github.com/${LOGIN}/`,
      "",
    ].join("\n"),
  );
  const env = { GIT_CONFIG_GLOBAL: global };
  const git = async (...args: string[]) => {
    const result = await run(args, env, cwd);
    assert.equal(result.code, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "test@example.org");
  await git("config", "user.name", "Test");
  await git("commit", "-q", "--allow-empty", "-m", "one");
  return {
    route,
    git,
    run: (args: string[], extra: NodeJS.ProcessEnv = {}) =>
      run(args, { ...env, ...extra }, cwd),
  };
}

test("V8: the namespace block moves the user's https, scp and ssh remotes onto the route for fetch and push; a neighbour login, another casing and castlabs fetches stay", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const ns = await namespaceGit();
  const mine = `${ns.route}${LOGIN}/`;
  const castlabs = `${ns.route}castlabs/`;
  const remotes: [string, string, string, string][] = [
    // name, url, push URL, fetch URL
    [
      "me-https",
      `https://github.com/${LOGIN}/r.git`,
      `${mine}r.git`,
      `${mine}r.git`,
    ],
    // Longer than Task-1451's `git@github.com:` read rewrite, so it wins.
    ["me-scp", `git@github.com:${LOGIN}/r.git`, `${mine}r.git`, `${mine}r.git`],
    ["me-ssh", `ssh://git@github.com/${LOGIN}/r`, `${mine}r`, `${mine}r`],
    // The prefix ends in `/`: a login that only starts with `me` stays.
    [
      "neighbour-https",
      `https://github.com/${LOGIN}-other/r.git`,
      `https://github.com/${LOGIN}-other/r.git`,
      `https://github.com/${LOGIN}-other/r.git`,
    ],
    [
      "neighbour-scp",
      `git@github.com:${LOGIN}-other/r.git`,
      `https://github.com/${LOGIN}-other/r.git`,
      `https://github.com/${LOGIN}-other/r.git`,
    ],
    [
      "neighbour-ssh",
      `ssh://git@github.com/${LOGIN}-other/r.git`,
      `ssh://git@github.com/${LOGIN}-other/r.git`,
      `ssh://git@github.com/${LOGIN}-other/r.git`,
    ],
    // Only GitHub's lower-case login, byte for byte.
    [
      "cased",
      "https://github.com/Me/r.git",
      "https://github.com/Me/r.git",
      "https://github.com/Me/r.git",
    ],
    [
      "cased-scp",
      "git@github.com:Me/r.git",
      "https://github.com/Me/r.git",
      "https://github.com/Me/r.git",
    ],
    // castlabs: fetch stays direct, push goes to the route, as today.
    [
      "castlabs-https",
      "https://github.com/castlabs/r.git",
      `${castlabs}r.git`,
      "https://github.com/castlabs/r.git",
    ],
    [
      "castlabs-scp",
      "git@github.com:castlabs/r.git",
      `${castlabs}r.git`,
      "https://github.com/castlabs/r.git",
    ],
    [
      "castlabs-ssh",
      "ssh://git@github.com/castlabs/r",
      `${castlabs}r`,
      "ssh://git@github.com/castlabs/r",
    ],
  ];
  for (const [name, url] of remotes) await ns.git("remote", "add", name, url);
  for (const [name, , push, fetch] of remotes) {
    assert.equal(await ns.git("remote", "get-url", "--push", name), push, name);
    assert.equal(await ns.git("remote", "get-url", name), fetch, name);
  }
});

test("V8 (F3): per-repository selection is an explicit route URL, never a prefix rule: castlabs/foo on the route verbatim, its neighbour castlabs/foo-bar fetches direct", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const ns = await namespaceGit();
  const explicit = `${ns.route}castlabs/foo.git`;
  await ns.git("remote", "add", "foo", explicit);
  await ns.git(
    "remote",
    "add",
    "foo-bar",
    "https://github.com/castlabs/foo-bar.git",
  );
  assert.equal(await ns.git("remote", "get-url", "foo"), explicit);
  assert.equal(await ns.git("remote", "get-url", "--push", "foo"), explicit);
  assert.equal(
    await ns.git("remote", "get-url", "foo-bar"),
    "https://github.com/castlabs/foo-bar.git",
  );
  assert.equal(
    await ns.git("remote", "get-url", "--push", "foo-bar"),
    `${ns.route}castlabs/foo-bar.git`,
  );
  // The explicit remote's fetch reaches the relay's listener as upload-pack;
  // the neighbour's fetch never does (https is not allowed here).
  seen.length = 0;
  const fetched = await ns.run(["ls-remote", "foo"], {
    GIT_ALLOW_PROTOCOL: "http",
  });
  assert.notEqual(fetched.code, 0);
  assert.deepEqual(seen, [
    {
      method: "GET",
      url: "/github-git/castlabs/foo.git/info/refs?service=git-upload-pack",
    },
  ]);
  seen.length = 0;
  const neighbour = await ns.run(["ls-remote", "foo-bar"], {
    GIT_ALLOW_PROTOCOL: "http",
  });
  assert.notEqual(neighbour.code, 0);
  assert.deepEqual(seen, []);
});

test("V8: a namespace fetch reaches the relay's listener as upload-pack, its push as receive-pack", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const ns = await namespaceGit();
  for (const [args, url] of [
    [
      ["ls-remote", `git@github.com:${LOGIN}/r.git`],
      `/github-git/${LOGIN}/r.git/info/refs?service=git-upload-pack`,
    ],
    [
      [
        "push",
        "--dry-run",
        `https://github.com/${LOGIN}/r.git`,
        "HEAD:refs/heads/t1",
      ],
      `/github-git/${LOGIN}/r.git/info/refs?service=git-receive-pack`,
    ],
  ] as const) {
    seen.length = 0;
    const result = await ns.run([...args], { GIT_ALLOW_PROTOCOL: "http" });
    assert.notEqual(result.code, 0);
    assert.deepEqual(seen, [{ method: "GET", url }]);
    assert.match(result.stderr, /remote: Pandeck gateway: stand-in/);
  }
});

test("V8 (O7): an explicit pushurl outside the namespace is kept; one under https://github.com/<login>/ is rewritten by insteadOf", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  const ns = await namespaceGit();
  await ns.git("remote", "add", "outside", `https://github.com/${LOGIN}/r.git`);
  await ns.git(
    "remote",
    "set-url",
    "--push",
    "outside",
    "https://github.com/other/r.git",
  );
  assert.equal(
    await ns.git("remote", "get-url", "--push", "outside"),
    "https://github.com/other/r.git",
  );
  assert.equal(
    await ns.git("remote", "get-url", "outside"),
    `${ns.route}${LOGIN}/r.git`,
  );
  await ns.git("remote", "add", "inside", "https://github.com/other/r.git");
  await ns.git(
    "remote",
    "set-url",
    "--push",
    "inside",
    `https://github.com/${LOGIN}/r2.git`,
  );
  assert.equal(
    await ns.git("remote", "get-url", "--push", "inside"),
    `${ns.route}${LOGIN}/r2.git`,
  );
});

test("V6(1) skew: an old route that refuses upload-pack gives git its fixed 403 line; git sends no POST", async (ctx) => {
  if (skipReason) return ctx.skip(skipReason);
  // The route before Task-1567 refused every upload-pack target with this
  // fixed text (`gitPush.ts` "not-push" at 4639178a).
  const text =
    "Pandeck gateway: This route serves git push to github.com only.\n";
  const old = http.createServer((req, res) => {
    oldSeen.push({ method: req.method ?? "", url: req.url ?? "" });
    req.resume();
    res.writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
      connection: "close",
    });
    res.end(text);
  });
  const oldSeen: { method: string; url: string }[] = [];
  await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
  try {
    const oldPort = (old.address() as { port: number }).port;
    const result = await run(
      ["ls-remote", `http://127.0.0.1:${oldPort}/github-git/me/r.git`],
      { GIT_ALLOW_PROTOCOL: "http" },
    );
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      /remote: Pandeck gateway: This route serves git push to github\.com only\./,
    );
    assert.match(result.stderr, /403/);
    assert.deepEqual(oldSeen, [
      {
        method: "GET",
        url: "/github-git/me/r.git/info/refs?service=git-upload-pack",
      },
    ]);
  } finally {
    await new Promise<void>((resolve) => old.close(() => resolve()));
  }
});
