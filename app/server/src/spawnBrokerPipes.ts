import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { PipedChild, PipedChildEvents } from "./pipedChild.ts";
import {
  PIPE_CHUNK_BYTES,
  PIPE_LAUNCH_MS,
  PIPE_SETTLE_MS,
} from "./spawnBrokerPipesScript.ts";

export type PipedLaunch = Readonly<{
  file: string;
  args: readonly string[];
  cwd: string;
  home: string;
}>;

type Which = "stdout" | "stderr";
type Command =
  | { pipe: "open"; spec: PipedLaunch }
  | { pipe: "admit" | "end" }
  | { pipe: "stop"; force: boolean }
  | { pipe: "input"; data: string }
  | { pipe: "credit"; which: Which };

export type PipedReply = { id: number } & (
  | { pipe: "group"; pid: number }
  | { pipe: "active" | "exited" | "groupGone" | "fault" | "written" }
  | { pipe: "data"; which: Which; data: string }
  | { pipe: "eof"; which: Which }
  | ({ pipe: "done" } & PipedReceipt)
);

type PipedReceipt = Readonly<{
  quiet: boolean;
  failed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
}>;

type Wire = {
  send: (msg: Command) => void;
  release: () => void;
};

const MAX_INPUT_BYTES = 4 * 1024 * 1024 + 1;
const MAX_INPUT_WRITES = 128;
const INPUT_TIMEOUT_MS = 5_000;

function failure() {
  return new Error("Brokered piped process failed.");
}

/** A bounded write queue. Completion is the broker's child-pipe callback. */
class Input extends EventEmitter<{ error: [Error] }> {
  private readonly queue: Array<{
    bytes: Buffer;
    done: (error?: Error | null) => void;
  }> = [];
  private queued = 0;
  private offset = 0;
  private awaiting = 0;
  private timer: NodeJS.Timeout | undefined;
  private active = false;
  private ending = false;
  private closed = false;

  constructor(
    private readonly wire: Wire,
    private readonly stop: () => void,
  ) {
    super();
  }

  write(bytes: Buffer, done: (error?: Error | null) => void): boolean {
    if (this.closed || this.ending) {
      queueMicrotask(() => done(failure()));
      return false;
    }
    if (
      !Buffer.isBuffer(bytes) ||
      this.queued + bytes.length > MAX_INPUT_BYTES ||
      this.queue.length >= MAX_INPUT_WRITES
    ) {
      // Do not invoke user callbacks or close the run from inside write().
      queueMicrotask(() => done(failure()));
      this.destroy();
      return false;
    }
    this.queue.push({ bytes, done });
    this.queued += bytes.length;
    this.timer ??= setTimeout(() => this.destroy(), INPUT_TIMEOUT_MS);
    this.pump();
    return this.queued < PIPE_CHUNK_BYTES;
  }

  ready() {
    this.active = true;
    this.pump();
  }

  written() {
    if (!this.awaiting || this.closed) return;
    this.offset += this.awaiting;
    this.awaiting = 0;
    this.pump();
  }

  private pump() {
    if (!this.active || this.awaiting || this.closed) return;
    while (this.queue[0]?.bytes.length === this.offset) {
      const head = this.queue.shift()!;
      this.queued -= head.bytes.length;
      this.offset = 0;
      queueMicrotask(() => head.done());
    }
    const head = this.queue[0];
    if (head) {
      const chunk = head.bytes.subarray(
        this.offset,
        this.offset + PIPE_CHUNK_BYTES,
      );
      this.awaiting = chunk.length;
      this.wire.send({ pipe: "input", data: chunk.toString("base64") });
    } else {
      clearTimeout(this.timer);
      this.timer = undefined;
      if (this.ending) {
        this.close();
        this.wire.send({ pipe: "end" });
      }
    }
  }

  end() {
    this.ending = true;
    this.pump();
  }

  destroy() {
    if (this.closed) return;
    this.close();
    this.stop();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.queue.splice(0);
    this.queued = this.awaiting = this.offset = 0;
    for (const { done } of pending) queueMicrotask(() => done(failure()));
  }
}

/** One credit per pipe, granted by Readable as its own buffer is consumed. */
class Output extends Readable {
  private active = false;
  private waiting = false;
  private ended = false;

  constructor(
    private readonly which: Which,
    private readonly wire: Wire,
    private readonly stop: () => void,
  ) {
    super({ highWaterMark: PIPE_CHUNK_BYTES });
  }

  ready() {
    this.active = true;
    if (this.waiting && !this.destroyed) this.credit();
  }

  override _read() {
    if (this.ended || this.waiting) return;
    this.waiting = true;
    if (this.active) this.credit();
  }

  private credit() {
    this.wire.send({ pipe: "credit", which: this.which });
  }

  data(data: string) {
    if (this.destroyed || this.ended) return;
    if (!this.waiting || data.length > Math.ceil(PIPE_CHUNK_BYTES / 3) * 4) {
      this.stop();
      return;
    }
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > PIPE_CHUNK_BYTES) {
      this.stop();
      return;
    }
    this.waiting = false;
    this.push(bytes);
  }

  eof() {
    if (this.ended) return;
    this.ended = true;
    this.push(null);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    if (!this.ended) this.stop();
    done(error);
  }
}

export class BrokerPipedChild
  extends EventEmitter<PipedChildEvents>
  implements PipedChild
{
  readonly stdin: Input;
  readonly stdout: Output;
  readonly stderr: Output;
  readonly done: Promise<PipedReceipt>;
  private resolve!: (receipt: PipedReceipt) => void;
  private timer: NodeJS.Timeout | undefined;
  private phase: "new" | "sent" | "owned" | "active" | "done" = "new";
  private stopLevel = 0;
  private settling = false;
  private pgid: number | undefined;

  constructor(wire: Wire, spec: PipedLaunch) {
    super();
    this.wire = wire;
    const stop = () => this.kill("SIGTERM");
    this.stdin = new Input(wire, stop);
    this.stdout = new Output("stdout", wire, stop);
    this.stderr = new Output("stderr", wire, stop);
    this.done = new Promise((resolve) => (this.resolve = resolve));
    this.timer = setTimeout(stop, PIPE_LAUNCH_MS);
    queueMicrotask(() => {
      if (this.phase !== "new") return;
      if (this.stopLevel)
        this.finish({ quiet: true, failed: true, code: null, signal: null });
      else {
        this.phase = "sent";
        wire.send({ pipe: "open", spec });
      }
    });
  }

  private readonly wire: Wire;

  kill(signal: "SIGTERM" | "SIGKILL"): boolean {
    if (this.phase === "done") return false;
    const level = signal === "SIGKILL" ? 2 : 1;
    if (this.stopLevel >= level) return true;
    this.stopLevel = level;
    this.stdin.close();
    this.armSettle();
    if (this.phase !== "new")
      this.wire.send({ pipe: "stop", force: level === 2 });
    return true;
  }

  receive(msg: PipedReply) {
    if (this.phase === "done") return;
    switch (msg.pipe) {
      case "group":
        if (
          this.phase !== "sent" ||
          !Number.isSafeInteger(msg.pid) ||
          msg.pid <= 1
        )
          return;
        this.pgid = msg.pid;
        this.phase = "owned";
        // Record ownership before authorizing the helper to release the gate.
        if (!this.stopLevel) this.wire.send({ pipe: "admit" });
        break;
      case "active":
        if (this.phase !== "owned" || this.stopLevel) return;
        this.phase = "active";
        clearTimeout(this.timer);
        this.timer = undefined;
        this.stdout.ready();
        this.stderr.ready();
        this.stdin.ready();
        break;
      case "groupGone":
        this.pgid = undefined;
        break;
      case "exited":
        this.armSettle();
        break;
      case "fault":
        this.kill("SIGKILL");
        break;
      case "written":
        this.stdin.written();
        break;
      case "eof":
        this[msg.which].eof();
        break;
      case "data":
        this[msg.which].data(msg.data);
        break;
      case "done":
        if (!msg.quiet) this.killRecordedGroup();
        this.finish({
          quiet: msg.quiet,
          failed: msg.failed || !!this.stopLevel,
          code: msg.code,
          signal: msg.signal,
        });
        break;
    }
  }

  lost() {
    if (this.phase === "done") return;
    this.killRecordedGroup();
    // Even ESRCH cannot substitute for the leader/pipe receipt that was lost.
    this.finish({
      quiet: this.phase === "new",
      failed: true,
      code: null,
      signal: null,
    });
  }

  private armSettle() {
    if (this.settling) return;
    this.settling = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lost(), PIPE_SETTLE_MS);
  }

  private killRecordedGroup() {
    const pgid = this.pgid;
    this.pgid = undefined;
    if (pgid === undefined) return;
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already absent or unconfirmed. Neither turns a lost receipt into quiet.
    }
  }

  private finish(receipt: PipedReceipt) {
    clearTimeout(this.timer);
    this.pgid = undefined;
    this.phase = "done";
    this.wire.release();
    this.stdin.close();
    if (receipt.failed || !receipt.quiet) {
      this.stdout.destroy();
      this.stderr.destroy();
    }
    this.resolve(receipt);
    if ((receipt.failed || !receipt.quiet) && this.listenerCount("error"))
      this.emit("error", failure());
    if (receipt.code !== null || receipt.signal !== null)
      this.emit("exit", receipt.code, receipt.signal);
    this.emit("close", receipt.code, receipt.signal);
  }
}
