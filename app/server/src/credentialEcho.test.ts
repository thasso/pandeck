import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { credentialForms, credentialMatcher } from "./credentialEcho.ts";
import {
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "./test/credentialOracle.ts";

const REDACTED = "[redacted]";
const MiB = 1024 * 1024;

function matcher(secret: string, user?: string) {
  return credentialMatcher(credentialForms(secret, user));
}

function scrub(secret: string, input: string, expected: string): void {
  const result = matcher(secret).scrub(Buffer.from(input), 1024);
  assert.equal(result.kind, "scrubbed");
  assert.ok("body" in result && result.body.toString() === expected);
}

test("each independently enumerated whole form and 16-byte window is recognized", () => {
  // Non-ASCII here exercises byte windows that start inside a UTF-8 character.
  const secret = syntheticEchoSecret("unit forms") + "\uffff";
  const email = "test@example.org";
  const forms = oracleForms({ token: secret, email });
  const index = matcher(secret, email);
  for (const form of forms) {
    const bytes = Buffer.from(form);
    const whole = index.scrub(bytes, 4096);
    assert.equal(whole.kind, "scrubbed");
    assert.ok("body" in whole && whole.body.toString() === REDACTED);
    for (let at = 0; at + 16 <= bytes.length; at++) {
      const window = bytes.subarray(at, at + 16);
      for (const prefix of [true, false]) {
        const gap = Buffer.from("~");
        const body = Buffer.concat(prefix ? [window, gap] : [gap, window]);
        const result = index.scrub(body, 4096);
        assert.equal(result.kind, "scrubbed");
        assert.ok(
          "body" in result &&
            result.body.toString() ===
              (prefix ? `${REDACTED}~` : `~${REDACTED}`),
        );
      }
    }
  }
  assert.equal(index.holds(secret.slice(0, 15)), false);
});

test("clean input is returned by identity and ordinary UTF-8 around a run survives", () => {
  const secret = syntheticEchoSecret("clean");
  const input = Buffer.from("ordinary non-matching input");
  const clean = matcher(secret).scrub(input, input.length);
  assert.equal(clean.kind, "clean");
  assert.ok("body" in clean && clean.body === input);
  scrub(secret, `値${secret}🏼`, `値${REDACTED}🏼`);
});

test("touching and overlapping matches become one run, even across a shorter earlier hit", () => {
  scrub("7", "7".repeat(1000), REDACTED);
  scrub("4711", "a4711b", `a${REDACTED}b`);
  const patterns = ["ab", "abcxyz", "yzabc"].map((s) => Buffer.from(s));
  const combined = credentialMatcher(patterns).scrub(
    Buffer.from("!ababcxyzabc!"),
    1024,
  );
  assert.equal(combined.kind, "scrubbed");
  assert.ok("body" in combined && combined.body.toString() === `!${REDACTED}!`);
});

test("recheck catches a collision with the placeholder and with newly joined bytes", () => {
  assert.equal(
    matcher("redact").scrub(Buffer.from("x redact y"), 1024).kind,
    "unsafe",
  );
  assert.equal(matcher("]x").scrub(Buffer.from("]]xx"), 1024).kind, "unsafe");
  assert.equal(
    matcher("\ufffd").scrubText(Buffer.from([0xff]), 1024).kind,
    "unsafe",
  );
});

test("separated matches really grow; overflow stops without writing past the bound", () => {
  const bytes = Buffer.from("7a".repeat(1000));
  const work = { trieProbes: 0, transitionSlots: 0, scannedBytes: 0 };
  const index = credentialMatcher(credentialForms("7"), work);
  assert.equal(index.scrub(bytes, 5000).kind, "too_large");
  assert.ok(work.scannedBytes < bytes.length);
  const exact = index.scrub(bytes, 11000);
  assert.equal(exact.kind, "scrubbed");
  assert.ok(
    "body" in exact && exact.body.toString() === `${REDACTED}a`.repeat(1000),
  );
  const cut = index.scrub(bytes, 100, true);
  assert.equal(cut.kind, "scrubbed");
  assert.ok(
    "body" in cut &&
      cut.truncated &&
      cut.body.toString() === `${REDACTED}a`.repeat(9),
  );
});

test("exact transitions distinguish near neighbors in all byte groups without false positives", () => {
  const patterns = Array.from({ length: 256 }, (_, byte) => {
    const pattern = Buffer.alloc(16, 97);
    pattern[15] = byte;
    return pattern;
  });
  // A shared 15-byte prefix fans out over every group, except one deliberately absent byte.
  patterns.splice(1, 1);
  const index = credentialMatcher(patterns);
  for (const pattern of patterns)
    assert.equal(index.scrub(pattern, 16).kind, "scrubbed");
  const missing = Buffer.alloc(16, 97);
  missing[15] = 1;
  assert.equal(index.scrub(missing, 16).kind, "clean");
});

test("long ambiguous prefixes and high hit density have bounded work", () => {
  const secret = "a".repeat(15) + "b" + "a".repeat(15) + "c" + "abcdefgh";
  const near = Buffer.alloc(MiB, 97);
  near.write(secret.slice(0, 16), near.length - 16);
  const result = matcher(secret).scrub(near, near.length);
  assert.equal(result.kind, "scrubbed");
  assert.ok(
    "body" in result &&
      result.body.length === near.length - 6 &&
      result.body.subarray(-10).toString() === REDACTED,
  );

  const forms = credentialForms("a".repeat(39) + "b");
  const windows = forms.reduce(
    (n, form) => n + Math.max(1, form.length - 15),
    0,
  );
  const work = { trieProbes: 0, transitionSlots: 0, scannedBytes: 0 };
  const dense = credentialMatcher(forms, work).scrub(
    Buffer.alloc(MiB, 97),
    MiB,
  );
  assert.ok("body" in dense && dense.body.toString() === REDACTED);
  assert.equal(work.scannedBytes, MiB + 10);
  assert.ok(work.trieProbes <= 16 * 256 * windows);
  assert.ok(work.transitionSlots <= 48 * 16 * windows + 256 * 1024 + 16);
});

test("resource cases: repetitive, near misses, sparse and largest OAuth-shaped credential", () => {
  const secret = syntheticEchoSecret("resources").slice(4);
  const full = matcher(secret).scrub(Buffer.alloc(16 * MiB, secret), 16 * MiB);
  assert.ok(
    "body" in full &&
      full.kind === "scrubbed" &&
      full.body.toString() === REDACTED &&
      !hasEcho(full.body, secret),
  );

  const nearSecret = "a".repeat(15) + "b";
  for (const data of ["a".repeat(15) + "~", "b"])
    assert.equal(
      matcher(nearSecret).scrub(Buffer.alloc(16 * MiB, data), 16 * MiB).kind,
      "clean",
    );

  const sparse = Buffer.alloc(40 * MiB, 126);
  sparse.write(secret.slice(7, 23), sparse.length - 16);
  const answer = matcher(secret).scrub(sparse, sparse.length);
  assert.ok(
    "body" in answer &&
      answer.body.length === sparse.length - 6 &&
      answer.body.subarray(-10).toString() === REDACTED,
  );

  const largest = Array.from({ length: 130 }, (_, i) =>
    createHash("sha384").update(String(i)).digest("base64"),
  )
    .join("")
    .slice(0, 8192);
  const offRoot = largest.slice(0, -16) + "a".repeat(15) + "b";
  const work = { trieProbes: 0, transitionSlots: 0, scannedBytes: 0 };
  const offRootMiss = Buffer.alloc(MiB, 97);
  const miss = credentialMatcher(credentialForms(offRoot), work).scrub(
    offRootMiss,
    MiB,
  );
  assert.ok(miss.kind === "clean" && miss.body === offRootMiss);
  assert.equal(work.scannedBytes, MiB);

  const oauthBody = Buffer.alloc(4 * MiB, 126);
  oauthBody.write(largest.slice(10, 26), oauthBody.length - 16);
  const oauth = matcher(largest).scrub(oauthBody, oauthBody.length);
  assert.ok(
    "body" in oauth &&
      oauth.body.length === oauthBody.length - 6 &&
      oauth.body.subarray(-10).toString() === REDACTED,
  );
});
