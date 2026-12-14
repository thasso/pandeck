/**
 * The edge's `forgejo.api` (gateway-client 1.8, Task-1607): Pandeck's own
 * Forgejo REST calls, sent to the gateway's configured instance with the
 * user's Forgejo access token from the vault; the token never leaves the
 * edge for anywhere else.
 *
 * Each call, in this order:
 *
 * 1. decodes the request's shape (`decodeForgejoApiRequest`), else
 *    `invalid_params`;
 * 2. matches the closed allowlist below on the decoded path segments, the
 *    method and the mode, else `forgejo_not_allowed`;
 * 3. checks the instance: none configured is `forgejo_not_configured`, a
 *    request naming another (after normalization, `shared/forgejoInstance.ts`) is
 *    `forgejo_other_instance`; it never selects the destination;
 * 4. takes a slot, at most `perClient` per client and `perEdge` in all, and
 *    for `contents.get` and `raw.download` also a large slot, at most
 *    `largePerClient` and `largePerEdge`, else `forgejo_busy`; with an
 *    output the answer owns the slots until it drained or was discarded;
 * 5. reads the user's `forgejo` record from the vault (`integrations.get`,
 *    user from the client's registry entry, never the payload), bounded; a
 *    record that does not decode or names another instance is
 *    `forgejo_reconnect`;
 * 6. sends one HTTPS request to the pinned instance, its TLS name and `Host`
 *    from the pinned base URL (a test endpoint moves only where to connect),
 *    its head rebuilt from scratch, its path re-encoded from the decoded
 *    segments;
 * 7. follows no redirect, stops at the entry's deadline from the vault's
 *    answer to the last byte (`forgejo_unreachable`) and at its body bound
 *    (`forgejo_too_large`; a `bytes` call keeps the first `maxBytes` and
 *    says `truncated`);
 * 8. answers Forgejo's status, `X-Total-Count`, a 3xx's `Location`, the body
 *    as base64 and the record's login, whatever the status, unless the
 *    serialized answer would pass `answerMaxBytes` (`forgejo_too_large`,
 *    nothing enqueued);
 * 9. logs one line, `forgejo.api: <id|none> <status|code> <ms>ms`.
 *
 * Steps 1-4 refuse before any vault or Forgejo call. No owner, repository,
 * number, branch, path value, query value, body or token reaches a log line,
 * and nothing is written.
 */
import https from "node:https";
import {
  CREDENTIAL_ECHO,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  FORGEJO_API_ANSWER_MAX,
  decodeForgejoApiRequest,
  encodeForgejoApiAnswer,
  forgejoApiAnswerBytes,
  forgejoApiFailure,
  type ForgejoApiFailure,
  type ForgejoApiMode,
  type ForgejoApiRequest,
  type GithubApiMethod,
} from "./clientMethods.ts";
import {
  forgejoInstanceOf,
  normalizeForgejoInstance,
  type ForgejoInstance,
} from "../../../shared/forgejoInstance.ts";
import { forgejoTokenOf } from "./forgejoToken.ts";
import type { IntegrationRecord, VaultPort } from "./vaultPort.ts";
import {
  WorkerMethodError,
  type MethodContext,
} from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";

const MIB = 1024 * 1024;
const LOCATION_MAX = 2048;

export interface ForgejoApiLimits {
  /** Calls in flight per client; the next answers `forgejo_busy`. */
  perClient: number;
  /** Calls in flight on this edge, all clients. */
  perEdge: number;
  /** Large calls (`contents.get`, `raw.download`) per client, within `perClient`. */
  largePerClient: number;
  /** Large calls on this edge, within `perEdge`. */
  largePerEdge: number;
  /** The vault read's bound. */
  vaultMs: number;
  /** Ordinary entries: from the vault's answer to Forgejo's last byte. */
  deadlineMs: number;
  /** Large entries' deadline. */
  largeDeadlineMs: number;
  /** An ordinary entry's body, in bytes as received. */
  maxBodyBytes: number;
  /** `contents.get`'s body: a 25 MiB file inline as base64, with metadata. */
  maxContentsBytes: number;
  /** The serialized answer's ceiling (R5). */
  answerMaxBytes: number;
  /** How long a written answer may take to drain to the client. */
  drainMs: number;
}

const LIMITS: ForgejoApiLimits = {
  perClient: 8,
  perEdge: 32,
  largePerClient: 2,
  largePerEdge: 4,
  vaultMs: 10_000,
  deadlineMs: 15_000,
  largeDeadlineMs: 60_000,
  maxBodyBytes: 16 * MIB,
  maxContentsBytes: 40 * MIB,
  answerMaxBytes: FORGEJO_API_ANSWER_MAX,
  drainMs: 65_000,
};

// --- the allowlist ---------------------------------------------------------

/**
 * Each allowlist entry's id: what a log line shows. Built from every
 * `forgejoRequest`/`forgejoPaginate` call Pandeck makes at Task-1607; the
 * call-site checklist is in `forgejoApi.test.ts`.
 */
export const FORGEJO_API_IDS = [
  "version.get",
  "user.get",
  "user.teams",
  "user.repos",
  "user.reposCreate",
  "users.repos",
  "orgs.repos",
  "orgs.reposCreate",
  "repos.search",
  "issues.search",
  "notifications.list",
  "repo.get",
  "issues.list",
  "issues.get",
  "issues.update",
  "issues.comments",
  "issues.comment",
  "issues.timeline",
  "pulls.list",
  "pulls.create",
  "pulls.get",
  "pulls.update",
  "pulls.diff",
  "pulls.commits",
  "pulls.files",
  "pulls.merge",
  "pulls.reviews",
  "pulls.reviewCreate",
  "pulls.reviewComments",
  "pulls.reviewCommentCreate",
  "commits.status",
  "commits.statuses",
  "git.commit",
  "branches.get",
  "branches.delete",
  "contents.get",
  "contents.readme",
  "actions.runs",
  "actions.run",
  "actions.tasks",
  "releases.byTag",
  "releases.create",
  "tags.get",
  "tags.create",
  "raw.download",
] as const;
type ForgejoApiId = (typeof FORGEJO_API_IDS)[number];

/** A Forgejo user, organization or repository name; never `.` or `..`. */
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NUMBER_RE = /^[0-9]{1,12}$/;
const DIFF_RE = /^[0-9]{1,12}\.(?:diff|patch)$/;
const REF_MAX = 1024;
/** Git's forbidden ref characters, beyond controls and space. */
const REF_FORBIDDEN = /[ ~^:?*[\\]/;

/** Whether `value` holds a C0 control or DEL. */
function hasControl(value: string): boolean {
  for (let at = 0; at < value.length; at += 1) {
    const code = value.charCodeAt(at);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const isName = (value: string): boolean =>
  NAME_RE.test(value) && value !== "." && value !== "..";

/**
 * A git ref, tag or commit-ish as one value: no controls, space or git's
 * forbidden characters, no empty, `.` or `..` component, no `..` anywhere.
 */
function isRef(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= REF_MAX &&
    !REF_FORBIDDEN.test(value) &&
    !hasControl(value) &&
    !value.includes("..") &&
    value.split("/").every((part) => part !== "" && part !== ".")
  );
}

/**
 * One decoded segment of a rest path (`{path…}`, `{branch…}`). It may hold an
 * encoded `/` (plan v03 R3: a `download_url` keeps Forgejo's own encoding),
 * but no control, and no empty, `.` or `..` component on either side of one.
 */
const isRestSegment = (value: string): boolean =>
  !hasControl(value) &&
  value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");

type SegmentClass = "o" | "r" | "n" | "diff" | "ref";
type RestClass = "branch" | "path";

type Segment =
  | { literal: string }
  | { class: SegmentClass }
  /** One or more trailing segments. */
  | { rest: RestClass };

function pattern(text: string): Segment[] {
  return text
    .slice(1)
    .split("/")
    .map((part): Segment => {
      const rest = /^\{(branch|path)…\}$/.exec(part)?.[1];
      if (rest) return { rest: rest as RestClass };
      const name = /^\{(o|r|n|diff|ref)\}$/.exec(part)?.[1];
      return name ? { class: name as SegmentClass } : { literal: part };
    });
}

function segmentMatches(
  segment: Exclude<Segment, { rest: RestClass }>,
  value: string,
): boolean {
  if ("literal" in segment) return value === segment.literal;
  switch (segment.class) {
    case "o":
    case "r":
      return isName(value);
    case "n":
      return NUMBER_RE.test(value);
    case "diff":
      return DIFF_RE.test(value);
    case "ref":
      // One segment that may hold an encoded `/` (`encodeURIComponent(ref)`).
      return isRef(value);
  }
}

/** Whether decoded `values` fill `segments` exactly. */
function pathMatches(segments: Segment[], values: string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if ("rest" in segment) {
      const rest = values.slice(i);
      if (i !== segments.length - 1 || rest.length === 0) return false;
      if (!rest.every(isRestSegment)) return false;
      return segment.rest === "branch" ? isRef(rest.join("/")) : true;
    }
    if (i >= values.length || !segmentMatches(segment, values[i]!))
      return false;
  }
  return values.length === segments.length;
}

/** What an entry's answer may weigh. */
type Size = "ordinary" | "contents" | "bytes";

interface Entry {
  id: ForgejoApiId;
  method: GithubApiMethod;
  path: Segment[];
  /** How Pandeck reads the body; a request must name exactly this. */
  mode: ForgejoApiMode;
  size: Size;
}

const entry = (
  id: ForgejoApiId,
  method: GithubApiMethod,
  path: string,
  options: { mode?: ForgejoApiMode; size?: Size } = {},
): Entry => ({
  id,
  method,
  path: pattern(path),
  mode: options.mode ?? "json",
  size: options.size ?? "ordinary",
});

const R = "/repos/{o}/{r}";

/** Relative to `<baseUrl>/api/v1`. */
const API: readonly Entry[] = [
  entry("version.get", "GET", "/version"),
  entry("user.get", "GET", "/user"),
  entry("user.teams", "GET", "/user/teams"),
  entry("user.repos", "GET", "/user/repos"),
  entry("user.reposCreate", "POST", "/user/repos"),
  entry("users.repos", "GET", "/users/{o}/repos"),
  entry("orgs.repos", "GET", "/orgs/{o}/repos"),
  entry("orgs.reposCreate", "POST", "/orgs/{o}/repos"),
  entry("repos.search", "GET", "/repos/search"),
  entry("issues.search", "GET", "/repos/issues/search"),
  entry("notifications.list", "GET", "/notifications"),
  entry("repo.get", "GET", R),
  entry("issues.list", "GET", `${R}/issues`),
  entry("issues.get", "GET", `${R}/issues/{n}`),
  entry("issues.update", "PATCH", `${R}/issues/{n}`),
  entry("issues.comments", "GET", `${R}/issues/{n}/comments`),
  entry("issues.comment", "POST", `${R}/issues/{n}/comments`),
  entry("issues.timeline", "GET", `${R}/issues/{n}/timeline`),
  entry("pulls.list", "GET", `${R}/pulls`),
  entry("pulls.create", "POST", `${R}/pulls`),
  entry("pulls.get", "GET", `${R}/pulls/{n}`),
  entry("pulls.update", "PATCH", `${R}/pulls/{n}`),
  entry("pulls.diff", "GET", `${R}/pulls/{diff}`, { mode: "text" }),
  entry("pulls.commits", "GET", `${R}/pulls/{n}/commits`),
  entry("pulls.files", "GET", `${R}/pulls/{n}/files`),
  entry("pulls.merge", "POST", `${R}/pulls/{n}/merge`),
  entry("pulls.reviews", "GET", `${R}/pulls/{n}/reviews`),
  entry("pulls.reviewCreate", "POST", `${R}/pulls/{n}/reviews`),
  entry("pulls.reviewComments", "GET", `${R}/pulls/{n}/reviews/{n}/comments`),
  entry(
    "pulls.reviewCommentCreate",
    "POST",
    `${R}/pulls/{n}/reviews/{n}/comments`,
  ),
  entry("commits.status", "GET", `${R}/commits/{ref}/status`),
  entry("commits.statuses", "GET", `${R}/commits/{ref}/statuses`),
  entry("git.commit", "GET", `${R}/git/commits/{ref}`),
  entry("branches.get", "GET", `${R}/branches/{branch…}`),
  entry("branches.delete", "DELETE", `${R}/branches/{branch…}`),
  // The repository root is `/contents` (no trailing segment).
  entry("contents.get", "GET", `${R}/contents`, { size: "contents" }),
  entry("contents.get", "GET", `${R}/contents/{path…}`, { size: "contents" }),
  // The only contents write: project creation's README (Task-1607 D-C).
  entry("contents.readme", "POST", `${R}/contents/README.md`),
  entry("actions.runs", "GET", `${R}/actions/runs`),
  entry("actions.run", "GET", `${R}/actions/runs/{n}`),
  entry("actions.tasks", "GET", `${R}/actions/tasks`),
  entry("releases.byTag", "GET", `${R}/releases/tags/{ref}`),
  entry("releases.create", "POST", `${R}/releases`),
  entry("tags.get", "GET", `${R}/tags/{ref}`),
  entry("tags.create", "POST", `${R}/tags`),
];

/**
 * Relative to `<baseUrl>`, mode `bytes` only: Forgejo's `download_url`
 * route, which the content tool fetches with this token header today (R3).
 */
const WEB: readonly Entry[] = [
  entry("raw.download", "GET", "/{o}/{r}/raw/{path…}", {
    mode: "bytes",
    size: "bytes",
  }),
];

/**
 * Query keys Forgejo reads as a credential or an identity switch: `token`
 * and `access_token` authenticate, `sudo` lets an admin act as another user.
 * Never forwarded on any entry.
 */
const FORBIDDEN_QUERY_KEYS = new Set(["token", "access_token", "sudo"]);

/** A request the allowlist admits: its id and what goes to Forgejo. */
export interface ForgejoApiMatch {
  id: ForgejoApiId;
  /** The path under the instance's base path, re-encoded. */
  path: string;
  /** The query string, without `?`; empty for none. */
  search: string;
  size: Size;
}

/**
 * The path's segments, percent-decoded one by one; undefined if unsafe: an
 * empty segment, a bad escape, or `.`/`..` after decoding. An encoded `/`
 * stays inside its segment, which only a `{ref}` or a rest segment takes; the
 * match re-encodes each segment, so Forgejo gets the same spelling.
 */
function decodedSegments(path: string): string[] | undefined {
  const values: string[] = [];
  for (const raw of path.slice(1).split("/")) {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (value === "" || value === "." || value === "..") return undefined;
    values.push(value);
  }
  return values;
}

/**
 * The allowlist entry `request` matches, or undefined. The path is matched
 * decoded, segment by segment, never by prefix; the method and mode must be
 * the entry's; a body only on POST, PATCH and PUT; no credential query key.
 */
export function matchForgejoApi(
  request: ForgejoApiRequest,
): ForgejoApiMatch | undefined {
  const values = decodedSegments(request.path);
  if (!values) return undefined;
  if (
    request.body !== undefined &&
    (request.method === "GET" || request.method === "DELETE")
  )
    return undefined;
  const search = new URLSearchParams();
  for (const [key, items] of Object.entries(request.query)) {
    if (FORBIDDEN_QUERY_KEYS.has(key)) return undefined;
    for (const item of items) search.append(key, item);
  }
  const table = request.mode === "bytes" ? WEB : API;
  for (const candidate of table) {
    if (
      candidate.method !== request.method ||
      candidate.mode !== request.mode ||
      !pathMatches(candidate.path, values)
    )
      continue;
    return {
      id: candidate.id,
      path: `/${values.map(encodeURIComponent).join("/")}`,
      search: search.toString(),
      size: candidate.size,
    };
  }
  return undefined;
}

// --- the call --------------------------------------------------------------

export interface ForgejoApiDeps {
  vault: Pick<VaultPort, "integrationGet">;
  /**
   * The page config's `forgejo.baseUrl`, read at edge start; absent, every
   * call that passes the allowlist answers `forgejo_not_configured`.
   */
  instance?: string | undefined;
  log: (line: string) => void;
  /** Test seam: where to connect for the instance; TLS still checks it. */
  endpoint?: TokenEndpoint | undefined;
  /** Test seam: other bounds. */
  limits?: Partial<ForgejoApiLimits> | undefined;
}

export interface ForgejoApi {
  /** One `forgejo.api` call for `client`, its user from the registry. */
  call(
    payload: Payload,
    client: { id: string; userId: string },
    signal: AbortSignal,
    /**
     * The response's settle hook: with it, a call's slots are held until
     * its answer has drained to the client (or was discarded), and a client
     * that stops reading is ended after `drainMs`. Without it (a direct
     * caller), the slots end with the call.
     */
    output?: MethodContext,
  ): Promise<Payload>;
  /** Calls holding a slot, all clients. */
  readonly inFlight: number;
  /** Large calls holding a large slot, all clients. */
  readonly largeInFlight: number;
}

/** Ends a call with `code`; `shown` is what the log line says instead. */
class CallEnd extends Error {
  constructor(
    readonly code: ForgejoApiFailure,
    readonly shown: string = code,
  ) {
    super(code);
  }
}

interface Upstream {
  status: number;
  totalCount: string | null;
  location: string | null;
  body: Buffer;
  truncated: boolean;
}

const ACCEPT: Record<ForgejoApiMode, string> = {
  json: "application/json",
  text: "text/plain",
  bytes: "*/*",
};

const TOTAL_COUNT_RE = /^[0-9]{1,15}$/;

/** A slot counter: per key and in all, each with its own cap. */
function slotPool(perKey: () => number, total: () => number) {
  const held = new Map<string, number>();
  let inUse = 0;
  return {
    free: (key: string): boolean =>
      (held.get(key) ?? 0) < perKey() && inUse < total(),
    take(key: string): () => void {
      held.set(key, (held.get(key) ?? 0) + 1);
      inUse++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inUse--;
        const left = (held.get(key) ?? 1) - 1;
        if (left > 0) held.set(key, left);
        else held.delete(key);
      };
    },
    get inUse() {
      return inUse;
    },
  };
}

export function createForgejoApi(deps: ForgejoApiDeps): ForgejoApi {
  const limits = { ...LIMITS, ...deps.limits };
  let pinned: ForgejoInstance | undefined;
  if (deps.instance !== undefined) {
    pinned = forgejoInstanceOf(deps.instance);
    if (!pinned)
      throw new Error("forgejo.baseUrl is not an https:// instance URL");
  }
  const slots = slotPool(
    () => limits.perClient,
    () => limits.perEdge,
  );
  const largeSlots = slotPool(
    () => limits.largePerClient,
    () => limits.largePerEdge,
  );

  /** Both slots a call needs, or undefined when either is taken. */
  const take = (clientId: string, large: boolean): (() => void) | undefined => {
    if (!slots.free(clientId) || (large && !largeSlots.free(clientId)))
      return undefined;
    const releases = [
      slots.take(clientId),
      ...(large ? [largeSlots.take(clientId)] : []),
    ];
    return () => {
      for (const release of releases) release();
    };
  };

  /** The vault's record, bounded and settled however the vault behaves. */
  const readVault = (
    userId: string,
    signal: AbortSignal,
  ): Promise<IntegrationRecord> => {
    const bound = AbortSignal.any([
      signal,
      AbortSignal.timeout(limits.vaultMs),
    ]);
    return new Promise((resolve) => {
      const done = (record: IntegrationRecord): void => {
        bound.removeEventListener("abort", onAbort);
        resolve(record);
      };
      const onAbort = (): void => done({ ok: false, unavailable: true });
      if (bound.aborted) return onAbort();
      bound.addEventListener("abort", onAbort, { once: true });
      deps.vault
        .integrationGet(userId, "forgejo", { signal: bound })
        .catch((): IntegrationRecord => ({ ok: false, unavailable: true }))
        .then(done, () => done({ ok: false, unavailable: true }));
    });
  };

  /** The token for `userId`, read after the slot; a refusal sends nothing. */
  const credential = async (
    instance: ForgejoInstance,
    userId: string,
    signal: AbortSignal,
  ): Promise<{ login: string; token: string }> => {
    const read = forgejoTokenOf(await readVault(userId, signal));
    if (signal.aborted) throw new CallEnd("forgejo_unreachable", "cancelled");
    switch (read.kind) {
      case "absent":
        throw new CallEnd("forgejo_not_connected");
      case "locked":
        throw new CallEnd("vault_locked");
      case "unavailable":
        throw new CallEnd("vault_unavailable");
      case "malformed":
        throw new CallEnd("forgejo_reconnect");
      case "ok":
        // A token validated against another instance never goes here.
        if (read.record.baseUrl !== instance.baseUrl)
          throw new CallEnd("forgejo_reconnect");
        return { login: read.record.login, token: read.record.token };
    }
  };

  /** One request to the pinned instance; settles once, whatever happens. */
  const send = (
    instance: ForgejoInstance,
    request: ForgejoApiRequest,
    match: ForgejoApiMatch,
    token: string,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<Upstream> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const body =
        request.body !== undefined
          ? Buffer.from(request.body.text, "utf8")
          : undefined;
      const root = match.size === "bytes" ? "" : "/api/v1";
      const path = `${instance.basePath}${root}${match.path}`;
      const { servername } = instance;
      const req = https.request({
        host: deps.endpoint?.connect.host ?? instance.hostname,
        port: deps.endpoint?.connect.port ?? instance.port,
        ...(servername !== undefined ? { servername } : {}),
        ...(deps.endpoint?.ca ? { ca: deps.endpoint.ca } : {}),
        agent: false,
        method: request.method,
        path: match.search ? `${path}?${match.search}` : path,
        // Rebuilt from scratch: nothing of the client's head is copied.
        headers: {
          Host: instance.host,
          Authorization: `token ${token}`,
          Accept: ACCEPT[request.mode],
          "User-Agent": "pandeck-gateway",
          ...(body
            ? {
                "Content-Type": "application/json",
                "Content-Length": body.length,
              }
            : {}),
        },
      });
      const finish = (outcome: { ok: Upstream } | { end: CallEnd }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        req.destroy();
        if ("ok" in outcome) resolve(outcome.ok);
        else reject(outcome.end);
      };
      const onAbort = (): void =>
        finish({ end: new CallEnd("forgejo_unreachable", "cancelled") });
      const timer = setTimeout(
        () => finish({ end: new CallEnd("forgejo_unreachable", "timeout") }),
        match.size === "ordinary" ? limits.deadlineMs : limits.largeDeadlineMs,
      );
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      req.on("error", () =>
        finish({ end: new CallEnd("forgejo_unreachable") }),
      );
      req.on("response", (response) => {
        const status = response.statusCode ?? 0;
        if (status < 100 || status > 599)
          return finish({ end: new CallEnd("forgejo_unreachable") });
        const total = response.headers["x-total-count"];
        const location = response.headers.location;
        const head = {
          status,
          totalCount:
            typeof total === "string" && TOTAL_COUNT_RE.test(total)
              ? total
              : null,
          location:
            status >= 300 &&
            status < 400 &&
            typeof location === "string" &&
            location.length <= LOCATION_MAX
              ? location
              : null,
        };
        const chunks: Buffer[] = [];
        let size = 0;
        const done = (truncated: boolean): void => {
          const all = Buffer.concat(chunks);
          finish({
            ok: {
              ...head,
              body: truncated ? all.subarray(0, maxBytes) : all,
              truncated,
            },
          });
        };
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size <= maxBytes) chunks.push(chunk);
          else if (match.size === "bytes") {
            // The first `maxBytes`, as the content tool's own download.
            chunks.push(chunk);
            done(true);
          } else finish({ end: new CallEnd("forgejo_too_large") });
        });
        response.on("aborted", () =>
          finish({ end: new CallEnd("forgejo_unreachable") }),
        );
        response.on("error", () =>
          finish({ end: new CallEnd("forgejo_unreachable") }),
        );
        response.on("end", () => done(false));
      });
      req.end(body);
    });

  return {
    async call(payload, client, signal, output) {
      const started = performance.now();
      let id: ForgejoApiId | undefined;
      let shown = "failed";
      let release: (() => void) | undefined;
      try {
        let request: ForgejoApiRequest;
        try {
          request = decodeForgejoApiRequest(payload);
        } catch (err) {
          if (err instanceof WorkerMethodError) shown = err.code;
          throw err;
        }
        const match = matchForgejoApi(request);
        if (!match) throw new CallEnd("forgejo_not_allowed");
        id = match.id;
        // R2: the instance before any slot, vault read or request.
        const instance = pinned;
        if (!instance) throw new CallEnd("forgejo_not_configured");
        if (normalizeForgejoInstance(request.instance) !== instance.baseUrl)
          throw new CallEnd("forgejo_other_instance");
        release = take(client.id, match.size !== "ordinary");
        if (!release) throw new CallEnd("forgejo_busy");
        if (output) {
          // The response, whatever it is, now owns the slots until it settles.
          output.onSettled(release, {
            ms: limits.drainMs,
            reason: "a forgejo.api answer did not drain",
          });
          release = undefined;
        }
        const { login, token } = await credential(
          instance,
          client.userId,
          signal,
        );
        const maxBytes =
          match.size === "bytes"
            ? request.maxBytes!
            : match.size === "contents"
              ? limits.maxContentsBytes
              : limits.maxBodyBytes;
        const upstream = await send(
          instance,
          request,
          match,
          token,
          signal,
          maxBytes,
        );
        const matcher = credentialMatcher(credentialForms(token));
        const scrubbed = matcher.scrub(
          upstream.body,
          maxBytes,
          match.size === "bytes",
        );
        if (scrubbed.kind === "unsafe")
          throw new CallEnd("forgejo_unreachable", CREDENTIAL_ECHO);
        if (scrubbed.kind === "too_large")
          throw new CallEnd("forgejo_too_large", CREDENTIAL_ECHO);
        shown = String(upstream.status);
        const answer = encodeForgejoApiAnswer({
          status: upstream.status,
          body: scrubbed.body,
          truncated: upstream.truncated || scrubbed.truncated,
          totalCount:
            upstream.totalCount !== null && !matcher.holds(upstream.totalCount)
              ? Number(upstream.totalCount)
              : null,
          location:
            upstream.location !== null && !matcher.holds(upstream.location)
              ? upstream.location
              : null,
          login,
        });
        // R5: never an answer that could end the client's connection.
        if (forgejoApiAnswerBytes(answer) > limits.answerMaxBytes)
          throw new CallEnd(
            "forgejo_too_large",
            scrubbed.kind === "scrubbed" ? CREDENTIAL_ECHO : undefined,
          );
        return answer;
      } catch (err) {
        if (err instanceof CallEnd) {
          shown = err.shown;
          forgejoApiFailure(err.code);
        }
        throw err;
      } finally {
        release?.();
        deps.log(
          `forgejo.api: ${id ?? "none"} ${shown} ${Math.round(performance.now() - started)}ms`,
        );
      }
    },
    get inFlight() {
      return slots.inUse;
    },
    get largeInFlight() {
      return largeSlots.inUse;
    },
  };
}
