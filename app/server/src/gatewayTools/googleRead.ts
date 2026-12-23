/**
 * What the edge's five Google reads share (Task-1574): the call's order,
 * the area gate, the time zone and every failure as a fixed text.
 *
 * Order: input checks (the `timeZone` input and the core's own refusals) →
 * the vault's view (the host logs its expiry) → every area the call needs in
 * the view's grant → the zone (input, else the user's Calendar setting when
 * Calendar is granted, else UTC) → the read under the edge's policy
 * (`edgeReadPolicy`). Nothing reaches Google before the area gate.
 *
 * Caches are keyed by the view's `subject`, never by input. A caller sees
 * only the texts below: never Google's status line, body, reason, a header,
 * an input string or the token. An abort is thrown on for the host, which
 * answers by its signal.
 */
import {
  GATEWAY_UI_GOOGLE_AREAS,
  gatewayUiGoogleAreas,
  type GatewayUiGoogleArea,
} from "@assistant/shared/gatewayUi";
import {
  GoogleAnswerError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
  edgeReadPolicy,
  isInsufficientScope,
  isRateLimited,
  type GoogleApi,
  type GoogleReadContext,
  type GoogleReadRefusalCode,
} from "../googleApi.ts";
import { isIanaTimeZone } from "../googleAnswerShapes.ts";
import { readCalendarTimeZoneSetting } from "../googleCalendarRead.ts";
import { CardResult, ToolError, type ToolContext } from "./descriptor.ts";
import type { GoogleAccessView } from "./google.ts";
import { GOOGLE_REJECTED_TEXT } from "./toolCredential.ts";

/** An area's name in the texts. */
const AREA_NAME: Record<GatewayUiGoogleArea, string> = {
  gmail: "Gmail",
  drive: "Drive",
  calendar: "Calendar",
  meet: "Meet",
};

/** The API a failure came from, as the area that grants it. */
const API_AREA: Record<GoogleApi, GatewayUiGoogleArea> = {
  calendar: "calendar",
  drive: "drive",
  gmail: "gmail",
  meet: "meet",
};

const GOOGLE_TIME_ZONE_TEXT =
  "timeZone must be an IANA time zone such as Europe/Berlin.";

/** The text for an area the grant lacks, or a 403 for missing scope. */
function areaText(area: GatewayUiGoogleArea): string {
  return `Google did not grant ${AREA_NAME[area]}; connect Google again on the gateway's page and allow it.`;
}

/** The edge's texts for the refusals whose local wording names absent tools. */
const REFUSAL_TEXT: Record<Exclude<GoogleReadRefusalCode, "input">, string> = {
  folder:
    "That id is a Drive folder; list its contents with google_drive_search_files and folderId.",
  "not-text": "This file is not readable as text; open its webViewLink.",
  export: "Google could not export this file as text.",
};

function httpText(err: GoogleHttpError): string {
  const api = AREA_NAME[API_AREA[err.api]];
  if (err.status === 401) return GOOGLE_REJECTED_TEXT;
  if (isInsufficientScope(err)) return areaText(API_AREA[err.api]);
  if (isRateLimited(err))
    return `Google is rate-limiting the ${api} API; try again in a minute.`;
  if (err.status === 404)
    return "Google found no such item, or this user cannot read it.";
  if (err.status >= 400 && err.status < 500)
    return `Google refused the ${api} read.`;
  return `Google answered HTTP ${err.status}.`;
}

/**
 * Any core failure's fixed text: what a call answers, and what a nested
 * catch records after its prefix. Unknown errors, network and body-stream
 * failures among them, did not get an answer.
 */
export function googleFailureText(err: unknown): string {
  if (err instanceof GoogleReadRefusal)
    return err.code === "input" ? err.edgeText : REFUSAL_TEXT[err.code];
  if (err instanceof GoogleHttpError) return httpText(err);
  if (err instanceof GoogleAnswerError)
    return "Google's answer could not be read.";
  if (err instanceof GoogleTooLargeError)
    return "Google's answer was too large to read.";
  return "Google did not answer; try again.";
}

/**
 * Rethrows a core failure for the host: an abort or a `ToolError` as it is,
 * anything else as its fixed text.
 */
export function googleFailure(err: unknown, signal: AbortSignal): never {
  if (signal.aborted) throw err;
  if (err instanceof ToolError) throw err;
  throw new ToolError(googleFailureText(err));
}

/** One edge read: what it needs granted, its input checks and the read. */
export interface EdgeGoogleRead {
  /** Every area the call reads; the first ungranted one is refused. */
  areas: readonly GatewayUiGoogleArea[];
  /** The core's input refusals, before the credential read. */
  check(): void;
  /** Optional per-call request cap; other policy bounds stay the same. */
  maxRequests?: number;
  /** The read in the call's zone; plain results gain `timeZone`. */
  run(ctx: GoogleReadContext): Promise<object>;
}

/**
 * The edge's read context for one call as `view`'s user: the policy is
 * fresh, so the call's request and byte budgets start here.
 */
export function edgeGoogleContext(
  view: GoogleAccessView,
  signal: AbortSignal,
  { maxRequests }: { maxRequests?: number } = {},
): GoogleReadContext {
  return {
    accessToken: view.accessToken,
    timeZone: "UTC",
    signal,
    cacheKey: view.subject,
    policy: edgeReadPolicy({
      signal,
      describeFailure: googleFailureText,
      ...(maxRequests === undefined ? {} : { maxRequests }),
    }),
  };
}

/**
 * The areas `view` grants, once every one in `areas` is among them; the
 * first ungranted one, in the gate's order, is refused with its text.
 */
export function requireGoogleAreas(
  view: GoogleAccessView,
  areas: readonly GatewayUiGoogleArea[],
): ReadonlySet<GatewayUiGoogleArea> {
  const granted = new Set(gatewayUiGoogleAreas(view.scope));
  for (const area of GATEWAY_UI_GOOGLE_AREAS)
    if (areas.includes(area) && !granted.has(area))
      throw new ToolError(areaText(area));
  return granted;
}

/** Runs one read as the calling user; see the module comment for its order. */
export async function runEdgeGoogleRead(
  ctx: ToolContext<GoogleAccessView>,
  params: Record<string, unknown>,
  read: EdgeGoogleRead,
): Promise<object> {
  const requested = params.timeZone;
  if (requested !== undefined && !isIanaTimeZone(requested))
    throw new ToolError(GOOGLE_TIME_ZONE_TEXT);
  try {
    read.check();
  } catch (err) {
    googleFailure(err, ctx.signal);
  }
  const view = await ctx.credential();
  const granted = requireGoogleAreas(view, read.areas);
  const base = edgeGoogleContext(view, ctx.signal, read);
  try {
    const timeZone =
      requested !== undefined
        ? requested
        : granted.has("calendar")
          ? await readCalendarTimeZoneSetting(base)
          : "UTC";
    const payload = await read.run({ ...base, timeZone });
    return payload instanceof CardResult ? payload : { ...payload, timeZone };
  } catch (err) {
    googleFailure(err, ctx.signal);
  }
}
