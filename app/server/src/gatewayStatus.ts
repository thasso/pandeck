/**
 * The credential gateway's connection state as app status (`gatewayStatus`,
 * Task-1383 D3): the installed link's `unreachable`, `incompatible` and
 * `revoked` reach every browser, replayed on connect and broadcast on change.
 * Connected, connecting and no link at all are `ok`.
 *
 * In gateway client mode the message also carries `client`: whether the link
 * is connected and the gateway page's origin, so first run can say it is
 * waiting for the gateway's accounts and link to where they are connected
 * (`docs/onboarding.md`).
 */
import type {
  GatewayClientStatus,
  GatewayStatusState,
  ServerMessage,
} from "@assistant/shared";
import {
  installedGatewayLink,
  type GatewayConnectionState,
  type GatewayLink,
} from "./gatewayLink.ts";

type GatewayStatusMessage = Extract<ServerMessage, { type: "gatewayStatus" }>;

let broadcast: ((message: ServerMessage) => void) | undefined;
/** The last broadcast, as JSON; browsers start from `ok` without `client`. */
let announced = JSON.stringify({ type: "gatewayStatus", state: "ok" });
let pageOrigin: (() => string | undefined) | undefined;
let pageOffers: (() => readonly string[] | undefined) | undefined;
const followed = new WeakSet<GatewayLink>();

function statusOf(
  state: GatewayConnectionState | undefined,
): GatewayStatusState {
  return state === "unreachable" ||
    state === "incompatible" ||
    state === "revoked"
    ? state
    : "ok";
}

/**
 * Marks this server a gateway client: from now on every status carries
 * `client`, with the page origin `origin` answers (`index.ts`), and
 * `offers` answers what that page offers. `undefined` clears it again
 * (tests).
 */
export function setGatewayClientMode(
  origin: (() => string | undefined) | undefined,
  offers?: () => readonly string[] | undefined,
): void {
  pageOrigin = origin;
  pageOffers = offers;
}

/**
 * On a gateway client, the gateway page's origin, null until the gateway named
 * one, and what that page offers, null when the gateway did not say (no page,
 * or an older edge); undefined on any other server. First-run setup's tools
 * point the user there for the credentials the gateway keeps.
 */
export function gatewayClientPage():
  { pageOrigin: string | null; offers: readonly string[] | null } | undefined {
  if (!pageOrigin) return undefined;
  return { pageOrigin: pageOrigin() ?? null, offers: pageOffers?.() ?? null };
}

/**
 * Whether this gateway client's link is published (connected). Undefined on
 * any other server. First run waits for it: accounts mirror before the link
 * finishes connecting, and a link that never comes up runs nothing.
 */
export function gatewayClientConnected(): boolean | undefined {
  if (!pageOrigin) return undefined;
  return installedGatewayLink()?.connectionState() === "connected";
}

function statusMessage(): GatewayStatusMessage {
  const state = installedGatewayLink()?.connectionState();
  if (!pageOrigin) return { type: "gatewayStatus", state: statusOf(state) };
  const origin = pageOrigin();
  const client: GatewayClientStatus = {
    connected: state === "connected",
    ...(origin ? { pageOrigin: origin } : {}),
  };
  return { type: "gatewayStatus", state: statusOf(state), client };
}

/** Who hears of every change; `hub.ts` sets it. */
export function setGatewayStatusBroadcaster(
  value: (message: ServerMessage) => void,
): void {
  broadcast = value;
}

/** Follows the installed link's connection state from now on (`index.ts`). */
export function followGatewayStatus(): void {
  const link = installedGatewayLink();
  if (!link || followed.has(link)) return;
  followed.add(link);
  const announce = (): void => {
    const next = statusMessage();
    const key = JSON.stringify(next);
    if (key === announced) return;
    announced = key;
    broadcast?.(next);
  };
  link.onConnectionState(announce);
  announce();
}

export function sendGatewayStatusTo(connection: {
  send: (message: ServerMessage) => void;
}): void {
  connection.send(statusMessage());
}
