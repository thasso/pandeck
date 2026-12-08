/**
 * The local Google credential oracle (Task-1575 AC6, t1458-a2 O6), measured
 * on this process: while `run` runs, every `fetch` is recorded and answered
 * 503, and `DATA_DIR/settings/google.json` is read before and after.
 *
 * Seeded with {@link seedStaleGoogleCredential}, ANY local credential use
 * either refreshes the expired access token (a fetch to `oauth2.googleapis.com`)
 * or writes the file, and any local tool use fetches a Google API host. So
 * zero Google requests and a byte-identical file mean no local credential was
 * used, while reading `enabled` (a catalog gate, `PRODUCTS.google`) changes
 * neither. A test file using it needs a configured OAuth client (mock
 * `config.ts`'s `GOOGLE_OAUTH_CLIENT_ID` and `_SECRET`), or the local path
 * stops before any request and a positive control could not see it.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";

const googleFile = () => join(DATA_DIR, "settings", "google.json");

/** The file's bytes, or undefined while it is absent. */
function fileBytes(): Buffer | undefined {
  try {
    return readFileSync(googleFile());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Stores a local Google credential whose access token has expired, so any
 * use of it refreshes first; Google is on unless `enabled` says otherwise.
 */
export function seedStaleGoogleCredential(enabled = true): void {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(
    googleFile(),
    `${JSON.stringify(
      {
        enabled,
        accountEmail: "stale@example.com",
        refreshToken: "rt-stale",
        accessToken: "stale",
        accessTokenExpiresAt: Date.now() - 60_000,
        grantedScopes: ["https://www.googleapis.com/auth/gmail.modify"],
      },
      null,
      2,
    )}\n`,
  );
}

/** Removes the seeded file. */
export function clearGoogleCredential(): void {
  rmSync(googleFile(), { force: true });
}

/** Whether `url` names a Google host: `accounts.google.com` or `*googleapis.com`. */
function isGoogleHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "accounts.google.com" || host.endsWith("googleapis.com");
  } catch {
    return false;
  }
}

interface GoogleUse<T> {
  /** What `run` answered, or the error it threw. */
  outcome: { ok: true; value: T } | { ok: false; error: unknown };
  /** Every request to a Google host, as `METHOD url`. */
  googleRequests: string[];
  /** Every request at all, as `METHOD url`. */
  requests: string[];
  /** Whether `google.json` has the same bytes (or is still absent) after. */
  fileUnchanged: boolean;
}

/** Runs `run` under the oracle; `fetch` is restored after. */
export async function observeGoogleUse<T>(
  run: () => Promise<T>,
): Promise<GoogleUse<T>> {
  const before = fileBytes();
  const requests: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    requests.push(`${method} ${url}`);
    return new Response('{"error":"unavailable"}', { status: 503 });
  }) as typeof fetch;
  let outcome: GoogleUse<T>["outcome"];
  try {
    outcome = { ok: true, value: await run() };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    globalThis.fetch = original;
  }
  const after = fileBytes();
  return {
    outcome,
    requests,
    googleRequests: requests.filter((request) =>
      isGoogleHost(request.slice(request.indexOf(" ") + 1)),
    ),
    fileUnchanged:
      before === undefined
        ? after === undefined
        : after !== undefined && before.equals(after),
  };
}

/** Asserts the oracle saw no local Google credential use. */
export function assertNoLocalGoogleUse(use: GoogleUse<unknown>): void {
  assert.deepEqual(use.googleRequests, [], "requests to Google hosts");
  assert.ok(use.fileUnchanged, "google.json changed");
}
