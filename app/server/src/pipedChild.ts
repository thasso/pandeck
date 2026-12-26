import type { Readable } from "node:stream";

export type PipedChildEvents = {
  error: [Error];
  exit: [number | null, NodeJS.Signals | null];
  close: [number | null, NodeJS.Signals | null];
};

/** The pipe and lifecycle operations ACP uses, also satisfied by a Node child. */
interface Listen {
  (
    event: "error",
    listener: (...args: PipedChildEvents["error"]) => void,
  ): void;
  (
    event: "exit" | "close",
    listener: (...args: PipedChildEvents["exit"]) => void,
  ): void;
}

export interface PipedChild {
  on: Listen;
  once: Listen;
  off: Listen;
  readonly stdin: {
    on(event: "error", listener: (error: Error) => void): void;
    off(event: "error", listener: (error: Error) => void): void;
    write(bytes: Buffer, callback: (error?: Error | null) => void): boolean;
    end(): void;
    destroy(): void;
  };
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
}
