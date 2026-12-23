import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gzipSync,
  gunzipSync,
} from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveWebStatic } from "./webStatic.ts";

const SHELL = '<script>window.__TOKEN__ = "%ASSISTANT_TOKEN%";</script>';
const SERVED_SHELL = '<script>window.__TOKEN__ = "tok-123";</script>';
const SERVICE_WORKER = 'self.addEventListener("fetch", () => {});';
const SCRIPT_URL = "/assets/index-A0bC_d-E.js";
const STYLE_URL = "/assets/style-abcdefgh.css";
const TINY_URL = "/assets/tiny-12345678.js";
const SCRIPT = Buffer.from('console.log("Built SPA module");\n'.repeat(32));
const STYLE = Buffer.from(".test { color: red; }\n".repeat(32));
const BR_SCRIPT = brotliCompressSync(SCRIPT);
const GZ_SCRIPT = gzipSync(SCRIPT);
const GZ_STYLE = gzipSync(STYLE);
/** Placed BESIDE the dist root: no request may ever answer with it. */
const SENTINEL = "outside-the-dist-root";

let server: Server;
let rawServer: Server;
let base: string;
let serverPort: number;
let rawPort: number;
let root: string;

async function listen(
  toPathname: (url: string) => string,
  webDist: string,
): Promise<Server> {
  const listening = createServer((req, res) => {
    void serveWebStatic(toPathname(req.url ?? "/"), res, {
      webDist,
      authToken: "tok-123",
      acceptEncoding: req.headers["accept-encoding"],
    });
  });
  await new Promise<void>((resolve) =>
    listening.listen(0, "127.0.0.1", resolve),
  );
  return listening;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "pa-web-static-"));
  const webDist = join(root, "dist");
  mkdirSync(join(webDist, "assets"), { recursive: true });
  writeFileSync(join(root, "secret.txt"), SENTINEL);
  writeFileSync(join(webDist, "index.html"), SHELL);
  writeFileSync(join(webDist, "sw.js"), SERVICE_WORKER);
  writeFileSync(join(webDist, "manifest.webmanifest"), "{}");
  writeFileSync(join(webDist, SCRIPT_URL), SCRIPT);
  writeFileSync(join(webDist, `${SCRIPT_URL}.br`), BR_SCRIPT);
  writeFileSync(join(webDist, `${SCRIPT_URL}.gz`), GZ_SCRIPT);
  writeFileSync(join(webDist, STYLE_URL), STYLE);
  writeFileSync(join(webDist, `${STYLE_URL}.gz`), GZ_STYLE);
  writeFileSync(join(webDist, TINY_URL), ";");
  writeFileSync(join(webDist, "assets", "orphan-abcdefgh.js.br"), BR_SCRIPT);
  writeFileSync(join(webDist, "assets", "plain.css"), STYLE);
  writeFileSync(join(webDist, "assets", "plain.css.gz"), GZ_STYLE);
  writeFileSync(join(webDist, "sw.js.br"), brotliCompressSync(SERVICE_WORKER));
  // The production front end: `index.ts` hands over the parsed URL pathname.
  server = await listen(
    (url) => new URL(url, "http://localhost").pathname,
    webDist,
  );
  serverPort = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${serverPort}`;
  // The module alone, given the unparsed request path, must confine too.
  rawServer = await listen((url) => url.split("?")[0] ?? "/", webDist);
  rawPort = (rawServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await Promise.all(
    [server, rawServer].map(
      (listening) => new Promise((resolve) => listening.close(resolve)),
    ),
  );
  rmSync(root, { force: true, recursive: true });
});

/** Send `path` byte for byte and do not automatically decode the response. */
function rawGet(
  port: number,
  path: string,
  acceptEncoding?: string,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        headers:
          acceptEncoding === undefined
            ? {}
            : { "Accept-Encoding": acceptEncoding },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function expectShell(path: string): Promise<void> {
  const res = await fetch(`${base}${path}`);
  expect(res.status, path).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(await res.text()).toBe(SERVED_SHELL);
}

async function expectNotFound(path: string): Promise<void> {
  const res = await fetch(`${base}${path}`);
  expect(res.status, path).toBe(404);
  expect(await res.text()).toBe("Not found");
}

describe("serveWebStatic", () => {
  it("answers a direct load of a document route ending in an extension with the shell", async () => {
    await expectShell("/files/tmp/notes/plan.md");
    await expectShell("/artifacts/session-1/out/chart.png");
    await expectShell("/knowledge/~file/projects/data.json");
    await expectShell("/knowledge/entry.v2");
    await expectShell("/tasks/abc.def");
  });

  it("answers encoded names in a client route with the shell", async () => {
    await expectShell("/files/tmp/my%20notes/%C3%BCber.md");
    await expectShell("/artifacts/s%201/%E2%9C%93%20chart.png");
    await expectShell("/knowledge/~file/%E6%97%A5%E6%9C%AC/notes%2Bplan.json");
  });

  it("keeps the extensionless history fallback", async () => {
    await expectShell("/");
    await expectShell("/tasks");
    await expectShell("/sessions/abc");
  });

  it("serves the shell itself and the service worker byte for byte", async () => {
    await expectShell("/index.html");
    const worker = await fetch(`${base}/sw.js`);
    expect(worker.status).toBe(200);
    expect(worker.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(worker.headers.get("cache-control")).toBe("no-cache");
    expect(await worker.text()).toBe(SERVICE_WORKER);
  });

  it("serves real files from the build", async () => {
    const asset = await fetch(`${base}${SCRIPT_URL}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    const manifest = await fetch(`${base}/manifest.webmanifest`);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
  });

  it.each([
    [undefined, undefined],
    ["", undefined],
    ["zstd", undefined],
    ["gzip", "gzip"],
    ["gzip, br", "br"],
    ["GZIP; Q=0.8, BR;q=0.2", "gzip"],
    ["br;q=0.001", "br"],
    ["br;q=0, *;q=0.9", "gzip"],
    ["gzip;q=0, *", "br"],
    ["br;q=0, br;q=1, *", "gzip"],
    ["br;q=garbage, gzip;q=1.1", undefined],
    ["identity, br;q=0.8", undefined],
    ["identity;q=0.1, br;q=0.8", "br"],
    ["identity;q=0, gzip", "gzip"],
    ["*;q=0, br;q=0.1", "br"],
    ["*;q=0, identity", undefined],
  ])(
    "answers Accept-Encoding %j with %s or identity if unset",
    async (header, expectedEncoding) => {
      const res = await rawGet(serverPort, SCRIPT_URL, header);
      const bytes =
        expectedEncoding === "br"
          ? BR_SCRIPT
          : expectedEncoding === "gzip"
            ? GZ_SCRIPT
            : SCRIPT;
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBe(expectedEncoding);
      expect(res.headers["content-length"]).toBe(String(bytes.length));
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-type"]).toBe(
        "text/javascript; charset=utf-8",
      );
      expect(res.headers["cache-control"]).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(res.body).toEqual(bytes);
      const decoded =
        expectedEncoding === "br"
          ? brotliDecompressSync(res.body)
          : expectedEncoding === "gzip"
            ? gunzipSync(res.body)
            : res.body;
      expect(decoded).toEqual(SCRIPT);
    },
  );

  it("tries the next acceptable coding when a sidecar is missing", async () => {
    const res = await rawGet(serverPort, STYLE_URL, "br, gzip;q=0.4");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.body).toEqual(GZ_STYLE);
    expect(gunzipSync(res.body)).toEqual(STYLE);
  });

  it("falls back to the original when no acceptable sidecar exists", async () => {
    for (const [path, original] of [
      [STYLE_URL, STYLE],
      [TINY_URL, Buffer.from(";")],
    ] as const) {
      const res = await rawGet(serverPort, path, "br");
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.body).toEqual(original);
    }
  });

  it.each([
    [SCRIPT_URL, "*;q=0"],
    [SCRIPT_URL, "br;q=0, gzip;q=0, identity;q=0"],
    [STYLE_URL, "br, identity;q=0"],
  ])(
    "returns 406 for %s when %s rules out all available representations",
    async (path, header) => {
      const res = await rawGet(serverPort, path, header);
      expect(res.status).toBe(406);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-encoding"]).toBeUndefined();
    },
  );

  it("does not negotiate the shell, worker or non-fingerprinted assets", async () => {
    for (const [path, original] of [
      ["/", SERVED_SHELL],
      ["/files/tmp/style.css", SERVED_SHELL],
      ["/sw.js", SERVICE_WORKER],
      ["/manifest.webmanifest", "{}"],
      ["/assets/plain.css", STYLE.toString("utf8")],
    ] as const) {
      const res = await rawGet(serverPort, path, "br, gzip, identity;q=0");
      expect(res.status, path).toBe(200);
      expect(res.headers["content-encoding"], path).toBeUndefined();
      expect(res.headers.vary, path).toBeUndefined();
      expect(res.body.toString("utf8"), path).toBe(original);
    }
  });

  it("keeps sidecars off public URLs and doesn't serve them without an original", async () => {
    for (const path of [
      `${SCRIPT_URL}.br`,
      `${SCRIPT_URL}.gz`,
      "/assets/orphan-abcdefgh.js",
    ]) {
      const res = await rawGet(serverPort, path, "br, gzip, identity;q=0");
      expect(res.status, path).toBe(404);
      expect(res.body.toString("utf8")).toBe("Not found");
    }
    const missing = await rawGet(
      serverPort,
      "/assets/missing-abcdefgh.js",
      "*;q=0",
    );
    expect(missing.status).toBe(404);
    expect(missing.body.toString("utf8")).toBe("Not found");
  });

  it("404s a missing static file instead of returning HTML", async () => {
    await expectNotFound("/assets/index-missing.js");
    await expectNotFound("/assets/nested/chunk");
    await expectNotFound("/favicon.xyz");
  });

  it("404s a miss in a server-owned namespace", async () => {
    await expectNotFound("/api/unknown");
    await expectNotFound("/api/unknown/data.json");
    await expectNotFound("/mcp/unknown");
    await expectNotFound("/.well-known/appspecific/com.chrome.devtools.json");
  });

  // [raw request path, status via the parsed pathname, status given unparsed].
  // A 200 is always the shell: nothing escapes the dist root, and a miss in a
  // server-owned namespace never turns into a served file.
  const traversals: [string, number, number][] = [
    ["/assets/%2e%2e/%2e%2e/secret.txt", 404, 404],
    ["/%2E%2E/secret.txt", 404, 200],
    ["/files/%2e%2e/%2e%2e/%2e%2e/secret.txt", 404, 200],
    ["/assets/..%2fsecret.txt", 404, 404],
    ["/..%2f..%2fsecret.txt", 404, 404],
    ["/files/..%2f..%2fsecret.txt", 200, 200],
    ["/api/..%2f..%2fsecret.txt", 404, 404],
    ["/assets/..\\..\\secret.txt", 404, 404],
    ["/mcp\\..\\..\\secret.txt", 404, 404],
    ["/files\\..\\..\\secret.txt", 404, 404],
    ["/assets/../../secret.txt", 404, 404],
    ["/.well-known/../../secret.txt", 404, 404],
    ["/../secret.txt", 404, 404],
    ["/assets//..//..//secret.txt", 404, 404],
    ["/files//..//..//secret.txt", 200, 404],
    ["/assets/x%00.js", 404, 404],
    ["/secret.txt%00.html", 404, 404],
    ["/files/a%00.md", 200, 200],
  ];

  it.each(traversals)(
    "never reads outside the dist root for %s",
    async (path, parsedStatus, rawStatus) => {
      for (const [port, status] of [
        [serverPort, parsedStatus],
        [rawPort, rawStatus],
      ] as const) {
        const res = await rawGet(port, path, "br, gzip");
        expect(res.status, `${path} on ${port}`).toBe(status);
        const body = res.body.toString("utf8");
        expect(body).not.toContain(SENTINEL);
        expect(body).toBe(status === 200 ? SERVED_SHELL : "Not found");
      }
    },
  );
});

describe("web public directory", () => {
  it("stays flat, which the nested-path fallback depends on", () => {
    const publicDir = new URL("../../web/public/", import.meta.url);
    const nested = readdirSync(publicDir, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory(),
    );
    expect(nested.map((entry) => entry.name)).toEqual([]);
  });
});
