import type {
  GmailWatchAnswer,
  GmailWatchRequest,
} from "../gmailWatchContract.ts";

interface GmailWatchPort {
  /** The current connection object, never a credential or a registry identifier. */
  peer(): object | "unsupported" | undefined;
  call(
    peer: object,
    request: GmailWatchRequest,
    signal: AbortSignal,
  ): Promise<GmailWatchAnswer>;
}

let port: GmailWatchPort | undefined;

export function installGmailWatchPort(next: GmailWatchPort): () => void {
  port = next;
  return () => {
    if (port === next) port = undefined;
  };
}

export function gmailWatchPort(): GmailWatchPort | undefined {
  return port;
}
