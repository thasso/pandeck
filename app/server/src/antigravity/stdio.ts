import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Buffer } from "node:buffer";
import { malformed, record } from "./protocol.ts";

export const MAX_FRAME = 4 * 1024 * 1024;

export function frameLimitError(): Error {
  return new Error("Antigravity ACP message exceeds the frame limit.");
}
const WIRE_VERSION = "2.0";
type RpcId = string | number;
type Params = Record<string, unknown>;
type Pending = {
  method: string;
  receive: (result: Params) => void;
  reject: (error: Error) => void;
};

function transportError(): Error {
  return new Error("Antigravity ACP transport failed.");
}

function rpcError(code: number): Error {
  if (code === -32000) return new Error("Antigravity CLI login required.");
  if (code === -32002) return new Error("Antigravity session was not found.");
  return new Error("Antigravity ACP request failed.");
}

function frame(message: object): Buffer {
  const json = JSON.stringify({ jsonrpc: WIRE_VERSION, ...message });
  if (Buffer.byteLength(json) > MAX_FRAME) {
    throw frameLimitError();
  }
  return Buffer.from(json + "\n");
}

function rpcId(value: unknown): value is RpcId {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

/** One owner for a piped child. Only complete lines are decoded and dispatched. */
export class AcpStdio {
  private readonly pending = new Map<number, Pending>();
  private readonly decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  private tail = Buffer.alloc(0);
  private used = 0;
  private nextId = 0;
  private ending = false;
  private exited = false;
  private readonly exitReceipt: Promise<void>;
  private failure: Error | undefined;
  private cleanup: Promise<void> | undefined;
  private writeTimer: NodeJS.Timeout | undefined;
  private queuedBytes = 0;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly controlMs: number,
    private readonly graceMs: number,
    private readonly incoming: (
      method: string,
      params: unknown,
      id: RpcId | undefined,
    ) => void,
  ) {
    this.exitReceipt = new Promise((resolve) => {
      const onExit = () => {
        this.exited = true;
        if (!this.ending) this.retire(transportError());
        clearTimeout(this.writeTimer);
        this.tail = Buffer.alloc(0);
        resolve();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      child.once("exit", onExit);
      // Spawn failures have a close event and no exit event.
      child.once("close", () => {
        if (!this.exited) onExit();
        child.off("exit", onExit);
      });
    });
    // Keep error handlers on all pipes until close, including during destroy.
    child.once("close", () => {
      child.off("error", this.onError);
      child.stdin.off("error", this.onError);
      child.stdout.off("error", this.onError);
      child.stdout.off("data", this.onData);
      child.stdout.off("end", this.onEnd);
      child.stderr.off("error", this.onError);
    });
    child.on("error", this.onError);
    child.stdin.on("error", this.onError);
    child.stdout.on("error", this.onError);
    child.stdout.on("data", this.onData);
    child.stdout.once("end", this.onEnd);
    child.stderr.on("error", this.onError);
    child.stderr.resume();
  }

  get error(): Error | undefined {
    return this.failure;
  }

  request<T>(
    method: string,
    params: Params,
    ms: number,
    decode: (result: Params) => T,
    onReject?: (error: Error) => void,
  ): Promise<T> {
    if (this.failure) throw this.failure;
    const id = ++this.nextId;
    // Encode before registering a waiter. Local oversize input never goes out.
    const data = frame({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => this.retire(new Error("Antigravity ACP request timed out.")),
        ms,
      );
      // Decode at the message's position in the wire stream, not after the
      // rest of this read buffer's notifications have been processed.
      this.pending.set(id, {
        method,
        receive(result) {
          clearTimeout(timer);
          resolve(decode(result));
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
          onReject?.(error);
        },
      });
      this.write(data);
    });
  }

  notify(method: string, params: Params): void {
    this.write(frame({ method, params }));
  }

  reply(
    id: RpcId,
    body: { result: Params } | { error: { code: number; message: string } },
  ): void {
    this.write(frame({ id, ...body }));
  }

  retire(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.tail = Buffer.alloc(0);
    this.used = 0;
    clearTimeout(this.writeTimer);
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    // An unsolicited failure can happen without any caller awaiting a turn.
    void this.shutdown(false).catch(() => undefined);
  }

  shutdown(graceful: boolean): Promise<void> {
    this.cleanup ??= Promise.resolve().then(async () => {
      this.ending = true;
      if (this.exited) return;
      try {
        this.child.stdin.end();
      } catch {
        this.onError();
      }
      if (graceful && !this.failure && (await this.waitForExit())) return;
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (this.exited) return;
        try {
          this.child.kill(signal);
        } catch {
          // Still attempt escalation and require an exit receipt.
        }
        if (await this.waitForExit()) return;
      }
      throw new Error("Antigravity child did not exit after termination.");
    });
    return this.cleanup;
  }

  private async waitForExit(): Promise<boolean> {
    if (this.exited) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.exitReceipt.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.graceMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private readonly onError = () => this.retire(transportError());

  private readonly onEnd = () => {
    if (this.used !== 0) this.retire(malformed());
    else if (!this.ending) this.retire(transportError());
  };

  private write(data: Buffer): void {
    if (this.failure || this.ending) return;
    // Node queues writes when the pipe is full. Bound both the queued bytes
    // and how long we wait for the queue to drain, even for one-way replies.
    if (this.queuedBytes + data.length > MAX_FRAME + 1) {
      this.retire(transportError());
      return;
    }
    this.queuedBytes += data.length;
    this.writeTimer ??= setTimeout(
      () => this.retire(transportError()),
      this.controlMs,
    );
    try {
      this.child.stdin.write(data, (error) => {
        this.queuedBytes -= data.length;
        if (this.queuedBytes === 0) {
          clearTimeout(this.writeTimer);
          this.writeTimer = undefined;
        }
        if (error) this.onError();
      });
    } catch {
      this.onError();
    }
  }

  private readonly onData = (chunk: Buffer) => {
    if (this.failure) return;
    try {
      for (let start = 0; start < chunk.length && !this.failure;) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(
          start,
          newline === -1 ? chunk.length : newline,
        );
        const length = this.used + part.length;
        if (length > MAX_FRAME) throw malformed();
        if (this.used > 0 || newline === -1) {
          if (length > this.tail.length) {
            const grown = Buffer.allocUnsafe(
              Math.min(MAX_FRAME, Math.max(length, this.tail.length * 2)),
            );
            this.tail.copy(grown, 0, 0, this.used);
            this.tail = grown;
          }
          part.copy(this.tail, this.used);
          this.used = length;
        }
        if (newline === -1) break;
        const line = this.used > 0 ? this.tail.subarray(0, this.used) : part;
        this.used = 0;
        this.dispatch(record(JSON.parse(this.decoder.decode(line))));
        start = newline + 1;
      }
    } catch {
      this.retire(malformed());
    }
  };

  private dispatch(msg: Params | undefined): void {
    if (!msg || msg.jsonrpc !== WIRE_VERSION) throw malformed();
    const { method, params, id, result, error } = msg;
    if ("method" in msg) {
      if (
        typeof method !== "string" ||
        !method ||
        "result" in msg ||
        "error" in msg ||
        ("id" in msg && !rpcId(id)) ||
        (params !== undefined && !record(params) && !Array.isArray(params))
      ) {
        throw malformed();
      }
      // Agent-initiated requests have their own ID namespace.
      this.incoming(method, params, rpcId(id) ? id : undefined);
      return;
    }
    if (
      !(rpcId(id) || id === null) ||
      "params" in msg ||
      "result" in msg === "error" in msg
    ) {
      throw malformed();
    }
    const outcome = record(result);
    const problem = record(error);
    const code = problem?.code;
    if (
      !outcome &&
      !(
        typeof code === "number" &&
        Number.isInteger(code) &&
        typeof problem?.message === "string"
      )
    ) {
      throw malformed();
    }
    // Valid late or unrelated responses cannot settle a different request.
    const waiter = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!waiter || typeof id !== "number") return;
    if (outcome || (code === -32002 && waiter.method === "session/close")) {
      // A malformed result decoder can throw. Leave that waiter registered
      // until retirement so it still receives the fixed transport failure.
      waiter.receive(outcome ?? {});
      this.pending.delete(id);
    } else if (typeof code === "number") {
      this.pending.delete(id);
      waiter.reject(rpcError(code));
    }
  }
}
