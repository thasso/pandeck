/** New compatible requests must revalidate the vault, even with a warm pair. */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { test } from "vitest";
import { createCompatAccounts, encodeCompatKeys } from "./compatAccounts.ts";
import { createCompatUpstream } from "./compatUpstream.ts";
import { createForwarder } from "./forward.ts";
import { LeaseTable } from "./leases.ts";
import { ProfileRegistry } from "./profiles.ts";

for (const keyed of [true, false])
  test(`warm ${keyed ? "keyed" : "keyless"} pair across vault failure and restart`, async () => {
    let state: "open" | "locked" | "unavailable" = "open";
    let reads = 0;
    let upstreamCalls = 0;
    let gate: (() => Promise<void>) | undefined;
    let clientClosed: (() => void) | undefined;
    const upstream = http.createServer((req, res) => {
      upstreamCalls++;
      assert.equal(
        req.headers.authorization,
        keyed ? "Bearer fixture-key" : "Bearer none",
      );
      req.resume();
      res.end("fixture");
    });
    const listen = async (server: http.Server) => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return (server.address() as { port: number }).port;
    };
    const upstreamPort = await listen(upstream);
    const baseUrl = `http://127.0.0.1:${upstreamPort}/v1`;
    const id = "openai-compatible-0123456789ab";
    const profiles = new ProfileRegistry();
    const compat = createCompatUpstream();
    profiles.upsert({
      id,
      provider: "openai-compatible",
      name: "Fixture",
      enabled: true,
      endpoint: {
        baseUrl,
        apiKeyConfigured: keyed,
        thinkingFormat: "none",
        models: [],
        revision: 1,
      },
    });
    const accounts = createCompatAccounts({
      profiles,
      compat,
      ownerOf: () => "u",
      accountsOf: () => [id],
      putAccount: () => {},
      log: () => {},
      vault: {
        integrationGet: async () => {
          reads++;
          await gate?.();
          if (state === "locked") return { ok: false, locked: true };
          if (state === "unavailable") return { ok: false, unavailable: true };
          return {
            ok: true,
            credential: encodeCompatKeys({
              [id]: { origin: new URL(baseUrl).origin, apiKey: "fixture-key" },
            }),
          };
        },
        integrationPut: async () => ({ ok: true }),
        integrationClear: async () => ({ ok: true }),
      },
    });
    const leases = new LeaseTable();
    const lease = leases.grant(
      { profileId: id, provider: "openai-compatible" },
      { kind: "engine", owner: { workerId: "w" } },
    );
    const agent = new https.Agent();
    const httpAgent = new http.Agent();
    const forwarder = createForwarder({
      leases,
      compat,
      compatFill: accounts.fill,
      agent,
      httpAgent,
      upstreams: {},
      compatCa: undefined,
      log: () => {},
      stats: { forwarded: 0, refused: 0, clientClosed: 0, upstreamErrors: 0 },
      vault: {
        credentialFor: async () => ({ ok: false, locked: true }),
        upstream401: () => {},
      },
    });
    const edge = http.createServer((req, res) => {
      res.once("close", () => clientClosed?.());
      forwarder.handleRequest(req, res);
    });
    const port = await listen(edge);
    const call = async (signal?: AbortSignal) => {
      const answer = await fetch(
        `http://127.0.0.1:${port}/compat/v1/chat/completions`,
        {
          method: "POST",
          signal: signal ?? null,
          headers: { authorization: `Bearer ${lease.token}` },
        },
      );
      await answer.text();
      return answer.status;
    };
    try {
      assert.equal(await call(), 200);
      assert.ok(compat.current(id));
      for (const failed of ["locked", "unavailable"] as const) {
        state = failed;
        const before = upstreamCalls;
        assert.equal(await call(), keyed ? 503 : 200);
        assert.equal(upstreamCalls, before + (keyed ? 0 : 1));
        // Simulate edge restart while the vault is still inaccessible.
        compat.clearAll();
        assert.equal(await call(), keyed ? 503 : 200);
        state = "open";
        assert.equal(await call(), 200);
      }
      assert.equal(reads, keyed ? 7 : 0);
      if (keyed) {
        // Both waits start with a warm target. Neither cancellation nor lease
        // revocation during a vault read may authorize a new upstream call.
        for (const action of ["cancel", "revoke"] as const) {
          let release!: () => void;
          let arrived!: () => void;
          const arrival = new Promise<void>((resolve) => {
            arrived = resolve;
          });
          gate = () =>
            new Promise<void>((resolve) => {
              release = resolve;
              arrived();
            });
          const before = upstreamCalls;
          const controller = new AbortController();
          const pending = call(controller.signal);
          await arrival;
          if (action === "cancel") {
            const closed = new Promise<void>((resolve) => {
              clientClosed = resolve;
            });
            controller.abort();
            await assert.rejects(pending);
            await closed;
            clientClosed = undefined;
          } else {
            leases.revoke(lease.leaseId, "session-ended");
          }
          release();
          gate = undefined;
          if (action === "revoke") assert.equal(await pending, 401);
          assert.equal(upstreamCalls, before);
        }
      }
    } finally {
      edge.closeAllConnections();
      upstream.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => edge.close(() => resolve())),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
      agent.destroy();
      httpAgent.destroy();
    }
  });
