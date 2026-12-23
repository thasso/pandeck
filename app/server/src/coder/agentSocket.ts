import type { CoderAppStatus, CoderReportFailure } from "@assistant/shared";
import { Socket } from "node:net";

// Coder v2.37.15 agent socket, wire-compatible with storj.io/drpc v0.0.34.
// This client accepts only the unary UpdateAppStatus response (Empty or Error).
const METHOD = "/coder.agentsocket.v1.AgentSocket/UpdateAppStatus";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 160;
const TIMEOUT_MS = 10_000;

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}

function frame(kind: number, id: number, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([kind * 2 + 1, 1, id, ...varint(body.length)]),
    body,
  ]);
}

function readVarint(data: Buffer, start: number, end: number) {
  let value = 0;
  for (let cursor = start; cursor < end; cursor++) {
    const byte = data[cursor]!;
    value += (byte & 127) * 128 ** (cursor - start);
    if (!Number.isSafeInteger(value) || cursor - start >= 7)
      throw new Error("Invalid dRPC varint");
    if (byte < 128) return { value, end: cursor + 1 };
  }
  return undefined;
}

type Result = CoderReportFailure | undefined;

export function updateAppStatus({
  socketPath,
  slug,
  state,
  message,
}: {
  socketPath: string;
  slug: string;
  state: CoderAppStatus;
  message: string;
}): Promise<Result> {
  const slugBytes = Buffer.from(slug);
  const messageBytes = Buffer.from(message).subarray(0, MAX_MESSAGE_BYTES);
  const payload = Buffer.concat([
    Buffer.from([0x0a, ...varint(slugBytes.length)]),
    slugBytes,
    // WORKING is explicitly encoded as enum zero, as measured in the v2.37.15 probe.
    Buffer.from([
      0x10,
      state === "working" ? 0 : 1,
      0x1a,
      ...varint(messageBytes.length),
    ]),
    messageBytes,
  ]);
  const request = Buffer.concat([
    frame(1, 1, Buffer.from(METHOD)),
    frame(2, 2, payload),
    frame(6, 3, Buffer.alloc(0)),
  ]);

  return new Promise((resolve) => {
    const socket = new Socket();
    const timeout = setTimeout(() => finish("timeout"), TIMEOUT_MS);
    timeout.unref();
    let settled = false;
    function finish(result: Result): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    }

    let received: Buffer | undefined;
    let end = 0;
    let cursor = 0;
    let packet: { kind: number; id: number; length: number } | undefined;
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (end + chunk.length > MAX_RESPONSE_BYTES) {
        finish("invalid response");
        return;
      }
      received ??= Buffer.allocUnsafe(MAX_RESPONSE_BYTES);
      chunk.copy(received, end);
      end += chunk.length;
      try {
        while (cursor < end) {
          const header = received[cursor]!;
          const stream = readVarint(received, cursor + 1, end);
          const id = stream && readVarint(received, stream.end, end);
          const length = id && readVarint(received, id.end, end);
          if (!stream || !id || !length) return;
          const next = length.end + length.value;
          if (next > MAX_RESPONSE_BYTES) {
            finish("invalid response");
            return;
          }
          if (next > end) return;
          cursor = next;
          if (header & 0x80) continue; // dRPC control frame

          const kind = (header >> 1) & 63;
          if (
            stream.value !== 1 ||
            id.value === 0 ||
            (kind !== 2 && kind !== 3) ||
            (packet && (packet.kind !== kind || packet.id !== id.value))
          ) {
            finish("invalid response");
            return;
          }
          packet ??= { kind, id: id.value, length: 0 };
          packet.length += length.value;
          if (!(header & 1)) continue;
          // Never publish or log rejection text. Only the eight-byte error-code
          // prefix matters for distinguishing a real Error from a malformed one.
          finish(
            kind === 2 && packet.length === 0
              ? undefined
              : kind === 3 && packet.length >= 8
                ? "rejected"
                : "invalid response",
          );
          return;
        }
      } catch {
        finish("invalid response");
      }
    });
    socket.on("error", () => finish("unavailable"));
    socket.on("close", () => finish("invalid response"));
    socket.once("connect", () => socket.write(request));
    try {
      socket.connect({ path: socketPath });
    } catch {
      finish("unavailable");
    }
  });
}
