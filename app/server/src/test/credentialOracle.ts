/**
 * A test oracle for credential material in an edge answer (Task-1463 A1,
 * fix-1), written apart from `gatewayTools/upstreamText.ts` so a test never
 * checks the production predicate with itself. Every string of the answer,
 * object keys included, at any depth, must hold no full secret form, no
 * 16-character window of one, and no authorization marker (fix-2), neither
 * as it is nor once or twice JSON-escaped, as a success answer's texts are in
 * the `/mcp` body (fix-4).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

/** Either credential kind; other fields are ignored. */
interface Credential {
  email?: string;
  token?: string;
  accessToken?: string;
}

const WINDOW = 16;

export function syntheticEchoSecret(caseName: string): string {
  return createHash("sha384").update(caseName).digest("base64") + '+/"\\';
}

/** A fixture whose scrubbed length is exactly `size`: 11 per separated echo. */
export function echoGrowth(size: number): string {
  return "7a".repeat(Math.floor(size / 11)) + "a".repeat(size % 11);
}

function base64Variants(text: string): string[] {
  const encoded = Buffer.from(text).toString("base64");
  const plain = encoded.split("=")[0]!;
  const url = plain.replaceAll("+", "-").replaceAll("/", "_");
  return [encoded, plain, url];
}

/** Independent form enumerator. Keep raw then Basic forms for tool fixtures. */
export function oracleForms(credential: Credential): string[] {
  const raw = credential.accessToken ?? credential.token;
  assert.ok(raw !== undefined);
  const basic =
    credential.email === undefined
      ? []
      : base64Variants(`${credential.email}:${raw}`);
  const escaped = JSON.stringify([raw]);
  return [
    ...new Set([
      raw,
      ...basic,
      encodeURIComponent(raw),
      escaped.slice(2, -2),
      ...base64Variants(raw),
    ]),
  ].filter(Boolean);
}

/** Only byte patterns, without auth markers or the tool oracle's JSON walk. */
export function hasEcho(
  value: Buffer | string,
  secret: string,
  email?: string,
): boolean {
  const body = typeof value === "string" ? Buffer.from(value) : value;
  const forms = oracleForms(
    email === undefined ? { accessToken: secret } : { token: secret, email },
  );
  return forms.some((form) => {
    const bytes = Buffer.from(form);
    if (body.includes(bytes)) return true;
    for (let at = 0; at + WINDOW <= bytes.length; at++)
      if (body.includes(bytes.subarray(at, at + WINDOW))) return true;
    return false;
  });
}

/** Every string in `value`, keys included. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value))
    for (const entry of value) stringsIn(entry, out);
  else if (value !== null && typeof value === "object")
    for (const [key, entry] of Object.entries(value)) {
      out.push(key);
      stringsIn(entry, out);
    }
  return out;
}

/** The schemes that mark a credential when whitespace or a control follows. */
const SCHEMES = ["bearer", "basic"];

/** Whether `char` is whitespace or a C0, DEL or C1 control. */
function isGap(char: string): boolean {
  const code = char.codePointAt(0)!;
  return char.trim() === "" || code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** The first authorization marker in `text`: the header name, or a scheme word before a gap. */
function markerIn(text: string): string | undefined {
  const lower = text.toLowerCase();
  if (lower.includes("authorization")) return "authorization";
  for (const scheme of SCHEMES)
    for (
      let at = lower.indexOf(scheme);
      at !== -1;
      at = lower.indexOf(scheme, at + 1)
    ) {
      const next = text.charAt(at + scheme.length);
      if (next !== "" && isGap(next))
        return text.slice(at, at + scheme.length + 1);
    }
  return undefined;
}

/** How often the transport may JSON-escape a string: in the result, then in the body. */
const ESCAPINGS = 2;

/**
 * The first secret form, 16-character window of one, or marker inside `text`
 * or inside its once or twice JSON-escaped form (each `"` as `\"`, each `\`
 * doubled).
 */
function leakIn(text: string, forms: readonly string[]): string | undefined {
  let form = text;
  for (let round = 0; round <= ESCAPINGS; round += 1) {
    const leak = plainLeakIn(form, forms);
    if (leak !== undefined) return leak;
    form = JSON.stringify(form);
  }
  return undefined;
}

/** The first secret form, 16-character window of one, or marker inside `text` as given. */
function plainLeakIn(
  text: string,
  forms: readonly string[],
): string | undefined {
  const marker = markerIn(text);
  if (marker !== undefined) return marker;
  for (const form of forms) {
    if (form.length > 0 && text.includes(form)) return form;
    for (let at = 0; at + WINDOW <= form.length; at += 1) {
      const window = form.slice(at, at + WINDOW);
      if (text.includes(window)) return window;
    }
  }
  return undefined;
}

/** Whether `text` holds a secret form, a 16-character window of one, or a marker. */
export function carriesMaterial(text: string, credential: Credential): boolean {
  return leakIn(text, oracleForms(credential)) !== undefined;
}

/**
 * Asserts that `answer` (a serialized answer, a plain text, or a value)
 * carries no credential material: checked on the raw text and on every
 * string of its parsed JSON.
 */
export function assertNoCredential(
  answer: unknown,
  credential: Credential,
): void {
  const forms = oracleForms(credential);
  const strings = stringsIn(answer);
  if (typeof answer === "string") {
    try {
      stringsIn(JSON.parse(answer), strings);
    } catch {
      // A plain text: checked whole above.
    }
  }
  for (const text of strings) {
    assert.ok(
      leakIn(text, forms) === undefined,
      "unexpected credential material or auth marker",
    );
  }
}
