/**
 * The user's Context7 and Brave Search API keys (Task-1609) and Tempo API
 * token (Task-1608) on the edge: the keyed services, a key's shape, and the
 * `context7`/`brave`/`tempo` record the edge writes and decodes (the vault
 * keeps it opaque, token-only and sealed).
 *
 * A key is a header value, so its shape rule is the key's only; nothing here
 * says anything about what a tool may ask with it. Nothing here logs.
 */
import type { IntegrationRecord } from "./vaultPort.ts";

/** The keyed services, each one vault record of its own name. */
export type KeyedService = "context7" | "brave" | "tempo";

/** Which keyed services the edge offers; read once at edge start. */
export type KeyedServices = Readonly<Record<KeyedService, boolean>>;

/** 1-512 printable ASCII characters, no whitespace. */
const KEY_RE = /^[\x21-\x7e]{1,512}$/;

/** Whether `key` has an API key's shape, checked before any request. */
export function isApiKey(key: unknown): key is string {
  return typeof key === "string" && KEY_RE.test(key);
}

/** A keyed service's record, written and read by the edge only. */
export interface ApiKeyRecord {
  token: string;
  /** Epoch milliseconds. */
  addedAt: number;
}

export function encodeApiKeyRecord(record: ApiKeyRecord): string {
  return JSON.stringify({ token: record.token, addedAt: record.addedAt });
}

/** The record in `text`, checked again; undefined for anything else. */
export function decodeApiKeyRecord(text: string): ApiKeyRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { token, addedAt, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    !isApiKey(token) ||
    typeof addedAt !== "number" ||
    !Number.isFinite(addedAt) ||
    addedAt <= 0
  )
    return undefined;
  return { token, addedAt };
}

/** The user's stored key as the vault answered its record. */
export type ApiKeyRead =
  | { kind: "ok"; record: ApiKeyRecord }
  | { kind: "absent" }
  | { kind: "locked" }
  /** The vault did not answer. */
  | { kind: "unavailable" }
  /** The vault answered a record that does not decode. */
  | { kind: "malformed" };

export function apiKeyOf(record: IntegrationRecord): ApiKeyRead {
  if (!record.ok) {
    if ("absent" in record) return { kind: "absent" };
    if ("locked" in record) return { kind: "locked" };
    return { kind: "unavailable" };
  }
  const decoded = decodeApiKeyRecord(record.credential);
  return decoded ? { kind: "ok", record: decoded } : { kind: "malformed" };
}
