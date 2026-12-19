/**
 * Which ignored paths the cleanup queue treats as rebuildable caches. Anything
 * this answers `true` for is deleted by a bulk removal without being named, so
 * the table leans on the cases that must NOT pass.
 */
import { describe, expect, it } from "vitest";
import { isRebuildableIgnoredPath } from "./worktreeIgnoredFiles.ts";

describe("isRebuildableIgnoredPath", () => {
  it.each([
    "node_modules/",
    "app/web/node_modules/",
    "dist/",
    "app/web/dist/",
    ".venv/",
    "packages/x/.turbo/",
    "__pycache__/",
    ".DS_Store",
    "src/.DS_Store",
    "tsconfig.tsbuildinfo",
    "app/server/.eslintcache",
  ])("treats %s as a rebuildable cache", (path) => {
    expect(isRebuildableIgnoredPath(path)).toBe(true);
  });

  it.each([
    ".env",
    "app/.env.local",
    "data/local.db",
    "notes/",
    // A file git names by itself sits in a directory it does NOT ignore: a
    // cache-like name further up proves nothing about it.
    "config/build/.env",
    "dist/secrets.json",
    "node_modules/.cache-notes.txt",
    // A FILE named like a cache directory is not one.
    "build",
    "out",
    // A directory merely containing a cache name is not that cache.
    "node_modules_backup/",
    "my-dist/",
  ])("names %s as something removal would delete", (path) => {
    expect(isRebuildableIgnoredPath(path)).toBe(false);
  });
});
