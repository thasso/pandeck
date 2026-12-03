import { expect, it } from "vitest";
import type {
  WorktreeChangeFile,
  WorktreeSubmoduleChange,
} from "@assistant/shared";
import { buildChangeNavigatorEntries } from "./WorktreeFileNavigator.tsx";
import { overlayChanges } from "./WorktreeFileTree.tsx";

/**
 * A submodule root shows once: a decorated folder when its inner files are
 * listed (nested roots inside it), or its single gitlink row, decorated with
 * why, when they are not (`docs/worktree-submodules.md`).
 */

const file = (
  path: string,
  extra: Partial<WorktreeChangeFile> = {},
): WorktreeChangeFile => ({
  path,
  status: "modified",
  additions: 1,
  deletions: 0,
  binary: false,
  ...extra,
});

const outer: WorktreeSubmoduleChange = {
  path: "vendor/lib",
  files: 0,
  subtreeFiles: 2,
};
const nested: WorktreeSubmoduleChange = {
  path: "vendor/lib/deps/inner",
  parent: "vendor/lib",
  files: 1,
  subtreeFiles: 1,
};
const fallback: WorktreeSubmoduleChange = {
  path: "vendor/lib/deps/big",
  parent: "vendor/lib",
  files: 0,
  subtreeFiles: 0,
  unexpanded: "too-many-files",
};

it("decorates expanded roots as folders and a fallback root as its one row", () => {
  const entries = buildChangeNavigatorEntries(
    [
      file("vendor/lib/deps/inner/x.ts", { submodule: nested.path }),
      file("vendor/lib/deps/big", { submodule: outer.path }),
    ],
    [outer, nested, fallback],
  );
  expect(
    entries.map((entry) => [
      entry.kind,
      entry.path,
      entry.submodule?.toString() && "sub",
    ]),
  ).toEqual([
    ["file", "vendor/lib/deps/inner/x.ts", undefined],
    ["file", "vendor/lib/deps/big", "sub"],
    ["dir", "vendor/lib", "sub"],
    ["dir", "vendor/lib/deps/inner", "sub"],
  ]);
  // Never both a file and a folder for one root.
  const roots = entries.filter((entry) => entry.submodule);
  expect(new Set(roots.map((entry) => entry.path)).size).toBe(roots.length);
});

it("marks a submodule folder from a change row at its own path, and puts a removed one back as a folder", () => {
  const removed: WorktreeSubmoduleChange = {
    path: "gone",
    files: 0,
    subtreeFiles: 0,
    unexpanded: "deleted",
  };
  const { entries, syntheticDirs } = overlayChanges(
    [
      {
        kind: "dir",
        path: "vendor",
        name: "vendor",
      },
      {
        kind: "dir",
        path: "vendor/lib",
        name: "lib",
        submodule: { checkedOut: true },
      },
    ],
    ["", "vendor"],
    [
      file("vendor/lib", { additions: 0 }),
      file("gone", { status: "deleted", additions: 0 }),
    ],
    [
      {
        path: "vendor/lib",
        files: 0,
        subtreeFiles: 0,
        unexpanded: "commits-missing",
      },
      removed,
    ],
  );
  const lib = entries.find((entry) => entry.path === "vendor/lib")!;
  expect(lib.status).toBe("modified");
  expect(lib.files).toBe(1);
  expect(lib.submodule).toMatchObject({ unexpanded: "commits-missing" });
  const gone = entries.find((entry) => entry.path === "gone")!;
  expect(gone.kind).toBe("dir");
  expect(gone.status).toBe("deleted");
  expect(syntheticDirs).toContain("gone");
  expect(entries.filter((entry) => entry.path === "gone")).toHaveLength(1);
});
