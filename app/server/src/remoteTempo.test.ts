/**
 * Client mode's Tempo port (Task-1608 AC4): exactly one `tempo.api`
 * request per call whatever comes back (no busy repeat: the caller owns
 * read retries, writes have none), Tempo statuses as answers, fixed texts,
 * old and disconnected edges never sent anything, and the in-flight bound,
 * queue, deadline and cancel.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installRemoteTempoPort,
  TempoGatewayError,
  tempoGatewayCall,
  tempoGatewayPort,
  type TempoGatewayAnswer,
  type TempoGatewayRequest,
  type TempoPort,
} from "./remoteTempo.ts";

let uninstall = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
});

function port(
  call: TempoPort["call"],
  state: () => ReturnType<TempoPort["state"]> = () => "ready",
): TempoPort & { call: ReturnType<typeof vi.fn> } {
  return { state, call: vi.fn(call) };
}

const CREATE: TempoGatewayRequest = {
  route: "worklogs.create",
  query: {},
  body: { issueId: 10001, timeSpentSeconds: 3600 },
};
const LIST: TempoGatewayRequest = {
  route: "worklogs.list",
  query: { offset: "0", limit: "1000", from: "2026-11-01", to: "2026-11-30" },
};

describe("Tempo through the gateway (Task-1608)", () => {
  it("sends exactly the request and answers every Tempo status with its body and Retry-After", async () => {
    for (const status of [200, 302, 400, 401, 429, 503]) {
      const answer: TempoGatewayAnswer = {
        ok: true,
        status,
        body: `{"status":${status}}`,
        retryAfter: status === 429 ? "30" : null,
      };
      const p = port(async () => answer);
      uninstall = installRemoteTempoPort(p);
      expect(tempoGatewayPort()).toBe(p);
      expect(await tempoGatewayCall(LIST)).toEqual({
        status,
        body: `{"status":${status}}`,
        retryAfter: status === 429 ? "30" : null,
      });
      expect(p.call).toHaveBeenCalledTimes(1);
      expect(p.call.mock.calls[0]![0]).toEqual(LIST);
      uninstall();
    }
  });

  it("makes exactly one request for a busy, failed or lost answer: nothing is repeated here", async () => {
    for (const code of [
      "tempo_busy",
      "failed",
      "timeout",
      "gateway_unavailable",
    ]) {
      const p = port(async () => ({ ok: false, code }));
      uninstall = installRemoteTempoPort(p);
      const err = await tempoGatewayCall(CREATE).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TempoGatewayError);
      expect((err as TempoGatewayError).code).toBe(code);
      // Transient: a READ caller may ask again under the shared policy.
      expect((err as TempoGatewayError).transient).toBe(true);
      expect(p.call).toHaveBeenCalledTimes(1);
      uninstall();
    }
    for (const code of [
      "key_not_connected",
      "tempo_not_offered",
      "tempo_not_allowed",
      "result_too_large",
      "request_too_large",
      "vault_locked",
      "vault_unavailable",
    ]) {
      const p = port(async () => ({ ok: false, code }));
      uninstall = installRemoteTempoPort(p);
      const err = await tempoGatewayCall(LIST).catch((e: unknown) => e);
      expect((err as TempoGatewayError).transient, code).toBe(false);
      expect(p.call).toHaveBeenCalledTimes(1);
      uninstall();
    }
  });

  it("never sends to an old or disconnected edge and never falls back: fixed texts", async () => {
    const old = port(
      async () => ({ ok: true, status: 200, body: "{}", retryAfter: null }),
      () => "tempo_unsupported",
    );
    uninstall = installRemoteTempoPort(old);
    await expect(tempoGatewayCall(LIST)).rejects.toThrow(
      "The gateway does not forward Tempo requests; update the gateway.",
    );
    uninstall();
    const down = port(
      async () => ({ ok: true, status: 200, body: "{}", retryAfter: null }),
      () => "gateway_unavailable",
    );
    uninstall = installRemoteTempoPort(down);
    await expect(tempoGatewayCall(LIST)).rejects.toThrow(
      "The credential gateway is unreachable or its answer was lost.",
    );
    expect(old.call).not.toHaveBeenCalled();
    expect(down.call).not.toHaveBeenCalled();
    uninstall();
    // Not installed (server mode never calls this): still no fallback.
    await expect(tempoGatewayCall(LIST)).rejects.toBeInstanceOf(
      TempoGatewayError,
    );
  });

  it("maps each code to its fixed text and never shows another text", async () => {
    const table: Array<[string, string]> = [
      [
        "tempo_not_offered",
        "This gateway does not offer Tempo; ask its operator to turn it on.",
      ],
      [
        "key_not_connected",
        "Tempo is not connected at the gateway; add your Tempo API token on the gateway's page.",
      ],
      [
        "tempo_busy",
        "Too many Tempo requests through the gateway at once; try again.",
      ],
      ["timeout", "The gateway did not answer the Tempo request in time."],
      [
        "result_too_large",
        "Tempo's answer is too large for the gateway to forward.",
      ],
      [
        "request_too_large",
        "The Tempo request is too large for the gateway (over 1 MiB).",
      ],
      [
        "vault_locked",
        "The gateway's vault is locked; ask its operator to unlock it.",
      ],
      [
        "vault_unavailable",
        "The gateway could not read its Tempo API token; try again.",
      ],
      ["tempo_not_allowed", "The gateway does not forward this Tempo request."],
      [
        "unknown_method",
        "The gateway does not forward Tempo requests; update the gateway.",
      ],
      [
        "tools_unavailable",
        "The gateway runs no tool host, so it cannot forward Tempo requests; ask its operator.",
      ],
      ["failed", "The Tempo request failed at the gateway."],
      [
        "something new from the edge",
        "The Tempo request failed at the gateway.",
      ],
    ];
    for (const [code, text] of table) {
      uninstall = installRemoteTempoPort(
        port(async () => ({ ok: false, code })),
      );
      await expect(tempoGatewayCall(LIST), code).rejects.toThrow(text);
      uninstall();
    }
  });

  it("holds at most 8 calls in flight, queues the rest in order, and refuses past the queue", async () => {
    const releases: Array<() => void> = [];
    const p = port(
      (request) =>
        new Promise<TempoGatewayAnswer>((resolve) =>
          releases.push(() =>
            resolve({
              ok: true,
              status: 200,
              body: String(request.query.offset),
              retryAfter: null,
            }),
          ),
        ),
    );
    uninstall = installRemoteTempoPort(p, { inFlight: 8, waiting: 2 });
    const calls = Array.from({ length: 10 }, (_, i) =>
      tempoGatewayCall({
        ...LIST,
        query: { ...LIST.query, offset: String(i) },
      }),
    );
    await vi.waitFor(() => expect(p.call).toHaveBeenCalledTimes(8));
    await expect(tempoGatewayCall(LIST)).rejects.toThrow(
      "Too many Tempo requests are waiting for the gateway; try again.",
    );
    releases.shift()!();
    await vi.waitFor(() => expect(p.call).toHaveBeenCalledTimes(9));
    expect(p.call.mock.calls[8]![0].query.offset).toBe("8");
    while (releases.length || p.call.mock.calls.length < 10) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()!();
    }
    const bodies = (await Promise.all(calls)).map((a) => a.body);
    expect(bodies).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
    expect(p.call).toHaveBeenCalledTimes(10);
  });

  it("ends a running call on the caller's cancel and at its own deadline, each after one request", async () => {
    const hang = port(
      (_request, signal) =>
        new Promise<TempoGatewayAnswer>((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ ok: false, code: "cancelled" }),
          ),
        ),
    );
    uninstall = installRemoteTempoPort(hang, { callMs: 50 });
    const start = Date.now();
    await expect(tempoGatewayCall(CREATE)).rejects.toThrow(
      "The gateway did not answer the Tempo request in time.",
    );
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(hang.call).toHaveBeenCalledTimes(1);
    uninstall();
    uninstall = installRemoteTempoPort(hang, { callMs: 10_000 });
    const cancel = new AbortController();
    const running = tempoGatewayCall(CREATE, cancel.signal);
    await vi.waitFor(() => expect(hang.call).toHaveBeenCalledTimes(2));
    cancel.abort();
    await expect(running).rejects.toThrow("The Tempo request was cancelled.");
    expect(hang.call).toHaveBeenCalledTimes(2);
  });

  it("uninstalling stops running calls and leaves no port", async () => {
    const p = port(
      (_request, signal) =>
        new Promise<TempoGatewayAnswer>((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ ok: false, code: "cancelled" }),
          ),
        ),
    );
    const stop = installRemoteTempoPort(p);
    const running = tempoGatewayCall(LIST);
    await vi.waitFor(() => expect(p.call).toHaveBeenCalledTimes(1));
    stop();
    await expect(running).rejects.toThrow("The Tempo request was cancelled.");
    expect(tempoGatewayPort()).toBeUndefined();
  });
});
