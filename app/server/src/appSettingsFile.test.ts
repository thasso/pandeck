import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, test } from "vitest";
import {
  APP_SETTINGS_PATH,
  readStoredAppSettings,
  writeStoredAppSettings,
} from "./appSettingsFile.ts";

const settingsDir = dirname(APP_SETTINGS_PATH);

afterEach(() => {
  if (existsSync(settingsDir)) chmodSync(settingsDir, 0o700);
  rmSync(APP_SETTINGS_PATH, { force: true });
});

test("a missing settings file reads as no stored settings", () => {
  mkdirSync(settingsDir, { recursive: true });
  rmSync(APP_SETTINGS_PATH, { force: true });
  assert.deepEqual(readStoredAppSettings(), {});
});

// Root reads through any mode, so there is nothing to deny.
test.skipIf(process.getuid?.() === 0)(
  "an unreadable settings file throws instead of reading as defaults",
  () => {
    writeStoredAppSettings({ sessionStatus: { enabled: true } });
    // Without search permission existsSync calls the file absent.
    chmodSync(settingsDir, 0o600);
    assert.equal(existsSync(APP_SETTINGS_PATH), false);
    assert.throws(() => readStoredAppSettings(), {
      message: new RegExp(
        `^Failed to read app settings at ${APP_SETTINGS_PATH}: EACCES`,
      ),
    });
    chmodSync(settingsDir, 0o700);
    assert.deepEqual(readStoredAppSettings(), {
      sessionStatus: { enabled: true },
    });
  },
);
