/**
 * What the gateway UI needs of the edge's accounts and logins (Task-1402
 * B2), defined here as `users.ts` defines the users: the edge's composition
 * adapts its user-scoped operations (`gateway/userOperations.ts`) to it, so
 * this directory imports nothing from `gateway/`.
 *
 * The user and the actor always come from the session. A refusal is an
 * `AccountsRefusal` with a fixed code; anything else thrown means the
 * registry is unavailable.
 */
import type {
  GatewayUiAccount,
  GatewayUiCompatSaveRequest,
  GatewayUiLogin,
  GatewayUiLoginReason,
  GatewayUiLoginStartRequest,
  GatewayUiLoginState,
  GatewayUiProvider,
} from "@assistant/shared/gatewayUi";

/** A signed-in session as the actor of its logins. */
export interface GatewayWebActor {
  actorId: string;
  userId: string;
  /** False once the session ended or expired: its logins cannot commit. */
  active(): boolean;
}

/** A login as the edge keeps it, before the browser projection. */
export interface GatewayWebLoginView {
  kind: GatewayUiProvider;
  state: GatewayUiLoginState;
  reason?: GatewayUiLoginReason;
  output: string;
  cursor: number;
  url?: string;
  code?: string;
}

export type AccountsRefusalCode =
  | "unknown_account"
  | "unknown_login"
  | "login_unavailable"
  // A compatible save's (Task-1617): the edge's fixed codes, and
  // `bad_request` for a request its decoder refused.
  | "bad_request"
  | "compat_invalid_url"
  | "compat_invalid_key"
  | "compat_stale"
  | "limit_reached"
  | "integration_busy"
  | "vault_locked"
  | "vault_unavailable"
  // A model discovery's (Task-1617 PR2), beside the save's codes above.
  | "compat_unreachable"
  | "compat_tls"
  | "compat_rejected"
  | "compat_not_found"
  | "compat_failed"
  | "compat_timeout"
  | "compat_invalid_models"
  | "compat_credential_echo"
  | "compat_key_missing";

export class AccountsRefusal extends Error {
  constructor(readonly code: AccountsRefusalCode) {
    super(code);
  }
}

/** A discovery ended by the page's abort: no refusal, nothing to answer. */
export class AccountsCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export interface GatewayWebAccounts {
  /** The user's login accounts, then their edge-owned compatible ones. */
  list(userId: string): GatewayUiAccount[];
  /** Removes a login or compatible account the user owns. */
  remove(userId: string, accountId: string): void;
  /**
   * Creates or edits one of the user's compatible accounts (Task-1617) with
   * Pandeck's `compat.save` rules; answers its id. It may still be running
   * when the page stops waiting, and then lands as if it had been answered.
   */
  saveCompat(
    userId: string,
    request: GatewayUiCompatSaveRequest,
  ): Promise<{ accountId: string }>;
  /**
   * Discovers one of the user's compatible accounts' models on the edge
   * (Task-1617 PR2) and saves them; answers their count. `signal` aborts
   * it unless its save is already queued; then it throws
   * `AccountsCancelled`.
   */
  testCompat(
    userId: string,
    accountId: string,
    signal: AbortSignal,
  ): Promise<{ models: number }>;
  start(
    actor: GatewayWebActor,
    start: GatewayUiLoginStartRequest,
  ): { loginId: string; accountId: string };
  input(actor: GatewayWebActor, loginId: string, text: string): void;
  cancel(actor: GatewayWebActor, loginId: string): void;
  read(
    actor: GatewayWebActor,
    loginId: string,
    cursor: number,
  ): GatewayWebLoginView;
  /** The session ended: its logins are cancelled. */
  endActor(actorId: string): void;
}

/**
 * What the page may see of a login: its state, a fixed reason, its output,
 * and a ChatGPT login's link and code only once both are known. Never the
 * driver's error text.
 */
export function browserLogin(view: GatewayWebLoginView): GatewayUiLogin {
  return {
    state: view.state,
    ...(view.reason ? { reason: view.reason } : {}),
    output: view.output,
    cursor: view.cursor,
    ...(view.kind === "openai-codex" &&
    view.url !== undefined &&
    view.code !== undefined
      ? { device: { verificationUri: view.url, userCode: view.code } }
      : {}),
  };
}

const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 200;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isId = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= MAX_ID_CHARS;

/** A body's JSON, or undefined when it is not JSON. */
export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** `{kind, accountId?, name?}`; any other field (a `userId`) is ignored. */
export function decodeStartRequest(
  value: unknown,
): GatewayUiLoginStartRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, accountId, name } = value;
  if (kind !== "claude" && kind !== "openai-codex") return undefined;
  if (accountId !== undefined && !isId(accountId)) return undefined;
  if (
    name !== undefined &&
    (typeof name !== "string" || name.length > MAX_NAME_CHARS)
  )
    return undefined;
  return {
    kind,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

/** `{accountId}`. */
export function decodeAccountRequest(value: unknown): string | undefined {
  return isRecord(value) && isId(value.accountId) ? value.accountId : undefined;
}

/** `{loginId}`. */
export function decodeLoginRequest(value: unknown): string | undefined {
  return isRecord(value) && isId(value.loginId) ? value.loginId : undefined;
}

/** `{loginId, text}`. */
export function decodeInputRequest(
  value: unknown,
): { loginId: string; text: string } | undefined {
  if (!isRecord(value) || !isId(value.loginId)) return undefined;
  return typeof value.text === "string"
    ? { loginId: value.loginId, text: value.text }
    : undefined;
}

/** A read's `cursor`: absent is 0, otherwise a non-negative integer. */
export function decodeCursor(value: string | null): number | undefined {
  if (value === null) return 0;
  if (!/^\d{1,9}$/.test(value)) return undefined;
  return Number(value);
}
