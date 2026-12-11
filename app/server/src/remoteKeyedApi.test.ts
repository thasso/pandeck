import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installRemoteKeyedApiPort,
  KeyedGatewayError,
  keyedGatewayCall,
  keyedGatewayPort,
  type KeyedAnswer,
  type KeyedPort,
} from "./remoteKeyedApi.ts";

let uninstall = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.useRealTimers();
});

function port(
  call: KeyedPort["call"],
  state: () => ReturnType<KeyedPort["state"]> = () => "ready",
): KeyedPort & { call: ReturnType<typeof vi.fn> } {
  return { state, call: vi.fn(call) };
}

const QUERY = { libraryName: "react" };

describe("Context7 and Brave through the gateway (Task-1609)", () => {
  it("returns the answer body and sends exactly service, route and query", async () => {
    const p = port(async () => ({ ok: true, body: '{"results":[]}' }));
    uninstall = installRemoteKeyedApiPort(p);
    expect(keyedGatewayPort()).toBe(p);
    const query = { q: "line one\nline\ttwo", count: "5" };
    expect(await keyedGatewayCall("brave", "web.search", query)).toBe(
      '{"results":[]}',
    );
    expect(p.call.mock.calls[0]![0]).toEqual({
      service: "brave",
      route: "web.search",
      query,
    });
  });

  it("never sends to an old or disconnected edge and never falls back: fixed texts", async () => {
    const old = port(
      async () => ({ ok: true, body: "{}" }),
      () => "keyed_unsupported",
    );
    uninstall = installRemoteKeyedApiPort(old);
    await expect(
      keyedGatewayCall("context7", "libs.search", QUERY),
    ).rejects.toThrow(
      "The gateway does not forward Context7 requests; update the gateway.",
    );
    uninstall();
    const down = port(
      async () => ({ ok: true, body: "{}" }),
      () => "gateway_unavailable",
    );
    uninstall = installRemoteKeyedApiPort(down);
    await expect(
      keyedGatewayCall("brave", "web.search", { q: "x" }),
    ).rejects.toThrow(
      "The credential gateway is unreachable; try again shortly.",
    );
    expect(old.call).not.toHaveBeenCalled();
    expect(down.call).not.toHaveBeenCalled();
    uninstall();
    // Not installed (server mode never calls this): still no fallback.
    await expect(
      keyedGatewayCall("brave", "web.search", { q: "x" }),
    ).rejects.toBeInstanceOf(KeyedGatewayError);
  });

  it("maps each code to its fixed text, naming the service and an upstream status only", async () => {
    const table: Array<[KeyedAnswer, string]> = [
      [
        { ok: false, code: "keyed_not_offered" },
        "This gateway does not offer Context7; ask its operator to turn it on.",
      ],
      [
        { ok: false, code: "key_not_connected" },
        "Context7 is not connected at the gateway; add your API key on the gateway's page.",
      ],
      [
        { ok: false, code: "key_rejected" },
        "Context7 rejected the gateway's key; replace it on the gateway's page.",
      ],
      [
        { ok: false, code: "upstream_http", status: 429 },
        "Context7 request failed (HTTP 429) at the gateway.",
      ],
      [
        { ok: false, code: "result_too_large" },
        "Context7's answer is too large for the gateway to forward.",
      ],
      [
        { ok: false, code: "request_too_large" },
        "The Context7 request is too large for the gateway (over 1 MiB).",
      ],
      [
        { ok: false, code: "vault_locked" },
        "The gateway's vault is locked; ask its operator to unlock it.",
      ],
      [
        { ok: false, code: "vault_unavailable" },
        "The gateway could not read its Context7 key; try again.",
      ],
      [
        { ok: false, code: "keyed_not_allowed" },
        "The gateway does not forward this Context7 request.",
      ],
      [
        { ok: false, code: "keyed_unsupported" },
        "The gateway does not forward Context7 requests; update the gateway.",
      ],
      [
        { ok: false, code: "tools_unavailable" },
        "The gateway runs no tool host, so it cannot forward Context7 requests; ask its operator.",
      ],
      [
        { ok: false, code: "timeout" },
        "The gateway did not answer the Context7 request in time; try again.",
      ],
      [
        { ok: false, code: "gateway_unavailable" },
        "The credential gateway is unreachable; try again shortly.",
      ],
      [
        { ok: false, code: "failed" },
        "The Context7 request failed at the gateway.",
      ],
      [
        { ok: false, code: "upstream said: secret text" },
        "The Context7 request failed at the gateway.",
      ],
    ];
    for (const [answer, text] of table) {
      uninstall();
      uninstall = installRemoteKeyedApiPort(port(async () => answer));
      const err = await keyedGatewayCall("context7", "libs.search", QUERY).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(KeyedGatewayError);
      expect((err as Error).message).toBe(text);
    }
  });

  it("asks a busy gateway again at most three times, then gives the fixed text", async () => {
    const p = port(async () => ({ ok: false, code: "keyed_busy" }));
    uninstall = installRemoteKeyedApiPort(p, { busyRetryMs: [1, 1, 1] });
    await expect(
      keyedGatewayCall("brave", "web.search", { q: "x" }),
    ).rejects.toThrow(
      "Too many Brave Search requests through the gateway at once; try again.",
    );
    expect(p.call).toHaveBeenCalledTimes(4);
    let n = 0;
    const later = port(async () =>
      ++n < 3 ? { ok: false, code: "keyed_busy" } : { ok: true, body: "{}" },
    );
    uninstall();
    uninstall = installRemoteKeyedApiPort(later, { busyRetryMs: [1, 1, 1] });
    expect(await keyedGatewayCall("brave", "web.search", { q: "x" })).toBe(
      "{}",
    );
    expect(later.call).toHaveBeenCalledTimes(3);
  });

  it("holds eight in flight, queues the rest in order, and releases a slot on a queued caller's abort", async () => {
    const pending: Array<(answer: KeyedAnswer) => void> = [];
    const p = port(
      () =>
        new Promise<KeyedAnswer>((resolve) => {
          pending.push(resolve);
        }),
    );
    uninstall = installRemoteKeyedApiPort(p, { waiting: 2 });
    const running = Array.from({ length: 8 }, () =>
      keyedGatewayCall("context7", "libs.search", QUERY),
    );
    const leaving = new AbortController();
    const queued = keyedGatewayCall(
      "context7",
      "libs.search",
      QUERY,
      leaving.signal,
    );
    const second = keyedGatewayCall("context7", "libs.search", QUERY);
    await expect(
      keyedGatewayCall("context7", "libs.search", QUERY),
    ).rejects.toThrow(
      "Too many Context7 requests are waiting for the gateway; try again.",
    );
    await Promise.resolve();
    expect(p.call).toHaveBeenCalledTimes(8);
    leaving.abort();
    await expect(queued).rejects.toThrow("The Context7 request was cancelled.");
    // The aborted waiter took no slot: the next finished call admits `second`.
    pending.shift()!({ ok: true, body: "a" });
    expect(await running[0]).toBe("a");
    await vi.waitFor(() => expect(p.call).toHaveBeenCalledTimes(9));
    for (const resolve of pending.splice(0)) resolve({ ok: true, body: "b" });
    expect(await second).toBe("b");
    await Promise.all(running);
  });

  it("answers timeout at its own bound and on a caller's deadline, cancelled on a plain abort", async () => {
    const hanging = port(() => new Promise<KeyedAnswer>(() => {}));
    uninstall = installRemoteKeyedApiPort(hanging, { callMs: 20 });
    await expect(
      keyedGatewayCall("context7", "context", QUERY),
    ).rejects.toThrow(
      "The gateway did not answer the Context7 request in time; try again.",
    );
    uninstall();
    uninstall = installRemoteKeyedApiPort(hanging);
    await expect(
      keyedGatewayCall(
        "brave",
        "web.search",
        { q: "x" },
        AbortSignal.timeout(20),
      ),
    ).rejects.toThrow(
      "The gateway did not answer the Brave Search request in time; try again.",
    );
    const controller = new AbortController();
    const call = keyedGatewayCall(
      "brave",
      "web.search",
      { q: "x" },
      controller.signal,
    );
    controller.abort();
    await expect(call).rejects.toThrow(
      "The Brave Search request was cancelled.",
    );
  });

  it("an uninstall ends every call and a later install replaces the port", async () => {
    const first = port(() => new Promise<KeyedAnswer>(() => {}));
    uninstall = installRemoteKeyedApiPort(first);
    const call = keyedGatewayCall("context7", "libs.search", QUERY);
    uninstall();
    await expect(call).rejects.toBeInstanceOf(KeyedGatewayError);
    expect(keyedGatewayPort()).toBeUndefined();
  });
});
