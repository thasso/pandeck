/**
 * The gateway page's API calls (Task-1402 B2): its own origin only, with its
 * session cookie and, on every POST, the CSRF header. No Pandeck token and no
 * `serverOrigin`. Answers are checked with the shared decoders; any other
 * answer is a `GatewayApiError` carrying the status and the fixed code.
 * Secrets (the Atlassian token, a GitHub personal access token, a Forgejo
 * token, an OpenAI-compatible account's API key, enrollment
 * codes, MCP tokens) and a machine's
 * user code travel only in POST bodies and their answers, never in a URL.
 */
import {
  decodeGatewayUiAccounts,
  decodeGatewayUiAtlassian,
  decodeGatewayUiAtlassianConnectStart,
  decodeGatewayUiClients,
  decodeGatewayUiCompatSave,
  decodeGatewayUiCompatTest,
  decodeGatewayUiCoderConnection,
  decodeGatewayUiEnrollmentCode,
  decodeGatewayUiEnrollmentRequest,
  decodeGatewayUiApiKey,
  decodeGatewayUiForgejo,
  decodeGatewayUiGithub,
  decodeGatewayUiGithubCheck,
  decodeGatewayUiGithubConnectStart,
  decodeGatewayUiGithubPat,
  decodeGatewayUiGoogle,
  decodeGatewayUiGoogleConnectStart,
  decodeGatewayUiLogin,
  decodeGatewayUiLoginStart,
  decodeGatewayUiMcpToken,
  decodeGatewayUiPandeck,
  decodeGatewayUiRequests,
  decodeGatewayUiSlack,
  decodeGatewayUiSlackConnectStart,
  decodeGatewayUiTools,
  decodeGatewayUiMcpAuthorization,
  decodeGatewayUiMcpConnections,
  decodeGatewayUiMcpRedirect,
  GATEWAY_UI_CSRF_HEADER,
  type GatewayUiAccount,
  type GatewayUiAtlassian,
  type GatewayUiAtlassianSetRequest,
  type GatewayUiClient,
  type GatewayUiCompatSave,
  type GatewayUiCompatSaveRequest,
  type GatewayUiCompatTest,
  type GatewayUiCoderConnection,
  type GatewayUiEnrollmentCode,
  type GatewayUiEnrollmentRequest,
  type GatewayUiError,
  type GatewayUiApiKey,
  type GatewayUiForgejo,
  type GatewayUiGithub,
  type GatewayUiGithubCheck,
  type GatewayUiGithubCheckRequest,
  type GatewayUiGithubPat,
  type GatewayUiGoogle,
  type GatewayUiLogin,
  type GatewayUiLoginStart,
  type GatewayUiLoginStartRequest,
  type GatewayUiMcpToken,
  type GatewayUiPandeck,
  type GatewayUiPandeckOpenRequest,
  type GatewayUiRequests,
  type GatewayUiSlack,
  type GatewayUiTools,
  type GatewayUiMcpAuthorization,
  type GatewayUiMcpConnections,
  type GatewayUiMcpDecision,
  type GatewayUiToolSet,
} from "@assistant/shared/gatewayUi";

export class GatewayApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: GatewayUiError["error"] | undefined,
  ) {
    super(code ?? `status ${status}`);
  }
}

async function errorOf(response: Response): Promise<GatewayApiError> {
  let code: GatewayUiError["error"] | undefined;
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string")
      code = body.error as GatewayUiError["error"];
  } catch {
    // Not a refusal body.
  }
  return new GatewayApiError(response.status, code);
}

async function get(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await errorOf(response);
  return response.json();
}

async function post(path: string, body: unknown): Promise<Response> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      [GATEWAY_UI_CSRF_HEADER]: "1",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await errorOf(response);
  return response;
}

function decoded<T>(value: T | undefined): T {
  if (value === undefined) throw new GatewayApiError(200, undefined);
  return value;
}

export async function fetchAccounts(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiAccount[]> {
  return decoded(decodeGatewayUiAccounts(await get("/api/accounts", signal)))
    .accounts;
}

export async function startLogin(
  request: GatewayUiLoginStartRequest,
): Promise<GatewayUiLoginStart> {
  const response = await post("/api/logins/start", request);
  return decoded(decodeGatewayUiLoginStart(await response.json()));
}

export async function readLogin(
  loginId: string,
  cursor: number,
): Promise<GatewayUiLogin> {
  const query = new URLSearchParams({
    login: loginId,
    cursor: String(cursor),
  });
  return decoded(decodeGatewayUiLogin(await get(`/api/logins/read?${query}`)));
}

/** Whether the pasted code reached the gateway. */
export async function inputLogin(
  loginId: string,
  text: string,
): Promise<boolean> {
  try {
    await post("/api/logins/input", { loginId, text });
    return true;
  } catch {
    return false;
  }
}

export async function cancelLogin(loginId: string): Promise<void> {
  await post("/api/logins/cancel", { loginId });
}

export async function removeAccount(accountId: string): Promise<void> {
  await post("/api/accounts/remove", { accountId });
}

/**
 * Creates or edits one of the user's OpenAI-compatible accounts (Task-1617).
 * The key goes only in this body; the answer is the account's id.
 */
export async function saveCompatAccount(
  request: GatewayUiCompatSaveRequest,
): Promise<GatewayUiCompatSave> {
  const response = await post("/api/accounts/compat/save", request);
  return decoded(decodeGatewayUiCompatSave(await response.json()));
}

/**
 * Has the gateway discover one compatible account's models (Task-1617 PR2):
 * the edge reads the account's key and asks the endpoint once. The answer is
 * the number of models it stored; a refusal is a fixed code.
 */
export async function discoverCompatModels(
  accountId: string,
): Promise<GatewayUiCompatTest> {
  const response = await post("/api/accounts/compat/test", { accountId });
  return decoded(decodeGatewayUiCompatTest(await response.json()));
}

export async function fetchAtlassian(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiAtlassian> {
  return decoded(
    decodeGatewayUiAtlassian(await get("/api/integrations/atlassian", signal)),
  );
}

/** Checks the credential with Atlassian, then stores it. */
export async function setAtlassian(
  request: GatewayUiAtlassianSetRequest,
): Promise<GatewayUiAtlassian> {
  const response = await post("/api/integrations/atlassian/set", request);
  return decoded(decodeGatewayUiAtlassian(await response.json()));
}

export async function clearAtlassian(): Promise<void> {
  await post("/api/integrations/atlassian/clear", {});
}

/**
 * Starts "Sign in with Atlassian": the URL the browser goes to next, accepted
 * only on Atlassian's authorize endpoint.
 */
export async function startAtlassianConnect(): Promise<string> {
  const response = await post("/api/integrations/atlassian/connect", {});
  return decoded(decodeGatewayUiAtlassianConnectStart(await response.json()))
    .authorizeUrl;
}

/** The user's Slack connection, and whether this gateway offers it. */
export async function fetchSlack(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiSlack> {
  return decoded(
    decodeGatewayUiSlack(await get("/api/integrations/slack", signal)),
  );
}

/**
 * Starts "Sign in with Slack": the URL the browser goes to next, accepted only
 * on Slack's authorize endpoint.
 */
export async function startSlackConnect(): Promise<string> {
  const response = await post("/api/integrations/slack/connect", {});
  return decoded(decodeGatewayUiSlackConnectStart(await response.json()))
    .authorizeUrl;
}

/**
 * Stores the pasted Slack user token (Task-1620) after the gateway checked it
 * with Slack; the token goes only in this POST body and comes back in no
 * answer.
 */
export async function setSlackToken(token: string): Promise<GatewayUiSlack> {
  const response = await post("/api/integrations/slack/token", { token });
  return decoded(decodeGatewayUiSlack(await response.json()));
}

export async function clearSlack(): Promise<void> {
  await post("/api/integrations/slack/clear", {});
}

/** The user's GitHub connection, and whether this gateway offers it. */
export async function fetchGithub(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiGithub> {
  return decoded(
    decodeGatewayUiGithub(await get("/api/integrations/github", signal)),
  );
}

/**
 * Starts "Connect GitHub": the URL the browser goes to next, accepted only on
 * GitHub's authorize endpoint.
 */
export async function startGithubConnect(): Promise<string> {
  const response = await post("/api/integrations/github/connect", {});
  return decoded(decodeGatewayUiGithubConnectStart(await response.json()))
    .authorizeUrl;
}

export async function clearGithub(): Promise<void> {
  await post("/api/integrations/github/clear", {});
}

/**
 * Whether the vault hands the user read access to `owner/repo`: the
 * repository and the token's expiry, never the token.
 */
export async function checkGithub(
  request: GatewayUiGithubCheckRequest,
): Promise<GatewayUiGithubCheck> {
  const response = await post("/api/integrations/github/check", request);
  return decoded(decodeGatewayUiGithubCheck(await response.json()));
}

/**
 * The user's GitHub personal access token (Task-1566); `null` where the
 * gateway does not offer one (its routes answer 404).
 */
export async function fetchGithubPat(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiGithubPat | null> {
  try {
    return decoded(
      decodeGatewayUiGithubPat(
        await get("/api/integrations/github-pat", signal),
      ),
    );
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Stores the token after the gateway checked it with GitHub; the token goes
 * only in this POST body and comes back in no answer.
 */
export async function setGithubPat(token: string): Promise<GatewayUiGithubPat> {
  const response = await post("/api/integrations/github-pat/set", { token });
  return decoded(decodeGatewayUiGithubPat(await response.json()));
}

/** Asks GitHub whether the stored token still works and whose it is. */
export async function checkGithubPat(): Promise<GatewayUiGithubPat> {
  const response = await post("/api/integrations/github-pat/check", {});
  return decoded(decodeGatewayUiGithubPat(await response.json()));
}

export async function clearGithubPat(): Promise<void> {
  await post("/api/integrations/github-pat/clear", {});
}

/** The user's Coder connection status, or `null` if the integration is off. */
export async function fetchCoderConnection(
  _key: string,
  signal?: AbortSignal,
): Promise<GatewayUiCoderConnection | null> {
  try {
    return decoded(
      decodeGatewayUiCoderConnection(
        await get("/api/integrations/coder", signal),
      ),
    );
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

export async function coderConnectionAction(
  action: "set" | "check" | "clear",
  token?: string,
): Promise<GatewayUiCoderConnection> {
  const response = await post(
    `/api/integrations/coder/${action}`,
    action === "set" ? { token } : {},
  );
  return action === "clear"
    ? { configured: false }
    : decoded(decodeGatewayUiCoderConnection(await response.json()));
}

/**
 * The user's Forgejo token (Task-1607) for the gateway's one instance;
 * `null` where the gateway names no instance (its routes answer 404).
 */
export async function fetchForgejo(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiForgejo | null> {
  try {
    return decoded(
      decodeGatewayUiForgejo(await get("/api/integrations/forgejo", signal)),
    );
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Stores the token after the gateway checked it with its Forgejo instance;
 * the token goes only in this POST body and comes back in no answer.
 */
export async function setForgejo(token: string): Promise<GatewayUiForgejo> {
  const response = await post("/api/integrations/forgejo/set", { token });
  return decoded(decodeGatewayUiForgejo(await response.json()));
}

/** Asks Forgejo whether the stored token still works. */
export async function checkForgejo(): Promise<GatewayUiForgejo> {
  const response = await post("/api/integrations/forgejo/check", {});
  return decoded(decodeGatewayUiForgejo(await response.json()));
}

export async function clearForgejo(): Promise<void> {
  await post("/api/integrations/forgejo/clear", {});
}

/** A service whose API key the gateway keeps (Task-1609, Task-1608). */
export type GatewayApiKeyService = "context7" | "brave" | "tempo";

/**
 * The user's Context7, Brave Search or Tempo API key status; `null` where the
 * gateway does not offer the service (its routes answer 404).
 */
export async function fetchApiKey(
  service: GatewayApiKeyService,
  signal: AbortSignal,
): Promise<GatewayUiApiKey | null> {
  try {
    return decoded(
      decodeGatewayUiApiKey(await get(`/api/integrations/${service}`, signal)),
    );
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Stores the key after the gateway checked it with the service; the key
 * goes only in this POST body and comes back in no answer.
 */
export async function setApiKey(
  service: GatewayApiKeyService,
  key: string,
): Promise<GatewayUiApiKey> {
  const response = await post(`/api/integrations/${service}/set`, { key });
  return decoded(decodeGatewayUiApiKey(await response.json()));
}

/** Asks the service whether the stored key still works. */
export async function checkApiKey(
  service: GatewayApiKeyService,
): Promise<GatewayUiApiKey> {
  const response = await post(`/api/integrations/${service}/check`, {});
  return decoded(decodeGatewayUiApiKey(await response.json()));
}

export async function clearApiKey(
  service: GatewayApiKeyService,
): Promise<void> {
  await post(`/api/integrations/${service}/clear`, {});
}

/** The user's Google connection, and whether this gateway offers it. */
export async function fetchGoogle(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiGoogle> {
  return decoded(
    decodeGatewayUiGoogle(await get("/api/integrations/google", signal)),
  );
}

/**
 * Starts "Connect Google": the URL the browser goes to next, accepted only on
 * Google's authorize endpoint.
 */
export async function startGoogleConnect(): Promise<string> {
  const response = await post("/api/integrations/google/connect", {});
  return decoded(decodeGatewayUiGoogleConnectStart(await response.json()))
    .authorizeUrl;
}

export async function clearGoogle(): Promise<void> {
  await post("/api/integrations/google/clear", {});
}

export async function fetchClients(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiClient[]> {
  return decoded(decodeGatewayUiClients(await get("/api/clients", signal)))
    .clients;
}

export async function createEnrollmentCode(
  label: string,
): Promise<GatewayUiEnrollmentCode> {
  const response = await post("/api/clients/code", { label });
  return decoded(decodeGatewayUiEnrollmentCode(await response.json()));
}

export async function revokeClient(clientId: string): Promise<void> {
  await post("/api/clients/revoke", { clientId });
}

export async function mintMcpToken(
  clientId: string,
): Promise<GatewayUiMcpToken> {
  const response = await post("/api/clients/mcp-token", { clientId });
  return decoded(decodeGatewayUiMcpToken(await response.json()));
}

export async function revokeMcpToken(clientId: string): Promise<void> {
  await post("/api/clients/mcp-token/revoke", { clientId });
}

/** The machine's pending request for this user code (Task-1410). */
export async function lookupEnrollment(
  userCode: string,
): Promise<GatewayUiEnrollmentRequest> {
  const response = await post("/api/enrollments/lookup", { userCode });
  return decoded(decodeGatewayUiEnrollmentRequest(await response.json()));
}

/** Approves or denies it for the signed-in user; the first decision wins. */
export async function decideEnrollment(
  userCode: string,
  approve: boolean,
): Promise<void> {
  await post("/api/enrollments/decide", { userCode, approve });
}

/**
 * The signed-in user's request records after `after` in `epoch` (Task-1430),
 * oldest first, at most 500. Without an epoch, or with another one, the
 * answer starts from the oldest kept and names the current epoch.
 */
export async function fetchRequests(
  epoch: string | undefined,
  after: number,
  signal: AbortSignal,
): Promise<GatewayUiRequests> {
  const query = new URLSearchParams({ after: String(after) });
  if (epoch !== undefined) query.set("epoch", epoch);
  return decoded(
    decodeGatewayUiRequests(await get(`/api/requests?${query}`, signal)),
  );
}

/** The user's tool switches, or `null` where the gateway offers none. */
export async function fetchTools(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiTools | null> {
  try {
    return decoded(decodeGatewayUiTools(await get("/api/tools", signal)));
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

/** Turns a tool on or off for one channel, or back to its default (`null`). */
export async function setTool(
  request: GatewayUiToolSet,
): Promise<GatewayUiTools> {
  const response = await post("/api/tools/set", request);
  return decoded(decodeGatewayUiTools(await response.json()));
}

/** The user's direct `/mcp` connections, or `null` where the gateway offers none. */
export async function fetchMcpConnections(
  _key: string,
  signal: AbortSignal,
): Promise<GatewayUiMcpConnections | null> {
  try {
    return decoded(
      decodeGatewayUiMcpConnections(await get("/api/mcp/connections", signal)),
    );
  } catch (err) {
    if (err instanceof GatewayApiError && err.status === 404) return null;
    throw err;
  }
}

/** Replaces a connection's scopes; the next `/mcp` call uses them. */
export async function setMcpScopes(
  grantId: string,
  scopes: string[],
): Promise<GatewayUiMcpConnections> {
  const response = await post("/api/mcp/connections/set", { grantId, scopes });
  return decoded(decodeGatewayUiMcpConnections(await response.json()));
}

/** Ends a connection and its tokens now. */
export async function revokeMcpConnection(
  grantId: string,
): Promise<GatewayUiMcpConnections> {
  const response = await post("/api/mcp/connections/revoke", { grantId });
  return decoded(decodeGatewayUiMcpConnections(await response.json()));
}

/** What a harness's authorization request asks for. */
export async function describeMcpAuthorization(
  request: string,
): Promise<GatewayUiMcpAuthorization> {
  const response = await post("/api/mcp/authorize/describe", { request });
  return decoded(decodeGatewayUiMcpAuthorization(await response.json()));
}

/** Approves (with these scopes) or denies; answers where the browser goes. */
export async function decideMcpAuthorization(
  decision: GatewayUiMcpDecision,
): Promise<string> {
  const response = await post("/api/mcp/authorize/decide", decision);
  return decoded(decodeGatewayUiMcpRedirect(await response.json())).redirect;
}

/**
 * Open Pandeck (AISYS-18): one step towards the user's own Pandeck workspace
 * (found, started or created by the gateway in Coder); the page calls again
 * while it answers `preparing`.
 */
export async function openPandeck(
  request: GatewayUiPandeckOpenRequest,
): Promise<GatewayUiPandeck> {
  const response = await post("/api/pandeck/open", request);
  return decoded(decodeGatewayUiPandeck(await response.json()));
}
