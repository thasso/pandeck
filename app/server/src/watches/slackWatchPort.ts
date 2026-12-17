import type {
  SlackWatchAnswer,
  SlackWatchRequest,
} from "../slackWatchContract.ts";

interface SlackWatchPort {
  /** The current connection object, never a credential or a registry identifier. */
  peer(): object | "unsupported" | undefined;
  call(
    peer: object,
    request: SlackWatchRequest,
    signal: AbortSignal,
  ): Promise<SlackWatchAnswer>;
}

let port: SlackWatchPort | undefined;

export function installSlackWatchPort(next: SlackWatchPort): () => void {
  port = next;
  return () => {
    if (port === next) port = undefined;
  };
}

export function slackWatchPort(): SlackWatchPort | undefined {
  return port;
}
