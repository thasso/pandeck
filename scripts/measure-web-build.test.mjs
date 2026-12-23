import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

const SCRIPT = fileURLToPath(
  new URL("./measure-web-build.mjs", import.meta.url),
);

const raw = (bodies) => bodies.reduce((sum, body) => sum + body.length, 0);
const gzip = (bodies) => raw(bodies.map((body) => gzipSync(body)));

test("measures logical assets once and reports precompressed sidecars separately", (t) => {
  const dist = mkdtempSync(join(tmpdir(), "measure web #-"));
  t.after(() => rmSync(dist, { recursive: true, force: true }));

  const app = "assets/app-A1_bCD-3.js";
  const tiny = "assets/tiny-tiny1234.js";
  const theme = "assets/theme-theme123.css";
  const print = "assets/print-print123.css";
  const js = {
    [app]: Buffer.from('console.log("app");\n'.repeat(12)),
    [tiny]: Buffer.from("0;"),
  };
  const css = {
    [theme]: Buffer.from("body { color: red; }\n".repeat(8)),
    [print]: Buffer.from("body { color: black; }\n".repeat(8)),
  };
  const html = Buffer.from("<!doctype html>");
  const assets = {
    ...js,
    ...css,
    "index.html": html,
    "manual-ABCDEFGH.js.gz": gzipSync("downloadable JavaScript"),
    "assets/nested/download-ABCDEFGH.css.br":
      brotliCompressSync("downloadable CSS"),
  };
  const sidecars = {
    [`${app}.br`]: brotliCompressSync(js[app]),
    [`${app}.gz`]: gzipSync(js[app]),
    [`${theme}.br`]: brotliCompressSync(css[theme]),
    [`${print}.gz`]: gzipSync(css[print]),
  };
  for (const [name, body] of Object.entries({ ...assets, ...sidecars })) {
    const path = join(dist, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }

  const output = execFileSync(process.execPath, [SCRIPT, dist], {
    encoding: "utf8",
  });
  const originals = Object.values(assets);
  assert.match(
    output,
    new RegExp(`^Total files:\\s+${originals.length}$`, "m"),
  );
  assert.match(output, /^Logical assets \(gzip sizes are estimates\)$/m);
  assert.match(output, new RegExp(`^Total raw:\\s+${raw(originals)} B$`, "m"));
  assert.match(
    output,
    new RegExp(`^Total gzip:\\s+${gzip(originals)} B$`, "m"),
  );
  const jsBodies = Object.values(js);
  const cssBodies = Object.values(css);
  assert.ok(
    output.includes(`${raw(jsBodies)} B / ${gzip(jsBodies)} B across 2 chunks`),
  );
  assert.ok(
    output.includes(
      `${raw(cssBodies)} B / ${gzip(cssBodies)} B across 2 files`,
    ),
  );
  assert.match(
    output,
    new RegExp(
      `^HTML raw / gzip:\\s+${html.length} B / ${gzip([html])} B$`,
      "m",
    ),
  );
  assert.ok(
    output.includes(
      `Precompressed sidecars on disk: 4 files, ${raw(Object.values(sidecars))} B additional`,
    ),
  );

  const [, largest, cache] = output.split(
    /Largest JS chunks\n-+\n|Production cache policy check\n-+\n/,
  );
  const paths = (section) =>
    section
      .trim()
      .split("\n")
      .map((line) => line.split(/\s+/).at(-1));
  assert.deepEqual(paths(largest), [app, tiny]);
  assert.deepEqual(paths(cache).sort(), Object.keys(assets).sort());
});
