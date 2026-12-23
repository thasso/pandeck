import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(
  new URL("../../public/sw.js", import.meta.url),
  "utf8",
);
const origin = "https://pa.example.test";

function request(path: string, mode = "same-origin", method = "GET") {
  return { url: new URL(path, origin).href, mode, method };
}

type WorkerRequest = ReturnType<typeof request>;

interface WorkerFetchEvent {
  request: WorkerRequest;
  respondWith: (response: Promise<Response>) => void;
  waitUntil: (work: Promise<unknown>) => void;
}

function worker() {
  const listeners = new Map<string, (event: WorkerFetchEvent) => void>();
  const cache = {
    match: vi
      .fn<(key: WorkerRequest | string) => Promise<Response | undefined>>()
      .mockResolvedValue(undefined),
    put: vi
      .fn<(key: WorkerRequest, response: Response) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
  const open = vi.fn(async () => cache);
  const fetch = vi.fn<(request: WorkerRequest) => Promise<Response>>();
  runInNewContext(source, {
    self: {
      location: { origin },
      addEventListener: (type: string, fn: (event: WorkerFetchEvent) => void) =>
        listeners.set(type, fn),
    },
    caches: { open },
    importScripts: () => {},
    fetch,
    Response,
    URL,
  });

  function dispatch(request: WorkerRequest) {
    let dispatching = true;
    let pending = 0;
    let response: Promise<Response> | undefined;
    const lifetime: Promise<unknown>[] = [];
    function extend(work: Promise<unknown>) {
      // A late waitUntil is valid only while another lifetime promise is pending.
      if (!dispatching && pending === 0) throw new Error("Fetch event ended");
      const promise = Promise.resolve(work);
      lifetime.push(promise);
      pending++;
      const settle = () => {
        pending--;
      };
      void promise.then(settle, settle);
    }
    listeners.get("fetch")!({
      request,
      respondWith(work) {
        if (!dispatching || response) throw new Error("Invalid respondWith");
        response = Promise.resolve(work);
        extend(response);
      },
      waitUntil: extend,
    });
    dispatching = false;
    return {
      response,
      isActive: () => pending > 0,
      async finished() {
        for (const promise of lifetime) await promise;
      },
    };
  }
  return { cache, open, fetch, dispatch };
}

// Drain queued promise jobs without a timer or settling the controlled I/O.
function drainJobs() {
  return new Promise<void>((resolve) => process.nextTick(resolve));
}

async function readyResponse(response: Promise<Response> | undefined) {
  const ready = await Promise.race([response, drainJobs()]);
  if (!(ready instanceof Response)) {
    throw new Error("Response still blocked on controlled I/O");
  }
  return ready;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const navigation = request("/sessions/42?tab=details", "navigate");
const asset = request("/assets/app.XYZ.js?v=1");
const shell = request("/manifest.webmanifest?v=1");
const routes = [
  { name: "navigation", req: navigation, cacheName: "shell", hit: false },
  { name: "asset miss", req: asset, cacheName: "assets", hit: false },
  { name: "shell miss", req: shell, cacheName: "shell", hit: false },
  { name: "shell hit", req: shell, cacheName: "shell", hit: true },
];

describe.each(routes)(
  "PWA service worker: $name",
  ({ req, cacheName, hit }) => {
    it("returns the response while keeping the fetch event alive through the write", async () => {
      const sw = worker();
      const net = deferred<Response>();
      const write = deferred<void>();
      const fresh = new Response("fresh");
      const stale = hit ? new Response("stale") : undefined;
      sw.cache.match.mockResolvedValue(stale);
      sw.fetch.mockReturnValue(net.promise);
      sw.cache.put.mockReturnValue(write.promise);
      const event = sw.dispatch(req);

      if (stale) {
        expect(await readyResponse(event.response)).toBe(stale);
        expect(event.isActive()).toBe(true);
        expect(sw.cache.put).not.toHaveBeenCalled();
      }
      net.resolve(fresh);
      const delivered = await readyResponse(event.response);
      await drainJobs();
      expect(delivered).toBe(stale ?? fresh);
      expect(event.isActive()).toBe(true);
      expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(req);
      expect(sw.open).toHaveBeenCalledExactlyOnceWith(
        `assistant-pwa-v3:${cacheName}`,
      );
      if (cacheName === "assets" || req === shell) {
        expect(sw.cache.match).toHaveBeenCalledExactlyOnceWith(req);
      }
      expect(sw.cache.put).toHaveBeenCalledTimes(1);
      const [key, copy] = sw.cache.put.mock.calls[0]!;
      expect(key).toBe(req);
      expect(copy).not.toBe(fresh);
      expect(await delivered.text()).toBe(stale ? "stale" : "fresh");
      expect(await copy.text()).toBe("fresh");

      write.resolve();
      await event.finished();
      expect(event.isActive()).toBe(false);
    });

    it.each(["rejects", "throws"])(
      "keeps the response when cache.put %s",
      async (failure) => {
        const sw = worker();
        const fresh = new Response("fresh");
        const stale = hit ? new Response("stale") : undefined;
        const quotaError = new DOMException(
          "Cache is full",
          "QuotaExceededError",
        );
        sw.cache.match.mockResolvedValue(stale);
        sw.fetch.mockResolvedValue(fresh);
        if (failure === "rejects") sw.cache.put.mockRejectedValue(quotaError);
        else
          sw.cache.put.mockImplementation(() => {
            throw quotaError;
          });
        const event = sw.dispatch(req);

        expect(await event.response).toBe(stale ?? fresh);
        await expect(event.finished()).resolves.toBeUndefined();
        expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(req);
        expect(sw.cache.put).toHaveBeenCalledTimes(1);
        if (req === navigation) expect(sw.cache.match).not.toHaveBeenCalled();
      },
    );

    it("does not cache a non-OK response or treat it as a network failure", async () => {
      const sw = worker();
      const stale = hit ? new Response("stale") : undefined;
      const errorPage = new Response("server error", { status: 500 });
      sw.cache.match.mockResolvedValue(stale);
      sw.fetch.mockResolvedValue(errorPage);
      const event = sw.dispatch(req);

      expect(await event.response).toBe(stale ?? errorPage);
      await event.finished();
      expect(sw.cache.put).not.toHaveBeenCalled();
    });
  },
);

describe("PWA service worker fallbacks", () => {
  it("can consume the navigation response before its cache opens", async () => {
    const sw = worker();
    const open = deferred<typeof sw.cache>();
    const fresh = new Response("fresh");
    sw.open.mockReturnValue(open.promise);
    sw.fetch.mockResolvedValue(fresh);
    const event = sw.dispatch(navigation);

    const delivered = await readyResponse(event.response);
    expect(delivered).toBe(fresh);
    expect(await delivered.text()).toBe("fresh");
    expect(event.isActive()).toBe(true);
    expect(sw.cache.put).not.toHaveBeenCalled();

    open.resolve(sw.cache);
    await event.finished();
    const [key, copy] = sw.cache.put.mock.calls[0]!;
    expect(key).toBe(navigation);
    expect(await copy.text()).toBe("fresh");
  });

  it.each([navigation, asset, shell])(
    "fetches when cache storage rejects open for $url",
    async (req) => {
      const sw = worker();
      const fresh = new Response("fresh");
      sw.open.mockRejectedValue(new Error("No cache storage"));
      sw.fetch.mockResolvedValue(fresh);
      const event = sw.dispatch(req);
      expect(await event.response).toBe(fresh);
      await event.finished();
      expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(req);
    },
  );

  it.each([asset, shell])(
    "fetches when a cache read throws for $url",
    async (req) => {
      const sw = worker();
      const fresh = new Response("fresh");
      sw.cache.match.mockImplementation(() => {
        throw new Error("Unreadable cache");
      });
      sw.fetch.mockResolvedValue(fresh);
      const event = sw.dispatch(req);
      expect(await event.response).toBe(fresh);
      await event.finished();
      expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(req);
    },
  );

  it.each(["request", "index", "503"])(
    "uses navigation fallback: %s",
    async (source) => {
      const sw = worker();
      const cached = new Response(source);
      sw.fetch.mockRejectedValue(new Error("Offline"));
      sw.cache.match.mockImplementation(async (key) => {
        if (source === "request" && key === navigation) return cached;
        if (source === "index" && key === "/index.html") return cached;
        return undefined;
      });
      const event = sw.dispatch(navigation);
      const response = await event.response;
      if (source === "503") {
        expect(response?.status).toBe(503);
        expect(await response?.text()).toBe("Offline");
      } else {
        expect(response).toBe(cached);
      }
      await event.finished();
      expect(sw.cache.match.mock.calls).toEqual(
        source === "request" ? [[navigation]] : [[navigation], ["/index.html"]],
      );
      expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(navigation);
    },
  );

  it("serves a cache-first hit without fetching", async () => {
    const sw = worker();
    const cached = new Response("cached asset");
    sw.cache.match.mockResolvedValue(cached);
    const event = sw.dispatch(asset);
    expect(await event.response).toBe(cached);
    await event.finished();
    expect(sw.fetch).not.toHaveBeenCalled();
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it("preserves a failed fetch on an asset miss", async () => {
    const sw = worker();
    const failure = new Error("Offline");
    sw.fetch.mockRejectedValue(failure);
    const event = sw.dispatch(asset);
    await expect(event.response).rejects.toBe(failure);
    expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(asset);
  });

  it.each([false, true])(
    "preserves shell fallback when offline (cached: %s)",
    async (hit) => {
      const sw = worker();
      const cached = hit ? new Response("cached shell") : undefined;
      sw.cache.match.mockResolvedValue(cached);
      sw.fetch.mockRejectedValue(new Error("Offline"));
      const event = sw.dispatch(shell);
      const response = await event.response;
      if (cached) expect(response).toBe(cached);
      else expect(response?.status).toBe(503);
      await event.finished();
      expect(sw.fetch).toHaveBeenCalledExactlyOnceWith(shell);
      expect(sw.cache.put).not.toHaveBeenCalled();
    },
  );

  it.each([
    request("/assets/app.js", "cors", "POST"),
    request("https://other.example.test/assets/app.js"),
    request("/api/sessions", "navigate"),
    request("/api/session-artifacts/42/report", "navigate"),
    request("/ws", "navigate"),
    request("/mcp/tool", "navigate"),
    request("/other-static.js"),
  ])("does not intercept $method $url", async (req) => {
    const sw = worker();
    const event = sw.dispatch(req);
    expect(event.response).toBeUndefined();
    await event.finished();
    expect(sw.open).not.toHaveBeenCalled();
    expect(sw.fetch).not.toHaveBeenCalled();
  });
});
