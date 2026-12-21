/** The edge owns Coder identity checks and deployment binding; the vault keeps an opaque record. */
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import { coderJson, coderOrigin } from "./coderHttp.ts";
import type { IntegrationRecord, VaultPort } from "./vaultPort.ts";

export function isCoderId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 36 &&
    value !== "00000000-0000-0000-0000-000000000000" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  );
}

export function isCoderToken(value: unknown): value is string {
  return (
    typeof value === "string" && /^[\x21-\x7e]{1,255}(?![\s\S])/.test(value)
  );
}

function isUsername(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(value)
  );
}

interface CoderTokenRecord {
  kind: "coder-token";
  v: 1;
  deploymentUrl: string;
  coderUserId: string;
  username: string;
  token: string;
  addedAt: number;
}

export function encodeCoderTokenRecord(
  record: Omit<CoderTokenRecord, "kind" | "v">,
): string {
  return JSON.stringify({ kind: "coder-token", v: 1, ...record });
}

function decodeCoderTokenRecord(text: string): CoderTokenRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const {
    kind,
    v,
    deploymentUrl,
    coderUserId,
    username,
    token,
    addedAt,
    ...rest
  } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    kind !== "coder-token" ||
    v !== 1 ||
    typeof deploymentUrl !== "string" ||
    !coderOrigin(deploymentUrl) ||
    !isCoderId(coderUserId) ||
    !isUsername(username) ||
    !isCoderToken(token) ||
    typeof addedAt !== "number" ||
    !Number.isSafeInteger(addedAt) ||
    addedAt <= 0 ||
    credentialMatcher(credentialForms(token)).holds(username)
  )
    return undefined;
  return { kind, v, deploymentUrl, coderUserId, username, token, addedAt };
}

type CoderRecordRead =
  | { kind: "ok"; record: CoderTokenRecord }
  | { kind: "absent" | "locked" | "unavailable" | "reconnect" };

/** Never returns a usable token for a different configured deployment. */
export async function readCoderToken(
  vault: Pick<VaultPort, "integrationGet">,
  userId: string,
  deploymentUrl: string,
  signal?: AbortSignal,
): Promise<CoderRecordRead> {
  let answer: IntegrationRecord;
  try {
    answer = await vault.integrationGet(
      userId,
      "coder",
      signal ? { signal } : {},
    );
  } catch {
    return { kind: "unavailable" };
  }
  if (!answer.ok) {
    if ("absent" in answer) return { kind: "absent" };
    if ("locked" in answer) return { kind: "locked" };
    return { kind: "unavailable" };
  }
  const record = decodeCoderTokenRecord(answer.credential);
  return record?.deploymentUrl === deploymentUrl
    ? { kind: "ok", record }
    : { kind: "reconnect" };
}

type CoderUser =
  | { kind: "ok"; id: string; username: string }
  | { kind: "invalid" | "rejected" | "forbidden" | "unreachable" };

export async function coderUser(
  deploymentUrl: string,
  token: string,
  endpoint?: TokenEndpoint,
  signal?: AbortSignal,
): Promise<CoderUser> {
  const origin = coderOrigin(deploymentUrl);
  if (!origin || !isCoderToken(token)) return { kind: "invalid" };
  const deadline = AbortSignal.timeout(8_000);
  const answer = await coderJson({
    origin,
    token,
    endpoint,
    path: "/api/v2/users/me",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    maxBytes: 64 * 1024,
  });
  if (answer.kind === "status") {
    if (answer.status === 401) return { kind: "rejected" };
    if (answer.status === 403) return { kind: "forbidden" };
  }
  if (answer.kind !== "ok" || !answer.body || typeof answer.body !== "object")
    return { kind: "unreachable" };
  const { id, username } = answer.body as Record<string, unknown>;
  if (!isCoderId(id) || !isUsername(username)) return { kind: "unreachable" };
  if (credentialMatcher(credentialForms(token)).holds(username))
    return { kind: "unreachable" };
  return { kind: "ok", id, username };
}
