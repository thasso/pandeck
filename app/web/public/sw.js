// Push and notification clicks for browsers without Declarative Web Push.
importScripts("/push-sw.js");

const CACHE_VERSION = "assistant-pwa-v3";
const SHELL_CACHE = `${CACHE_VERSION}:shell`;
const ASSET_CACHE = `${CACHE_VERSION}:assets`;

const SHELL_URLS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon-maskable.svg",
  "/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith("assistant-pwa-") &&
                !key.startsWith(CACHE_VERSION),
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isDynamicPath(url.pathname)) return;

  if (request.mode === "navigate") {
    respondWithCache(event, networkFirst(request));
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    respondWithCache(event, cacheFirst(request));
    return;
  }

  if (isShellAsset(url.pathname)) {
    respondWithCache(event, staleWhileRevalidate(request));
  }
});

function isDynamicPath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname === "/ws" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/api/session-artifacts/")
  );
}

function isShellAsset(pathname) {
  return SHELL_URLS.includes(pathname) || pathname === "/sw.js";
}

function respondWithCache(event, result) {
  // Extend the event during dispatch, before any async cache lookup or refresh.
  event.waitUntil(
    result.then(
      ({ completion }) => completion,
      () => undefined,
    ),
  );
  event.respondWith(result.then(({ response }) => response));
}

async function openCache(name) {
  try {
    return await caches.open(name);
  } catch {
    return undefined;
  }
}

async function matchCache(cache, key) {
  try {
    return await cache?.match(key);
  } catch {
    return undefined;
  }
}

function fetchAndCache(request, cache) {
  const response = Promise.resolve().then(() => fetch(request));
  const completion = response
    .then(async (fresh) => {
      if (!fresh.ok || !cache) return;
      // Clone before yielding so the caller can consume the original body.
      const copy = fresh.clone();
      await (await cache)?.put(request, copy);
    })
    .catch(() => undefined);
  return { response, completion };
}

function offline() {
  return new Response("Offline", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function networkFirst(request) {
  const cache = openCache(SHELL_CACHE);
  const { response, completion } = fetchAndCache(request, cache);
  return {
    response: response.catch(async () => {
      const available = await cache;
      return (
        (await matchCache(available, request)) ||
        (await matchCache(available, "/index.html")) ||
        offline()
      );
    }),
    completion,
  };
}

async function cacheFirst(request) {
  const cache = await openCache(ASSET_CACHE);
  const cached = await matchCache(cache, request);
  return cached ? { response: cached } : fetchAndCache(request, cache);
}

async function staleWhileRevalidate(request) {
  const cache = await openCache(SHELL_CACHE);
  const cached = await matchCache(cache, request);
  const { response, completion } = fetchAndCache(request, cache);
  return { response: cached || response.catch(offline), completion };
}
