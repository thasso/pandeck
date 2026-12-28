/**
 * Open Pandeck (AISYS-18): the signed-in user's Pandeck workspace in Coder,
 * reused, started or created, and its app link once Coder reports the app
 * healthy. One call does one step and answers where the workspace is; the
 * page calls again until it is `ready`. Only the click starts or creates; a
 * poll only reads, so a workspace stopped or deleted meanwhile ends the wait
 * rather than being started or created again. Everything comes from Coder's
 * own answers: the user by the signed-in email, the workspace by owner and
 * template, the link from the app's `subdomain_name` and the deployment's
 * app host. Nothing is guessed from the email or a URL pattern.
 *
 * Concurrent clicks for one user share their answer, as do that user's polls
 * of the same workspace. The fixed name `WORKSPACE_NAME` makes Coder refuse
 * a second create (a retry or another gateway process) with a 409, or a 500
 * when both passed its name check and the second insert lost. Either re-reads
 * and reuses. One step's Coder calls share one deadline below the socket's.
 */
import type {
  GatewayUiPandeck,
  GatewayUiPandeckRefusal,
  GatewayUiPandeckStep,
} from "@assistant/shared/gatewayUi";
import type { PandeckPreset } from "./config.ts";

export class PandeckRefusal extends Error {
  constructor(readonly code: GatewayUiPandeckRefusal) {
    super(code);
  }
}

export interface PandeckLauncher {
  /**
   * One step for the user with this (registry, sign-in verified) email; a
   * `poll` never writes to Coder.
   */
  open(email: string, step: GatewayUiPandeckStep): Promise<GatewayUiPandeck>;
}

/** Under the 30 s socket bound the route holds while a step runs. */
const STEP_DEADLINE_MS = 20_000;
/** A new workspace's name; Coder allows one of a name per owner. */
export const WORKSPACE_NAME = "pandeck";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const list = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.map(record).filter((v): v is Json => v !== undefined)
    : [];
/**
 * Every entry of a list Coder answered, or `pandeck_unreachable`: a missing
 * list or `count`, an entry that is not an object, or fewer entries than its
 * `count` (a page, or entries Coder left out) is never read as "none".
 */
function complete(value: unknown, key: string): Json[] {
  const body = record(value);
  const items = body?.[key];
  if (
    !Array.isArray(items) ||
    items.some((item) => record(item) === undefined) ||
    body!.count !== items.length
  )
    throw new PandeckRefusal("pandeck_unreachable");
  return items as Json[];
}

interface Workspace {
  id: string;
  name: string;
  status: string;
  agents: Json[];
  /** Coder's row, read only to decide a start. */
  row: Json;
}

/**
 * Whether Coder's app request finds `id` by `name`: it parses a 32-hex name
 * as a UUID and never falls back to the name (workspaceapps/request.go).
 */
function addressable(name: string, id: string): boolean {
  return (
    !/^[0-9a-f]{32}$/i.test(name) ||
    name.toLowerCase() === id.replaceAll("-", "").toLowerCase()
  );
}

function workspaceOf(value: unknown): Workspace | undefined {
  const ws = record(value);
  const build = record(ws?.latest_build);
  if (
    typeof ws?.id !== "string" ||
    typeof ws.name !== "string" ||
    typeof build?.status !== "string"
  )
    return undefined;
  return {
    id: ws.id,
    name: ws.name,
    status: build.status,
    agents: list(build.resources).flatMap((r) => list(r.agents)),
    row: ws,
  };
}

/**
 * The start build for a stopped workspace, under the rules of the gateway's
 * own Coder start (`startWorkspace`, gateway/coderActions.ts, which this
 * module may not import): never a dormant workspace or one Coder would update
 * on start, and always at the latest build's version.
 */
function startBuild(ws: Workspace) {
  // A canceled build: the gateway's start asks for a stop first.
  if (ws.status !== "stopped") throw new PandeckRefusal("pandeck_needs_stop");
  const { row } = ws;
  const version = record(row.latest_build)?.template_version_id;
  if (
    typeof version !== "string" ||
    !version ||
    (row.dormant_at !== null && typeof row.dormant_at !== "string") ||
    typeof row.outdated !== "boolean" ||
    (row.automatic_updates !== "always" && row.automatic_updates !== "never") ||
    typeof row.template_require_active_version !== "boolean"
  )
    throw new PandeckRefusal("pandeck_unreachable");
  if (
    row.dormant_at !== null ||
    (row.outdated &&
      (row.automatic_updates === "always" ||
        row.template_require_active_version))
  )
    throw new PandeckRefusal("pandeck_not_startable");
  return { transition: "start", template_version_id: version };
}

export function createPandeckLauncher(
  preset: PandeckPreset,
  fetchImpl: typeof fetch = fetch,
): PandeckLauncher {
  const inFlight = new Map<string, Promise<GatewayUiPandeck>>();

  const coder = async (
    signal: AbortSignal,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; value: unknown }> => {
    let response: Response;
    try {
      response = await fetchImpl(`${preset.coderUrl}${path}`, {
        method,
        headers: {
          accept: "application/json",
          "coder-session-token": preset.token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal,
      });
    } catch {
      throw new PandeckRefusal("pandeck_unreachable");
    }
    if (response.status === 401 || response.status === 403)
      throw new PandeckRefusal("pandeck_denied");
    if (response.status >= 500) throw new PandeckRefusal("pandeck_unreachable");
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      // A body past the deadline or not JSON: decoders below refuse it.
      value = undefined;
    }
    return { status: response.status, value };
  };
  const ok = (answer: { status: number }) =>
    answer.status >= 200 && answer.status < 300;

  /**
   * The one Coder user whose email is exactly this one; a suspended one is
   * none (a dormant one is reactivated by Coder when used).
   */
  const coderUser = async (
    signal: AbortSignal,
    email: string,
  ): Promise<{ id: string; username: string }> => {
    const answer = await coder(
      signal,
      "GET",
      `/api/v2/users?q=${encodeURIComponent(`email:${email}`)}`,
    );
    if (!ok(answer)) throw new PandeckRefusal("pandeck_unreachable");
    const named = complete(answer.value, "users").filter(
      (u) =>
        typeof u.email === "string" &&
        u.email.toLowerCase() === email.toLowerCase(),
    );
    // A user with this email that does not decode may be the one: never pick past it.
    if (
      named.some(
        (u) =>
          !u.id ||
          typeof u.id !== "string" ||
          !u.username ||
          typeof u.username !== "string",
      )
    )
      throw new PandeckRefusal("pandeck_unreachable");
    const matches = named.filter(
      (u) => u.status === "active" || u.status === "dormant",
    );
    if (matches.length !== 1) throw new PandeckRefusal("pandeck_no_account");
    // Coder reads `owner:me` as the token's own user (coderd/workspaces.go:170),
    // so this user's workspaces cannot be listed: never create past them.
    // A 32-hex username is read as a user id by Coder's app links: none would open.
    if (
      String(matches[0]!.username).toLowerCase() === "me" ||
      !addressable(String(matches[0]!.username), String(matches[0]!.id))
    )
      throw new PandeckRefusal("pandeck_no_account");
    return {
      id: matches[0]!.id as string,
      username: matches[0]!.username as string,
    };
  };

  /** The user's one workspace from the template, not being deleted. */
  const eligible = async (
    signal: AbortSignal,
    user: { id: string; username: string },
    expectedId?: string,
  ): Promise<Workspace | undefined> => {
    const answer = await coder(
      signal,
      "GET",
      `/api/v2/workspaces?q=${encodeURIComponent(`owner:${user.username}`)}`,
    );
    if (!ok(answer)) throw new PandeckRefusal("pandeck_unreachable");
    const all = complete(answer.value, "workspaces");
    // An entry that does not decode may be ours: never create past it.
    if (
      all.some(
        (ws) =>
          !ws.owner_id ||
          typeof ws.owner_id !== "string" ||
          !ws.template_id ||
          typeof ws.template_id !== "string" ||
          !workspaceOf(ws),
      )
    )
      throw new PandeckRefusal("pandeck_unreachable");
    const found = all.filter(
      (ws) =>
        ws.owner_id === user.id &&
        String(ws.template_id).toLowerCase() === preset.templateId &&
        !["deleting", "deleted"].includes(workspaceOf(ws)!.status),
    );
    // A replacement may have the same name. Only a fresh click can select it.
    if (expectedId !== undefined && !found.some((ws) => ws.id === expectedId))
      return undefined;
    if (found.length > 1) throw new PandeckRefusal("pandeck_ambiguous");
    return found.length === 0 ? undefined : workspaceOf(found[0]);
  };

  const answer = (ws: Workspace, url?: string): GatewayUiPandeck =>
    url === undefined
      ? { state: "preparing", workspaceId: ws.id, workspaceName: ws.name }
      : { state: "ready", workspaceId: ws.id, workspaceName: ws.name, url };

  /**
   * A running workspace: its app's link once Coder reports the app healthy
   * on a connected agent. An app without a health check (`disabled`) never
   * proves Pandeck answers, so it is refused rather than called ready.
   */
  const app = async (
    signal: AbortSignal,
    ws: Workspace,
  ): Promise<GatewayUiPandeck> => {
    for (const agent of ws.agents) {
      const found = list(agent.apps).find((a) => a.slug === preset.appSlug);
      if (!found) continue;
      if (found.health === "disabled")
        throw new PandeckRefusal("pandeck_app_missing");
      // A cold app can be unhealthy until its server starts.
      if (found.health !== "healthy" || agent.status !== "connected")
        return answer(ws);
      const label = found.subdomain_name;
      if (
        found.subdomain !== true ||
        typeof label !== "string" ||
        !label ||
        !addressable(ws.name, ws.id)
      )
        throw new PandeckRefusal("pandeck_app_missing");
      const hostAnswer = await coder(
        signal,
        "GET",
        "/api/v2/applications/host",
      );
      const host = record(hostAnswer.value)?.host;
      if (!ok(hostAnswer) || typeof host !== "string")
        throw new PandeckRefusal("pandeck_unreachable");
      if (!host.includes("*")) throw new PandeckRefusal("pandeck_app_missing");
      // Coder's host may carry the access URL's port; only the name must fit DNS.
      let link: URL;
      try {
        link = new URL(`https://${host.replace("*", label)}/`);
      } catch {
        throw new PandeckRefusal("pandeck_app_missing");
      }
      const name = link.hostname;
      // A name over 253 characters or a label over 63 never resolves: not a link to give.
      if (
        name.length > 253 ||
        name.split(".").some((part) => !part || part.length > 63)
      )
        throw new PandeckRefusal("pandeck_app_missing");
      return answer(ws, link.href);
    }
    throw new PandeckRefusal("pandeck_app_missing");
  };

  /**
   * Only a click can start a stopped workspace. A poll never writes.
   */
  const advance = async (
    signal: AbortSignal,
    ws: Workspace,
    poll: boolean,
  ): Promise<GatewayUiPandeck> => {
    switch (ws.status) {
      case "running":
        return app(signal, ws);
      case "stopped":
      case "canceled": {
        if (poll) throw new PandeckRefusal("pandeck_stopped");
        const started = await coder(
          signal,
          "POST",
          `/api/v2/workspaces/${encodeURIComponent(ws.id)}/builds`,
          startBuild(ws),
        );
        // 409: another build is already running for it. Any other refusal
        // (a 400 for a missing template parameter among them) is a failure.
        if (!ok(started) && started.status !== 409)
          throw new PandeckRefusal("pandeck_failed");
        return answer(ws);
      }
      case "pending": {
        const transition = record(ws.row.latest_build)?.transition;
        if (!poll && transition === "delete")
          throw new PandeckRefusal("pandeck_deleting");
        if (!poll && transition === "stop")
          throw new PandeckRefusal("pandeck_stopping");
        return answer(ws);
      }
      case "stopping":
      case "canceling":
        if (!poll) throw new PandeckRefusal("pandeck_stopping");
        return answer(ws);
      case "starting":
        return answer(ws);
      case "failed":
        throw new PandeckRefusal("pandeck_build_failed");
      default:
        throw new PandeckRefusal("pandeck_failed");
    }
  };

  const launch = async (
    email: string,
    step: GatewayUiPandeckStep,
  ): Promise<GatewayUiPandeck> => {
    const signal = AbortSignal.timeout(STEP_DEADLINE_MS);
    const user = await coderUser(signal, email);
    const existing = await eligible(
      signal,
      user,
      step.poll ? step.workspaceId : undefined,
    );
    if (existing) return advance(signal, existing, step.poll);
    if (step.poll) throw new PandeckRefusal("pandeck_stopped");
    let created;
    try {
      created = await coder(
        signal,
        "POST",
        `/api/v2/users/${encodeURIComponent(user.id)}/workspaces`,
        { name: WORKSPACE_NAME, template_id: preset.templateId },
      );
    } catch (error) {
      // A 500 or no answer: another create may have won, or ours landed.
      // Ours in the list is reused; else the failure stands.
      if (
        !(error instanceof PandeckRefusal) ||
        error.code !== "pandeck_unreachable"
      )
        throw error;
      const landed = await eligible(signal, user).catch(() => undefined);
      if (!landed) throw error;
      return advance(signal, landed, false);
    }
    if (ok(created)) {
      const ws = workspaceOf(created.value);
      if (!ws) throw new PandeckRefusal("pandeck_unreachable");
      return answer(ws);
    }
    // 409: the name exists, ours from an earlier create or one not ours. Any
    // other refusal (a 400 for a template parameter without a default) fails.
    if (created.status !== 409) throw new PandeckRefusal("pandeck_failed");
    const again = await eligible(signal, user);
    if (!again) throw new PandeckRefusal("pandeck_name_taken");
    return advance(signal, again, false);
  };

  return {
    open(email, step) {
      // Separate clicks from polls and independent waits in different tabs.
      const key = JSON.stringify([
        email.toLowerCase(),
        step.poll ? step.workspaceId : null,
      ]);
      const running = inFlight.get(key);
      if (running) return running;
      const pending = launch(email, step).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
      return pending;
    },
  };
}
