// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  dirtyStatus,
  featureWorktree,
} from "../../component-preview/fixtures/worktree.ts";
import { mount } from "../test/mount.tsx";
import { WorktreeList } from "./worktreeRowParts.tsx";

it("opens an inspector worktree from its flat row even when it has related Tasks and sessions", () => {
  const main = { ...featureWorktree, id: "main", branch: "main", isMain: true };
  const onOpen = vi.fn();
  const { container } = mount(
    <WorktreeList
      worktrees={[featureWorktree, main]}
      statuses={{ [featureWorktree.id]: dirtyStatus }}
      onOpen={onOpen}
    />,
  );
  const rows = [
    ...container.querySelectorAll<HTMLElement>('[role="treeitem"]'),
  ];
  expect(rows.map((row) => row.dataset.listRowId)).toEqual([
    main.id,
    featureWorktree.id,
  ]);
  expect(rows.every((row) => !row.hasAttribute("aria-expanded"))).toBe(true);
  const feature = rows[1]!;
  expect(feature.textContent).toContain(featureWorktree.branch);
  expect(feature.textContent).toContain("+24");
  act(() => feature.click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(featureWorktree.id);
});
