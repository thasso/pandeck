import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { Socket } from "node:net";
import { clearTimeout, setTimeout } from "node:timers";
import { vi } from "vitest";

/** A complete, ordinary request gets one closing refusal, with no 100. */
export async function assertClosingExpectationRefusal(
  closed: Promise<number>,
  received: () => string,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const closedWithinBound = await Promise.race([
      closed.then((ms) => ms <= 1_250),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), 1_250);
      }),
    ]);
    const text = received();
    assert.deepEqual(
      {
        statuses: text.match(/^HTTP\/1\.1 \d{3}/gm),
        closing: /\r\nconnection: close\r\n/i.test(text),
        closedWithinBound,
      },
      { statuses: ["HTTP/1.1 417"], closing: true, closedWithinBound: true },
    );
  } finally {
    clearTimeout(timeout);
  }
}

/** Drive the registered event without delivering any bytes to an HTTP parser. */
export function assertTransferExpectationGuard(
  server: EventEmitter,
  socket: Socket,
  isHeld: (req: http.IncomingMessage) => boolean,
): void {
  const destroy = vi.spyOn(socket, "destroy");
  const socketTimeout = vi.spyOn(socket, "setTimeout");
  const timers = vi.spyOn(globalThis, "setTimeout");
  const request = (url: string) => {
    const req = new http.IncomingMessage(socket);
    req.method = "PUT";
    req.url = url;
    const reads = [
      vi.spyOn(req, "read"),
      vi.spyOn(req, "resume"),
      vi.spyOn(req, "pipe"),
    ];
    const writeHead =
      vi.fn<(status: number, headers: http.OutgoingHttpHeaders) => void>();
    const res = Object.assign(new EventEmitter(), {
      writeHead,
      writeContinue: vi.fn(),
      end: vi.fn(),
    });
    const emit = () => {
      assert.equal(
        server.emit("checkExpectation", req, res),
        true,
        "handler registered",
      );
      for (const read of reads) assert.equal(read.mock.calls.length, 0);
      assert.equal(req.listenerCount("data"), 0);
      assert.equal(res.writeContinue.mock.calls.length, 0);
    };
    return { req, res, writeHead, emit };
  };
  try {
    const first = request("/mcp-transfer/fixture");
    first.emit();
    assert.equal(first.writeHead.mock.calls.length, 1);
    const [status, headers] = first.writeHead.mock.calls[0]!;
    assert.equal(status, 417);
    assert.equal(headers.connection, "close");
    assert.equal(first.res.end.mock.calls.length, 1);
    assert.equal(isHeld(first.req), true, "refusal owns the transfer socket");
    assert.equal(destroy.mock.calls.length, 0, "first reply is still active");

    const parked = request("/mcp");
    const armed = timers.mock.calls.length;
    parked.emit();
    assert.equal(parked.writeHead.mock.calls.length, 0);
    assert.equal(parked.res.end.mock.calls.length, 0);
    assert.equal(destroy.mock.calls.length, 0, "leave the active reply alone");
    assert.equal(timers.mock.calls.length, armed);
    assert.equal(socketTimeout.mock.calls.length, 0);

    first.res.emit("finish");
    const done = request("/mcp");
    const finishing = timers.mock.calls.length;
    done.emit();
    assert.equal(done.writeHead.mock.calls.length, 0);
    assert.equal(done.res.end.mock.calls.length, 0);
    assert.equal(destroy.mock.calls.length, 1, "end a transfer-done socket");
    assert.equal(timers.mock.calls.length, finishing);
    assert.equal(socketTimeout.mock.calls.length, 0);
  } finally {
    destroy.mockRestore();
    socketTimeout.mockRestore();
    timers.mockRestore();
  }
}
