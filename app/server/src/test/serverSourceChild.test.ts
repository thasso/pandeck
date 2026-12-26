import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { serverSourceArgs, serverSourceEnv } from "./serverSourceChild.ts";

test("a real server source child uses the expected SQLite constructor and transaction flag", () => {
  const dir = mkdtempSync(join(tmpdir(), "source-child-"));
  const home = join(dir, "home");
  const data = join(dir, "data");
  const config = join(dir, "app.json");
  const tsx = fileURLToPath(
    new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url),
  );
  try {
    mkdirSync(home);
    writeFileSync(config, JSON.stringify({ dataDir: data }));
    writeFileSync(
      join(dir, ".env"),
      "SOURCE_CHILD_DOTENV_SENTINEL=unexpected\n",
    );
    const script = `
      import assert from "node:assert/strict";
      assert.deepEqual(process.argv.slice(1), ["seed", "phase argument"]);
      assert.equal(process.env.SOURCE_CHILD_DOTENV_SENTINEL, undefined);
      assert.equal(process.env.HOME, ${JSON.stringify(home)});
      assert.equal(process.env.TMPDIR, ${JSON.stringify(dir)});
      const native = await import("node:sqlite");
      const expected = process.versions.bun
        ? await import(${JSON.stringify(new URL("../../../../scripts/bun-shims/node-sqlite.mjs", import.meta.url).href)})
        : native;
      const { getDb, closeDb } = await import(${JSON.stringify(new URL("../db/index.ts", import.meta.url).href)});
      const db = getDb();
      try {
        assert.ok(db instanceof expected.DatabaseSync, "server database constructor");
        assert.equal(db instanceof native.DatabaseSync, !process.versions.bun);
        assert.ok(db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n > 0);
        assert.equal(db.isTransaction, false);
        db.exec("BEGIN IMMEDIATE");
        assert.equal(db.isTransaction, true);
        db.exec("ROLLBACK");
        assert.equal(db.isTransaction, false);
      } finally {
        closeDb();
      }
      console.log("server SQLite verified");
    `;
    const stdout = execFileSync(
      process.execPath,
      serverSourceArgs(
        tsx,
        "--input-type=module",
        "-e",
        script,
        "seed",
        "phase argument",
      ),
      {
        cwd: dir,
        encoding: "utf8",
        env: serverSourceEnv({
          PATH: process.env.PATH ?? "",
          HOME: home,
          TMPDIR: dir,
          DATA_DIR: data,
          ASSISTANT_CWD: dir,
          ASSISTANT_CONFIG: config,
        }),
        timeout: 15_000,
      },
    );
    assert.match(stdout, /^server SQLite verified$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
