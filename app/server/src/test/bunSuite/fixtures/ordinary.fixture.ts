import { expect, test } from "vitest";

test("ordinary body failure", () => {
  expect("handler reached").toBe("intentional failure");
});

test("body failure with built-in context", ({
  task,
  signal,
  onTestFinished,
}) => {
  expect(task.name).toBe("body failure with built-in context");
  expect(signal.aborted).toBe(false);
  onTestFinished(() => {});
  throw new Error("built-in context handler reached");
});

test("SQLite alias is usable", async () => {
  if (!process.versions.bun) {
    expect(process.versions.node).toBeDefined();
    return;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    expect(db.prepare("SELECT 1 AS value").get()).toEqual({ value: 1 });
  } finally {
    db.close();
  }
});
