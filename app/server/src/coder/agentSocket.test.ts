import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import { updateAppStatus } from "./agentSocket.ts";

// v2.37.15 proto + E1 Go dRPC v0.0.34 probe, not the production encoder.
const INVOKE = Buffer.from(
  "030101312f636f6465722e6167656e74736f636b65742e76312e4167656e74536f636b65742f557064617465417070537461747573",
  "hex",
);
const CLOSE_SEND = Buffer.from("0d010300", "hex");
const WORKING = Buffer.from(
  "050102220a0770616e6465636b10001a1567656e6572696320636f756e74206d657373616765",
  "hex",
);
const IDLE = Buffer.from(
  "050102220a0770616e6465636b10011a1567656e6572696320636f756e74206d657373616765",
  "hex",
);
const SUCCESS = Buffer.from("050101000d010200", "hex");
const REFUSAL = Buffer.from(
  "07010121000000000000000073796e7468657469632068616e646c6572207265667573616c",
  "hex",
);

const dirs: string[] = [];
const close: Array<() => Promise<void>> = [];
function testPath() {
  const dir = mkdtempSync(join(tmpdir(), "pa-coder-"));
  dirs.push(dir);
  return join(dir, "agent.sock");
}

afterEach(async () => {
  vi.useRealTimers();
  for (const stop of close.splice(0)) await stop();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function peer(
  requestLength = INVOKE.length + WORKING.length + CLOSE_SEND.length,
) {
  const socketPath = testPath();
  const peers = new Set<Socket>();
  const { promise: request, resolve } = deferred<{
    bytes: Buffer;
    socket: Socket;
  }>();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => peers.delete(socket));
    const chunks: Buffer[] = [];
    let length = 0;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= requestLength)
        resolve({ bytes: Buffer.concat(chunks), socket });
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  close.push(async () => {
    for (const socket of peers) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return { socketPath, request };
}

function send(
  socketPath: string,
  state: "working" | "idle" = "working",
  message = "generic count message",
) {
  return updateAppStatus({ socketPath, slug: "pandeck", state, message });
}

test.each([
  ["working", WORKING],
  ["idle", IDLE],
] as const)(
  "writes measured %s bytes and closes after success",
  async (state, payload) => {
    const { socketPath, request } = await peer();
    const result = send(socketPath, state);
    const { bytes, socket } = await request;
    expect(bytes).toEqual(Buffer.concat([INVOKE, payload, CLOSE_SEND]));
    const closed = once(socket, "close");
    socket.write(SUCCESS);
    expect(await result).toBeUndefined();
    await closed;
  },
);

test("caps the count message at 160 bytes", async () => {
  const payload = Buffer.concat([
    Buffer.from("050102ae010a0770616e6465636b10001aa001", "hex"),
    Buffer.alloc(160, "x"),
  ]);
  const { socketPath, request } = await peer(
    INVOKE.length + payload.length + CLOSE_SEND.length,
  );
  const result = send(socketPath, "working", "x".repeat(500));
  const { bytes, socket } = await request;
  expect(bytes).toEqual(Buffer.concat([INVOKE, payload, CLOSE_SEND]));
  socket.write(SUCCESS);
  expect(await result).toBeUndefined();
});

test("recognizes the measured refusal without surfacing its body", async () => {
  const { socketPath, request } = await peer();
  const result = send(socketPath);
  const { socket } = await request;
  socket.write(REFUSAL);
  expect(await result).toBe("rejected");
});

test("accepts fragmented frames and ignores control frames", async () => {
  const { socketPath, request } = await peer();
  const result = send(socketPath);
  const { socket } = await request;
  // Control packet (stream 0), Message not-done (stream 1), then done.
  for (const bytes of ["8100", "0103aabbcc04", "01010005", "010100"]) {
    await new Promise<void>((resolve, reject) => {
      socket.write(Buffer.from(bytes, "hex"), (error?: Error | null) =>
        error ? reject(error) : resolve(),
      );
    });
  }
  expect(await result).toBeUndefined();
});

test.each([
  ["peer closes", ""],
  ["unfinished packet changes message id", "0401010005010200"],
  ["truncated Error body", "07010103000000"],
  ["nonempty Empty response", "0501010100"],
  ["malformed length varint", "050101ffffffffffffffffffff"],
  ["oversized length before a body arrives", "040101808004"],
  [
    "control frames exceed the aggregate budget",
    ("810001808002" + "00".repeat(32_768)).repeat(2),
  ],
])("fails safely when %s", async (_scenario, hex) => {
  const { socketPath, request } = await peer();
  const result = send(socketPath);
  const { socket } = await request;
  if (hex) socket.write(Buffer.from(hex, "hex"));
  else socket.end();
  expect(await result).toBe("invalid response");
});

test("reports a missing local socket as unavailable", async () => {
  expect(await send(testPath())).toBe("unavailable");
});

test("partial bytes do not extend the absolute timeout, and settlement closes the socket", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { socketPath, request } = await peer();
  const settled = vi.fn();
  const result = send(socketPath).then(settled);
  const { socket } = await request;
  const closed = once(socket, "close");
  await vi.advanceTimersByTimeAsync(9_000);
  await new Promise<void>((resolve) =>
    socket.write(Buffer.from([0x05]), () => resolve()),
  );
  await vi.advanceTimersByTimeAsync(999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(settled).toHaveBeenCalledExactlyOnceWith("timeout");
  await closed;
});
