import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "claude-background-origin-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { claudeBackgroundWorkBackend } =
  await import("./backgroundWorkBackend.ts");

const OWNER = "owner-session";
const EPOCH = "epoch-1";
let unregister: (() => void) | undefined;

function host(itemIds: string[]): void {
  unregister = claudeBackgroundWorkBackend.registerHost({
    ownerSessionId: OWNER,
    hostEpochKey: EPOCH,
    outputRoot: dataDir,
    stopProviderTask: () => Promise.resolve(),
    interruptBackgroundTurn: () => Promise.resolve(),
    close: () => Promise.resolve(),
    stopAllReserved: () => undefined,
  });
  for (const itemId of itemIds)
    claudeBackgroundWorkBackend.reserveItem(
      OWNER,
      EPOCH,
      itemId,
      `tool-${itemId}`,
    );
}

afterEach(() => {
  unregister?.();
  unregister = undefined;
});

test("an idle report names the job that woke the turn, not the first running one", () => {
  host(["first", "second", "third"]);
  claudeBackgroundWorkBackend.noteItemReported(OWNER, EPOCH, "second", false);
  claudeBackgroundWorkBackend.completeItem(OWNER, EPOCH, "second");
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, EPOCH),
    { itemId: "second", activeCount: 2 },
  );
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, EPOCH),
    { activeCount: 2 },
    "the report is taken by one turn; the next turn has no attribution",
  );
});

test("a report a running turn read does not attribute a later provider turn", () => {
  host(["first", "second"]);
  claudeBackgroundWorkBackend.noteItemReported(OWNER, EPOCH, "first", false);
  claudeBackgroundWorkBackend.noteItemReported(OWNER, EPOCH, "second", true);
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, EPOCH),
    { activeCount: 2 },
  );
});

test("without a report only an unambiguous job is named", () => {
  host(["only"]);
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, EPOCH),
    { itemId: "only", activeCount: 1 },
  );
  claudeBackgroundWorkBackend.completeItem(OWNER, EPOCH, "only");
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, EPOCH),
    { itemId: "only", activeCount: 0 },
    "with nothing running, the last finished job is the only candidate",
  );
});

test("an unknown host attributes nothing", () => {
  assert.deepEqual(
    claudeBackgroundWorkBackend.takeProviderTurnOrigin(OWNER, "missing"),
    { activeCount: 0 },
  );
});
