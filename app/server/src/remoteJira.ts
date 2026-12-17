import { installJiraGatewayFetch } from "./jiraClient.ts";
import { AtlassianHttpError } from "./atlassian/atlassianFetch.ts";
import {
  forgetAtlassianStatus,
  requestAtlassianStatusRefresh,
} from "./remoteIntegrations.ts";

interface Request {
  site: string;
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | string[]>;
  body?: unknown;
}
type Answer =
  { ok: true; body: string } | { ok: false; code: string; status?: number };
interface Port {
  available(): boolean;
  call(request: Request, signal: AbortSignal): Promise<Answer>;
}
interface Limits {
  callMs: number;
  inFlight: number;
  waiting: number;
  busyRetryMs: readonly number[];
}
interface State {
  port: Port;
  limits: Limits;
  active: number;
  waiting: Array<() => void>;
  stop: AbortController;
}
let state: State | undefined;
export function installRemoteJiraPort(
  port: Port,
  limits: Partial<Limits> = {},
): () => void {
  state?.stop.abort();
  const next: State = {
    port,
    limits: {
      callMs: 40_000,
      inFlight: 8,
      waiting: 256,
      busyRetryMs: [250, 500, 1000],
      ...limits,
    },
    active: 0,
    waiting: [],
    stop: new AbortController(),
  };
  state = next;
  const uninstallFetch = installJiraGatewayFetch(remoteJiraFetch);
  return () => {
    if (state === next) {
      state = undefined;
      uninstallFetch();
      next.stop.abort();
    }
  };
}
export function remoteJiraPort(): Port | undefined {
  return state?.port;
}
const messages: Record<string, string> = {
  jira_busy: "Too many Jira requests through the gateway at once; try again.",
  timeout: "The gateway did not answer the Jira request in time; try again.",
  gateway_unavailable:
    "The credential gateway is unreachable; try again shortly.",
  jira_not_allowed: "The gateway does not forward this Jira request.",
  jira_rejected:
    "Atlassian rejected the gateway credential; reconnect Jira on the gateway page.",
  jira_vault_unavailable:
    "The gateway could not read its Jira connection; try again.",
  result_too_large: "Jira's answer is too large for the gateway to forward.",
  cancelled: "The Jira request was cancelled.",
  jira_unsupported:
    "The gateway does not forward Jira requests; update the gateway.",
};
export class JiraGatewaySiteMismatch extends Error {
  constructor() {
    super("The gateway Jira connection is for another site than JIRA_HOST.");
  }
}
export class JiraGatewayNotConnected extends Error {
  constructor() {
    super(
      "Jira is not connected at the gateway; connect it on the gateway page.",
    );
  }
}
function failure(code: string): Error {
  return new Error(messages[code] ?? "The gateway refused the Jira request.");
}
function race<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  error: () => Error,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(error());
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}
async function remoteJiraFetch<T>(
  site: string,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string | string[]>,
  body: unknown,
  callerSignal?: AbortSignal,
  beforeDispatch?: () => void,
): Promise<T> {
  const s = state;
  if (!s?.port.available()) throw failure("gateway_unavailable");
  const releaseSlot = () => {
    const next = s.waiting.shift();
    if (next) next();
    else s.active--;
  };
  const queuedSignal = callerSignal
    ? AbortSignal.any([callerSignal, s.stop.signal])
    : s.stop.signal;
  if (s.active >= s.limits.inFlight) {
    if (s.waiting.length >= s.limits.waiting) throw failure("jira_busy");
    let wake = () => {};
    try {
      await race(
        new Promise<void>((resolve) => {
          wake = resolve;
          s.waiting.push(wake);
        }),
        queuedSignal,
        () => failure("cancelled"),
      );
    } catch (err) {
      const i = s.waiting.indexOf(wake);
      if (i >= 0) s.waiting.splice(i, 1);
      else releaseSlot();
      throw err;
    }
  } else s.active++;
  const deadline = AbortSignal.timeout(s.limits.callMs);
  const signal = AbortSignal.any([queuedSignal, deadline]);
  try {
    let answer: Answer = { ok: false, code: "failed" };
    for (let attempt = 0; attempt <= s.limits.busyRetryMs.length; attempt++) {
      if (signal.aborted)
        throw failure(deadline.aborted ? "timeout" : "cancelled");
      beforeDispatch?.();
      answer = await race(
        s.port.call(
          {
            site,
            method,
            path,
            query,
            ...(body !== undefined ? { body } : {}),
          },
          signal,
        ),
        signal,
        () => failure(deadline.aborted ? "timeout" : "cancelled"),
      );
      if (
        answer.ok ||
        answer.code !== "jira_busy" ||
        attempt >= s.limits.busyRetryMs.length
      )
        break;
      await race(
        new Promise<void>((resolve) =>
          setTimeout(resolve, s.limits.busyRetryMs[attempt]),
        ),
        signal,
        () => failure(deadline.aborted ? "timeout" : "cancelled"),
      );
    }
    if (answer.ok) return JSON.parse(answer.body) as T;
    if (
      answer.code === "jira_not_connected" ||
      answer.code === "jira_other_site"
    ) {
      beforeDispatch?.();
      forgetAtlassianStatus();
      void requestAtlassianStatusRefresh({ force: true });
      throw answer.code === "jira_other_site"
        ? new JiraGatewaySiteMismatch()
        : new JiraGatewayNotConnected();
    }
    if (answer.code === "jira_http" || answer.code === "jira_rejected")
      throw new AtlassianHttpError(
        answer.code === "jira_http"
          ? `Jira API returned HTTP ${answer.status} for ${method} ${path}`
          : messages.jira_rejected!,
        answer.code === "jira_http" ? (answer.status ?? 500) : 401,
      );
    throw failure(answer.code);
  } finally {
    releaseSlot();
  }
}
