import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { DATA_DIR } from "./config.ts";
import { redactSecrets, storedSecretForms } from "./secretRedaction.ts";
import { saveSettings } from "./settingsService.ts";

test("a stored secret is scrubbed in every form it travels in", async () => {
  await saveSettings({
    github: { token: "fixture-github-value-for-redaction" },
  });
  const stored = "fixture-github-value-for-redaction";
  for (const form of [
    stored,
    encodeURIComponent(stored),
    Buffer.from(stored).toString("base64"),
  ])
    assert.equal(redactSecrets(`got ${form} back`), "got [redacted] back");
});

test("a message truncated partway through a secret loses the fragment", async () => {
  await saveSettings({
    github: { token: "fixture-github-value-for-redaction" },
  });
  assert.equal(
    redactSecrets("HTTP 401: fixture-github-val"),
    "HTTP 401: [redacted]",
  );
});

test("auth header values and URL credentials are scrubbed without being stored", () => {
  assert.equal(
    redactSecrets("Authorization: Bearer fixture-header-value"),
    "Authorization: Bearer [redacted]",
  );
  assert.equal(
    redactSecrets("see https://u%3Ax:p%40ss@host/x"),
    "see https://[redacted]@host/x",
  );
});

test("URL credentials end at the last @ before the path", () => {
  assert.equal(
    redactSecrets("GET https://alice:head@tail@example.invalid/v1 failed"),
    "GET https://[redacted]@example.invalid/v1 failed",
  );
});

test("the gateway settings cache and the box's overrides are not scanned (Task-1652 AC14)", async () => {
  await saveSettings({
    github: { token: "fixture-github-value-for-redaction" },
  });
  const row = {
    id: "codex",
    credentialProfileId: "acct-12345678",
    apiKey: { nested: "fixture-nested-api-value" },
  };
  const dir = join(DATA_DIR, "settings");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gateway-settings.json"),
    JSON.stringify({
      v: 1,
      namespace: "0".repeat(32),
      userId: "u1",
      receivedAt: new Date(0).toISOString(),
      entries: [{ id: "peerSpawnRuntimes", revision: 1, value: [row] }],
      token: "fixture-cache-api-value",
    }),
  );
  writeFileSync(
    join(dir, "box-overrides.json"),
    JSON.stringify({
      v: 1,
      overrides: { peerSpawnRuntimes: [row], token: "fixture-override-api" },
    }),
  );
  const forms = storedSecretForms();
  for (const value of [
    "acct-12345678",
    "fixture-nested-api-value",
    "fixture-cache-api-value",
    "fixture-override-api",
  ])
    assert.ok(!forms.some((form) => form.includes(value)), value);
  assert.ok(forms.includes("fixture-github-value-for-redaction"));
});
