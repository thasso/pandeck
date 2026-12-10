/**
 * `remoteForgejo.ts` (Task-1607): a busy gateway is asked again for a GET
 * only, an edge before 1.8 is never called, a refusal reads as its fixed
 * text, the large pool holds back a third large call, and uninstall ends
 * waiting calls. The link is a stub; nothing leaves the process.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type {
  ForgejoGatewayAnswer,
  ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import {
  ForgejoGatewayError,
  forgejoGatewayTransport,
  installRemoteForgejo,
  type RemoteForgejoHandle,
  type RemoteForgejoResult,
} from "./remoteForgejo.ts";

const ANSWER: ForgejoGatewayAnswer = {
  status: 200,
  totalCount: null,
  location: null,
  body: Buffer.from("{}"),
  truncated: false,
  login: "alice",
};

const request = (
  fields: Partial<ForgejoGatewayRequest> = {},
): ForgejoGatewayRequest => ({
  instance: "https://git.example.test",
  method: "GET",
  path: "/user",
  query: {},
  mode: "json",
  ...fields,
});

let handle: RemoteForgejoHandle | undefined;
afterEach(() => {
  handle?.uninstall();
  handle = undefined;
});

function install(
  answer: (
    request: ForgejoGatewayRequest,
    maxBodyBytes: number,
  ) => Promise<RemoteForgejoResult>,
) {
  const calls: Array<{ request: ForgejoGatewayRequest; maxBodyBytes: number }> =
    [];
  handle = installRemoteForgejo(
    {
      call(request, maxBodyBytes) {
        calls.push({ request, maxBodyBytes });
        return answer(request, maxBodyBytes);
      },
    },
    { limits: { busyRetryMs: [1, 1, 1] } },
  );
  handle.connected(true);
  const transport = forgejoGatewayTransport();
  assert.ok(transport);
  return { calls, transport };
}

const failsWith = (code: string) => (err: unknown) =>
  err instanceof ForgejoGatewayError && err.code === code;

test("a busy GET is asked again and then answers; the login is recorded", async () => {
  let busy = 2;
  const { calls, transport } = install(() =>
    Promise.resolve(
      busy-- > 0
        ? { ok: false, code: "forgejo_busy" }
        : { ok: true, answer: ANSWER },
    ),
  );
  assert.equal(transport.login, null);
  assert.equal(await transport.send(request()), ANSWER);
  assert.equal(calls.length, 3);
  assert.equal(transport.login, "alice");
});

test("a busy write is never repeated", async () => {
  const { calls, transport } = install(() =>
    Promise.resolve({ ok: false, code: "forgejo_busy" }),
  );
  await assert.rejects(
    transport.send(request({ method: "POST", path: "/repos/a/b/pulls" })),
    failsWith("forgejo_busy"),
  );
  assert.equal(calls.length, 1);
});

test("an edge before 1.8 is never called, and its text says to update the gateway", async () => {
  const { calls, transport } = install(() =>
    Promise.resolve({ ok: true, answer: ANSWER }),
  );
  handle?.connected(false);
  await assert.rejects(
    transport.send(request()),
    (err: unknown) =>
      failsWith("unknown_method")(err) &&
      /update the gateway/.test((err as Error).message),
  );
  assert.equal(calls.length, 0);
});

test("the link's unknown_method marks the edge old for later calls", async () => {
  const { calls, transport } = install(() =>
    Promise.resolve({ ok: false, code: "unknown_method" }),
  );
  await assert.rejects(transport.send(request()), failsWith("unknown_method"));
  await assert.rejects(transport.send(request()), failsWith("unknown_method"));
  assert.equal(calls.length, 1);
});

test("an unknown code reads as a plain refusal, never the gateway's text", async () => {
  const { transport } = install(() =>
    Promise.resolve({ ok: false, code: "something_new" }),
  );
  await assert.rejects(
    transport.send(request()),
    (err: unknown) =>
      failsWith("refused")(err) &&
      (err as Error).message === "The gateway refused the Forgejo request.",
  );
});

test("each call's body bound follows its kind", async () => {
  const { calls, transport } = install(() =>
    Promise.resolve({ ok: true, answer: ANSWER }),
  );
  await transport.send(request());
  await transport.send(request({ path: "/repos/a/b/contents/x" }));
  await transport.send(
    request({ path: "/a/b/raw/x", mode: "bytes", maxBytes: 1234 }),
  );
  assert.deepEqual(
    calls.map((c) => c.maxBodyBytes),
    [16 * 1024 * 1024, 40 * 1024 * 1024, 1234],
  );
});

test("a third large call waits for a large slot; uninstall ends it", async () => {
  const pending: Array<(result: RemoteForgejoResult) => void> = [];
  const { calls, transport } = install(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  const large = () =>
    transport.send(
      request({ path: "/a/b/raw/x", mode: "bytes", maxBytes: 10 }),
    );
  const first = large();
  const second = large();
  const third = large();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  // An ordinary call still gets a general slot.
  void transport.send(request()).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 3);

  pending[0]?.({ ok: true, answer: ANSWER });
  assert.equal(await first, ANSWER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 4);

  handle?.uninstall();
  handle = undefined;
  for (const settle of pending.splice(1))
    settle({ ok: false, code: "aborted" });
  await assert.rejects(second, failsWith("gateway_unavailable"));
  await assert.rejects(third, failsWith("gateway_unavailable"));
  assert.equal(forgejoGatewayTransport(), null);
});
