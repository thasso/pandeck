/// <reference types="vitest/config" />
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolveAuthToken } from "../server/src/authToken.ts";
import { resolveBuildInfo } from "../server/src/buildInfo.ts";
import { isCompressibleWebAsset } from "../server/src/webStatic.ts";
import {
  collectWebNotices,
  renderWebNotices,
  WEB_NOTICES_FILE,
  webNoticeBanner,
} from "./thirdPartyNotices.ts";

const TOKEN_PLACEHOLDER = '"%ASSISTANT_TOKEN%"';

// The shared secret is injected into index.html at serve time, never baked into
// the built JS bundle (so a Nix/prod build carries no secret). In dev, Vite —
// not the Node server — serves index.html, so this plugin replaces the
// placeholder with the same file-backed token the API/WS server resolves. It is
// `apply: "serve"` only: `vite build` leaves the placeholder literal for the
// Node server to replace at runtime (see app/server/src/index.ts).
function assistantTokenDevPlugin(): Plugin {
  return {
    name: "assistant-token-dev",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replaceAll(
        TOKEN_PLACEHOLDER,
        JSON.stringify(resolveAuthToken()),
      );
    },
  };
}

const DEFAULT_CHUNK_BUDGET_KB = 500;
// Lazy Shiki grammar/wasm data chunks (loaded per language on demand, both by
// the app highlighter and @pierre/diffs) get a higher allowance: they are pure
// generated data, split per language, and never part of the initial load.
const SHIKI_DATA_CHUNK_BUDGET_KB = 800;

// The split size, in bytes of module SOURCE before minification: minified, a
// piece of this size lands well under `DEFAULT_CHUNK_BUDGET_KB`.
const INITIAL_CHUNK_SOURCE_BYTES = 640 * 1024;

function isShikiDataChunk(moduleIds: string[]): boolean {
  return (
    moduleIds.length > 0 &&
    moduleIds.every((id) => /node_modules\/(@shikijs|shiki)\//.test(id))
  );
}

function chunkBudgetPlugin(): Plugin {
  return {
    name: "assistant-chunk-budget",
    generateBundle(_, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type !== "chunk" || typeof chunk.code !== "string") continue;
        const budgetKb = isShikiDataChunk(chunk.moduleIds ?? [])
          ? SHIKI_DATA_CHUNK_BUDGET_KB
          : DEFAULT_CHUNK_BUDGET_KB;
        const sizeKb = new TextEncoder().encode(chunk.code).length / 1024;
        if (sizeKb > budgetKb) {
          this.warn(
            `${fileName} is ${sizeKb.toFixed(1)} KB, exceeds ${budgetKb} KB chunk budget`,
          );
        }
      }
    },
  };
}

// The Initiative map bundles @xyflow/react and the packages under it, whose
// licenses ask for their notices to travel with the code. The build writes
// their texts, read from the installed packages, beside the bundle, and the
// map's chunk names where they are. Both fail the build rather than ship a
// notice that does not match (`thirdPartyNotices.ts`).
function thirdPartyNoticesPlugin(): Plugin {
  return {
    name: "assistant-third-party-notices",
    apply: "build",
    generateBundle(_, bundle) {
      const entries = collectWebNotices(
        fileURLToPath(new URL(".", import.meta.url)),
      );
      this.emitFile({
        type: "asset",
        fileName: WEB_NOTICES_FILE,
        source: renderWebNotices(entries),
      });
      const mapChunks = Object.values(bundle).filter(
        (chunk) =>
          chunk.type === "chunk" &&
          (chunk.moduleIds ?? []).some((id) =>
            /node_modules[\\/]@xyflow[\\/]react[\\/]/.test(id),
          ),
      );
      if (mapChunks.length === 0)
        this.error("No chunk contains @xyflow/react to carry its notice.");
      for (const chunk of mapChunks)
        if (chunk.type === "chunk") chunk.code = webNoticeBanner() + chunk.code;
    },
  };
}

function precompressWebAssetsPlugin(): Plugin {
  return {
    name: "assistant-precompress-web-assets",
    apply: "build",
    // Read the emitted files, not intermediate chunk code. In particular,
    // thirdPartyNoticesPlugin adds its license banner during generateBundle.
    writeBundle({ dir }, bundle) {
      if (!dir) return;
      for (const name of Object.keys(bundle)) {
        if (!isCompressibleWebAsset(`/${name}`)) continue;
        const path = join(dir, name);
        const raw = readFileSync(path);
        const br = brotliCompressSync(raw, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
        });
        const gz = gzipSync(raw);
        for (const [suffix, bytes] of [
          ["br", br],
          ["gz", gz],
        ] as const) {
          const sidecar = `${path}.${suffix}`;
          if (bytes.length < raw.length) writeFileSync(sidecar, bytes);
          else rmSync(sidecar, { force: true });
        }
      }
    },
  };
}

// Vite derives `isProduction` solely from an ambient `NODE_ENV` — it only
// defaults it (to "development" for `serve`) when the variable is unset. So a
// dev server started from an environment that already exports
// `NODE_ENV=production` (e.g. an agent shell spawned by the deployed systemd
// service, whose unit sets it) silently becomes a "production" serve:
// @vitejs/plugin-react then skips its Fast Refresh preamble while the JSX
// transform still emits `$RefreshSig$()` calls, and the first component module
// dies with "$RefreshSig$ is not defined" — a blank page. `vite build` sets
// NODE_ENV=production itself, so only `serve` needs correcting.
function forceDevNodeEnvForServe(command: string): void {
  if (command === "serve" && process.env.NODE_ENV === "production") {
    process.env.NODE_ENV = "development";
  }
}

// Opt-in dev proxy (`VITE_SERVER_PROXY=http://127.0.0.1:8787`): the page talks
// to its own origin and Vite forwards `/api` and `/ws` to that server — e.g. a
// running production instance bound to loopback, viewed over Tailscale or a
// port forward. Requests reach the server as a loopback client: the Origin is
// rewritten to the target, which the server's origin check always allows (the
// token stays the real gate; set ASSISTANT_TOKEN to that server's token).
function serverProxy(): Record<string, ProxyOptions> {
  const target = process.env.VITE_SERVER_PROXY;
  if (!target) return {};
  const asLoopbackClient: ProxyOptions["configure"] = (proxy) => {
    proxy.on("proxyReq", (req) => req.setHeader("origin", target));
    proxy.on("proxyReqWs", (req) => req.setHeader("origin", target));
  };
  return {
    "/api": { target, changeOrigin: true, configure: asLoopbackClient },
    "/ws": {
      target,
      changeOrigin: true,
      ws: true,
      configure: asLoopbackClient,
    },
  };
}

/**
 * The source aliases both web builds use: Pandeck's app and the gateway's page
 * (`vite.gateway.config.ts`). The shared package is consumed from source so
 * both toolchains agree. Subpath entries must precede the root so prefix
 * matching resolves them first.
 */
export const webAliases: Record<string, string> = {
  "@/": fileURLToPath(new URL("./src/", import.meta.url)),
  "@assistant/shared/buildInfo": fileURLToPath(
    new URL("../shared/buildInfo.ts", import.meta.url),
  ),
  "@assistant/shared/session": fileURLToPath(
    new URL("../shared/session/index.ts", import.meta.url),
  ),
  "@assistant/shared/runtime": fileURLToPath(
    new URL("../shared/runtimeEvents.ts", import.meta.url),
  ),
  "@assistant/shared/display": fileURLToPath(
    new URL("../shared/displayMapping.ts", import.meta.url),
  ),
  "@assistant/shared/cardPlacement": fileURLToPath(
    new URL("../shared/cardPlacement.ts", import.meta.url),
  ),
  "@assistant/shared/turnStats": fileURLToPath(
    new URL("../shared/turnStats.ts", import.meta.url),
  ),
  "@assistant/shared/objectLinks": fileURLToPath(
    new URL("../shared/objectLinks.ts", import.meta.url),
  ),
  "@assistant/shared/comments": fileURLToPath(
    new URL("../shared/comments.ts", import.meta.url),
  ),
  "@assistant/shared/openAiCompatibleValidation": fileURLToPath(
    new URL("../shared/openAiCompatibleValidation.ts", import.meta.url),
  ),
  "@assistant/shared/accountHealth": fileURLToPath(
    new URL("../shared/accountHealth.ts", import.meta.url),
  ),
  "@assistant/shared/usage": fileURLToPath(
    new URL("../shared/usage.ts", import.meta.url),
  ),
  "@assistant/shared/hostMetrics": fileURLToPath(
    new URL("../shared/hostMetrics.ts", import.meta.url),
  ),
  "@assistant/shared/servedFiles": fileURLToPath(
    new URL("../shared/servedFiles.ts", import.meta.url),
  ),
  "@assistant/shared/documentTargets": fileURLToPath(
    new URL("../shared/documentTargets.ts", import.meta.url),
  ),
  "@assistant/shared/portForwarding": fileURLToPath(
    new URL("../shared/portForwarding.ts", import.meta.url),
  ),
  "@assistant/shared/settingsRegistry": fileURLToPath(
    new URL("../shared/settingsRegistry.ts", import.meta.url),
  ),
  "@assistant/shared/toolCards": fileURLToPath(
    new URL("../shared/toolCards.ts", import.meta.url),
  ),
  "@assistant/shared/frontmatter": fileURLToPath(
    new URL("../shared/frontmatter.ts", import.meta.url),
  ),
  "@assistant/shared/zonedTime": fileURLToPath(
    new URL("../shared/zonedTime.ts", import.meta.url),
  ),
  "@assistant/shared/schedules": fileURLToPath(
    new URL("../shared/schedules.ts", import.meta.url),
  ),
  "@assistant/shared/jiraMutation": fileURLToPath(
    new URL("../shared/jiraMutation.ts", import.meta.url),
  ),
  "@assistant/shared/watches": fileURLToPath(
    new URL("../shared/watches.ts", import.meta.url),
  ),
  "@assistant/shared/sessionTreeWorktrees": fileURLToPath(
    new URL("../shared/sessionTreeWorktrees.ts", import.meta.url),
  ),
  "@assistant/shared/pullRequestReviewJobs": fileURLToPath(
    new URL("../shared/pullRequestReviewJobs.ts", import.meta.url),
  ),
  "@assistant/shared/gatewayUi": fileURLToPath(
    new URL("../shared/gatewayUi.ts", import.meta.url),
  ),
  "@assistant/shared": fileURLToPath(
    new URL("../shared/protocol.ts", import.meta.url),
  ),
};

export default defineConfig(({ command }) => {
  forceDevNodeEnvForServe(command);
  return {
    // The bundle's own build identity, resolved ONCE here because the browser
    // can never ask: it is static assets by the time anyone looks. The same
    // resolver the server uses, so Settings → About compares like with like
    // (`app/server/src/buildInfo.ts`).
    define: {
      __ASSISTANT_BUILD__: JSON.stringify(resolveBuildInfo()),
    },
    plugins: [
      react(),
      tailwindcss(),
      chunkBudgetPlugin(),
      thirdPartyNoticesPlugin(),
      precompressWebAssetsPlugin(),
      assistantTokenDevPlugin(),
    ],
    build: {
      // Vite's built-in warning is global, so set it to the lazy Shiki-data
      // allowance and enforce the default 500 KB budget with
      // `assistant-chunk-budget` above for every other chunk.
      chunkSizeWarningLimit: SHIKI_DATA_CHUNK_BUDGET_KB,
      // The dictation AudioWorklet is small enough that Vite would inline it as a
      // `data:text/javascript` URL — but `audioWorklet.addModule()` does not
      // reliably accept data URLs (Chrome rejects them), so it must stay a real
      // fetchable asset. Everything else keeps the default inlining behavior.
      assetsInlineLimit: (filePath) =>
        filePath.endsWith("pcm16Worklet.js") ? false : undefined,
      rolldownOptions: {
        output: {
          // Pieces of one graph can import each other in a cycle, so each
          // module runs when it is first needed rather than when its chunk
          // loads; without this a split leaves React's CommonJS wrapper
          // undefined at first use (a blank app).
          strictExecutionOrder: true,
          codeSplitting: {
            // What the entry loads before anything else is split into
            // libraries and app code, each into pieces near the budget, so
            // no initial chunk outgrows it. `$initial` keeps the lazy chunks
            // (pages, Markdown, diffs, the map, Shiki grammars) as they are.
            groups: [
              {
                name: "vendor",
                test: /[\\/]node_modules[\\/]/,
                tags: ["$initial"],
                priority: 1,
                maxSize: INITIAL_CHUNK_SOURCE_BYTES,
              },
              {
                name: "app",
                tags: ["$initial"],
                maxSize: INITIAL_CHUNK_SOURCE_BYTES,
              },
            ],
          },
        },
      },
    },
    resolve: {
      alias: webAliases,
    },
    test: {
      // Node 25+ ships its own Web Storage on by default: `globalThis` gains
      // a `localStorage` getter that yields undefined (with a warning) unless
      // `--localstorage-file` is given. Vitest's jsdom environment installs
      // only window keys the Node global lacks, so jsdom's real per-origin
      // Storage never replaces it and `window.localStorage` stays undefined.
      // Switching Node's off lets jsdom supply Storage as a browser does; on
      // Node 22/24 it is already off and the flag changes nothing.
      execArgv: ["--no-experimental-webstorage"],
    },
    // No proxy by default: the client talks to the server directly (see
    // socket.ts `defaultSocketUrl`). This keeps the Vite dev server a pure
    // asset/HMR server with zero coupling to the API server, so server reloads
    // never disturb it. `serverProxy()` is the opt-in exception.
    server: {
      // Bind to all interfaces in dev so the UI is reachable from a phone on the
      // same network via http://<this-machine-ip>:5173.
      host: "0.0.0.0",
      // Dev-only convenience: allow access by LAN IP / arbitrary hostnames.
      // Do not carry this over to production hosting.
      allowedHosts: true,
      port: 5173,
      proxy: serverProxy(),
    },
  };
});
