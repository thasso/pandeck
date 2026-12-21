import type {
  ClientMessage,
  ServerMessage,
  TimelineCacheDescriptor,
} from "@assistant/shared";
import { createClientId } from "./clientId.ts";
import { devServerHost, withToken } from "./serverOrigin.ts";
import { ServerFrameReader } from "./serverFrames.ts";
import { sessionIdFromPathname } from "./sessionRoutes.ts";
import {
  perfStatsEnabled,
  recordServerMessage,
  recordSessionLoadMark,
  utf8Length,
} from "./perfStats.ts";

type Listener = (msg: ServerMessage) => void;
type StatusListener = (connected: boolean) => void;
type PendingSend =
  | ClientMessage
  | (() => Extract<
      ClientMessage,
      { type: "loadSession" | "openPermanentAssistant" }
    >);

/**
 * How long a page coming back waits for any frame on its open socket before it
 * treats the socket as dead and replaces it. A frame normally arrives within one
 * round trip; a too-short wait only costs an unneeded reconnect.
 */
const LIVENESS_PROBE_TIMEOUT_MS = 1500;

/**
 * Whether a text frame is the `pong` answering probe `id`. Checked on ARRIVAL,
 * so a large frame still inflating ahead of it cannot delay the release.
 */
function answersProbe(data: unknown, id: string): boolean {
  if (typeof data !== "string" || data.length > 256) return false;
  try {
    const msg = JSON.parse(data) as ServerMessage;
    return msg.type === "pong" && msg.id === id;
  } catch {
    return false;
  }
}

/**
 * Thin auto-reconnecting WebSocket wrapper around the server protocol.
 */
export class AssistantSocket {
  private ws: WebSocket | undefined;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<StatusListener>();
  private queue: PendingSend[] = [];
  private reconnectTimer: number | undefined;
  private closed = false;
  /** Set while a liveness probe waits for proof the open socket still works. */
  private probe:
    { id: string; timer: number; trustedInput: boolean } | undefined;
  private removeLifecycleListeners: (() => void) | undefined;
  /**
   * What the CURRENT socket's server last heard about this window. A new
   * connection starts as away, so only a window that is actually watched has
   * anything to say.
   */
  private reportedAttended = false;
  private reportedInteraction = false;

  constructor(private readonly url: string | (() => string)) {}

  connect(): void {
    this.closed = false;
    this.listenForResume();
    // Already have a live (or pending) socket — don't open a second one. A
    // duplicate socket would stay registered as its own viewer server-side, so
    // every broadcast would be delivered twice and dispatched twice (duplicate
    // prompts, responses, commit cards and spinners during a turn).
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.CONNECTING ||
        this.ws.readyState === WebSocket.OPEN)
    )
      return;
    this.open();
  }

  /**
   * Detach and close the current socket (if any). Superseded sockets must have
   * their handlers cleared so a lingering connection can't keep feeding the
   * shared listener set or trigger its own reconnect after being replaced.
   */
  private teardownActiveSocket(): void {
    this.endProbe();
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close();
    } catch {
      // Already closing/closed.
    }
  }

  private open(): void {
    // Never leave a previous socket open alongside a new one.
    this.teardownActiveSocket();
    const ws = new WebSocket(
      typeof this.url === "function" ? this.url() : this.url,
    );
    this.ws = ws;
    this.reportedAttended = false;
    this.reportedInteraction = false;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.emitStatus(true);
      this.sendPresence();
      const pending = this.queue;
      this.queue = [];
      for (const msg of pending) this.send(msg);
    };

    ws.binaryType = "arraybuffer";
    const frames = new ServerFrameReader(
      (raw) => {
        if (this.ws === ws) this.dispatch(raw);
      },
      (error) => {
        if (this.ws !== ws) return;
        // Every later frame builds on the one lost: reconnect and resync.
        console.warn("[socket] unreadable server frame; reconnecting", error);
        ws.close();
      },
    );
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      // Only this probe's own pong proves the connection works now: any
      // other frame may have waited in the event queue since before suspension.
      if (this.probe && answersProbe(event.data, this.probe.id)) {
        this.socketProvedAlive();
        return;
      }
      frames.push(event.data as string | ArrayBuffer);
    };

    ws.onclose = () => {
      // Ignore a superseded socket's close; only the active socket drives
      // status + reconnect.
      if (this.ws !== ws) return;
      this.endProbe();
      this.ws = undefined;
      this.emitStatus(false);
      if (!this.closed) this.scheduleReconnect();
    };

    ws.onerror = () => ws.close();
  }

  private dispatch(raw: string): void {
    // The dev HUD needs the message SIZE and the parse cost, which only exist
    // here (everything downstream sees the parsed object). Measured only
    // while the HUD is on: the UTF-8 count walks the whole frame.
    const measuring = perfStatsEnabled();
    const parseStart = measuring ? performance.now() : 0;
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    // Transport-only; a pong answering a superseded probe proves nothing.
    if (msg.type === "pong") return;
    if (measuring) {
      const parsedAt = performance.now();
      recordServerMessage(msg.type, utf8Length(raw), parsedAt - parseStart);
      if (msg.type === "snapshot")
        recordSessionLoadMark(
          "snapshotParsed",
          msg.snapshot.sessionId,
          parsedAt,
        );
    }
    for (const l of this.listeners) l(msg);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, 1000);
  }

  /**
   * Make sure the socket works NOW: the page came back from the background or
   * the network returned. A suspended phone browser can leave its socket
   * reading as open long after the connection died, and the close only arrives
   * once the OS gives up, so everything sent meanwhile is lost. An open socket
   * is pinged and replaced unless that ping's pong arrives within
   * {@link LIVENESS_PROBE_TIMEOUT_MS}; a pending reconnect runs at once.
   */
  private checkLiveness(): void {
    if (this.closed) return;
    const ws = this.ws;
    if (!ws) {
      if (this.reconnectTimer === undefined) return;
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      this.open();
      return;
    }
    // A socket still connecting settles by itself; one probe at a time.
    if (ws.readyState !== WebSocket.OPEN || this.probe) return;
    const id = createClientId();
    ws.send(JSON.stringify({ type: "ping", id } satisfies ClientMessage));
    const timer = window.setTimeout(() => {
      this.probe = undefined;
      if (this.ws !== ws) return;
      // Detached first, so the dead socket's late close cannot schedule a
      // second reconnect. The status listeners see the held sends as unsent
      // (`unsentRequestIds`); they go out on the new socket.
      this.teardownActiveSocket();
      this.emitStatus(false);
      this.open();
    }, LIVENESS_PROBE_TIMEOUT_MS);
    this.probe = { id, timer, trustedInput: false };
  }

  private socketProvedAlive(): void {
    const trustedInput = this.probe?.trustedInput;
    this.endProbe();
    this.sendPresence();
    if (trustedInput) this.writeInteraction();
    const pending = this.queue;
    this.queue = [];
    for (const msg of pending) this.send(msg);
  }

  private endProbe(): void {
    if (!this.probe) return;
    window.clearTimeout(this.probe.timer);
    this.probe = undefined;
  }

  /**
   * Request ids of the writes still waiting in the send queue. They were never
   * transmitted, so losing the socket did not lose them: they go out on the
   * next one, and their mutations stay pending meanwhile.
   */
  unsentRequestIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const msg of this.queue)
      if (
        typeof msg !== "function" &&
        "requestId" in msg &&
        typeof msg.requestId === "string"
      )
        ids.add(msg.requestId);
    return ids;
  }

  /**
   * Drops the queued, never-sent write `requestId` and answers whether it
   * was there. A write whose outcome was already decided (Task-1652 PR3: a
   * settings action that timed out) must not go out on a later socket.
   */
  withdraw(requestId: string): boolean {
    const index = this.queue.findIndex(
      (msg) =>
        typeof msg !== "function" &&
        "requestId" in msg &&
        msg.requestId === requestId,
    );
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  private listenForResume(): void {
    if (this.removeLifecycleListeners || typeof document === "undefined")
      return;
    const onVisibility = () => {
      this.sendPresence();
      if (document.visibilityState === "visible") this.checkLiveness();
    };
    const onResume = () => this.checkLiveness();
    const onFocusChange = () => this.sendPresence();
    const onInput = (event: Event) => this.sendInteraction(event);
    document.addEventListener("pointerdown", onInput, true);
    document.addEventListener("keydown", onInput, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onResume);
    window.addEventListener("online", onResume);
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    this.removeLifecycleListeners = () => {
      document.removeEventListener("pointerdown", onInput, true);
      document.removeEventListener("keydown", onInput, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onResume);
      window.removeEventListener("online", onResume);
      window.removeEventListener("focus", onFocusChange);
      window.removeEventListener("blur", onFocusChange);
    };
  }

  /**
   * Tell the server when this window starts or stops being visible and
   * focused, so it can skip a finished-turn alert for a session the user is
   * watching. Only CHANGES are sent, against the away state every new
   * connection starts in. Written straight to a working socket and never
   * queued: a stale queued copy could land after a fresh one. A (re)connect
   * and a proven probe re-check it.
   */
  private sendPresence(): void {
    if (typeof document === "undefined") return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.probe) return;
    const visible = document.visibilityState === "visible";
    const focused = document.hasFocus();
    const attended = visible && focused;
    if (attended === this.reportedAttended) return;
    this.reportedAttended = attended;
    ws.send(
      JSON.stringify({
        type: "clientPresence",
        visible,
        focused,
      } satisfies ClientMessage),
    );
  }

  private sendInteraction(event: Event): void {
    if (!event.isTrusted || this.reportedInteraction) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.probe) {
      // This evidence belongs to this probe only, not the reconnect queue.
      this.probe.trustedInput = true;
      return;
    }
    this.writeInteraction();
  }

  private writeInteraction(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.reportedInteraction)
      return;
    try {
      ws.send(
        JSON.stringify({ type: "userInteraction" } satisfies ClientMessage),
      );
      this.reportedInteraction = true;
    } catch {
      // The write didn't happen, so this socket's next input can still count.
    }
  }

  send(msg: PendingSend): void {
    // While a probe is out the socket may be dead: hold sends until it answers
    // or is replaced, so nothing is written into a connection nobody reads.
    if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.probe) {
      // A view chooses and pins its optional cache base on the socket that
      // actually sends it, not while its command is waiting in the queue.
      this.ws.send(JSON.stringify(typeof msg === "function" ? msg() : msg));
    } else {
      this.queue.push(msg);
    }
  }

  onMessage(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(connected: boolean): void {
    for (const l of this.statusListeners) l(connected);
  }

  dispose(): void {
    this.closed = true;
    this.removeLifecycleListeners?.();
    this.removeLifecycleListeners = undefined;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.teardownActiveSocket();
  }
}

export function defaultSocketUrl(
  timelineCache?: TimelineCacheDescriptor,
  /** Open on the address bar's session. A side panel's connection never does. */
  routed = true,
): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const route = routed ? initialSessionRouteQuery(timelineCache) : "";
  // In dev the page is served by Vite (e.g. :5173) and `/ws` is proxied to the
  // server. Connect straight to the server instead, so a Vite restart or crash
  // can't sever the live agent connection — the server keeps running and the
  // socket just reconnects to it. Override the port/host with VITE_SERVER_ORIGIN,
  // or opt into the proxy with VITE_SERVER_PROXY (see `devServerHost`).
  // In prod the server serves the page itself, so the same origin is correct.
  if (import.meta.env.DEV) {
    return withToken(`${proto}://${devServerHost()}/ws${route}`);
  }
  return withToken(`${proto}://${location.host}/ws${route}`);
}

function initialSessionRouteQuery(
  timelineCache?: TimelineCacheDescriptor,
): string {
  const id = sessionIdFromPathname(location.pathname);
  if (!id) return "";
  const params = new URLSearchParams({ sessionId: id });
  if (
    timelineCache &&
    timelineCache.entryCount > 0 &&
    timelineCache.lastEntryId !== null &&
    timelineCache.lastEntrySeq !== null
  ) {
    params.set("tlv", String(timelineCache.projectionVersion));
    params.set("tlst", String(timelineCache.startIndex));
    params.set("tlc", String(timelineCache.entryCount));
    params.set("tlid", timelineCache.lastEntryId);
    params.set("tls", String(timelineCache.lastEntrySeq));
    params.set("tlf", timelineCache.fingerprint);
  }
  return `?${params.toString()}`;
}
