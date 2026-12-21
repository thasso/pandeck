# Web diff viewer — implementation reference

Relocated from `app/web/src/components/diff/CLAUDE.md` (Task-274) so it stops
costing agent context on every visit. This is a descriptive snapshot of what the
modules in that subtree own; the rules an agent must not violate stay in that
folder's `CLAUDE.md`. Correct or delete a section here when the code moves on.
Relative paths in the body are relative to the original subtree.

## Purpose

The shared diff/file rendering stack on `@pierre/diffs`: one surface for every
diff and code-file view in the app, with remembered display modes.

## Module ownership

- `DiffSurface.tsx` owns diff rendering (full old/new contents preferred for
  Pierre's native context expansion; patch text is the fallback for callers
  without contents). It also owns the IDENTITY of everything handed to Pierre.
  Pierre's render effect carries no dependency array — it runs on every render
  of its React wrapper and compares `options` (shallowly), the file objects and
  the annotations array by reference. A fresh object can rebuild the code DOM
  and re-run parsing and highlighting. Callers build the file and comment config
  inline under pages that re-render on socket broadcasts. The surfaces memoize
  Pierre's props and hold equivalent file and comment configs by value.
  `DiffSurface.stability.test.tsx` checks this with a mocked Pierre. `App.tsx`
  closes the other half by handing each worktree ONE `CommentActions` object for
  the life of the app.
- `FileSurface.tsx` owns plain-file rendering with the same theme/wrap behavior,
  the same line-comment machinery, and the same identity discipline.
- `DiffWorkerProvider.tsx` owns @pierre/diffs worker-pool setup, render-option
  sync, syntax-highlighting progress UI, and completion versioning for diff/file
  surfaces. Its progress pill is a `role="status"` region drawing the shared
  `common/load.tsx` `Spinner` (Task-361 Phase 3c): the app has ONE loading
  glyph, and its own pulsing dot said "something is happening" in a second
  visual language.
- `useDiffScrollRestoration.ts` owns scroll continuity across Pierre host and
  shadow-column replacement: it remembers the surrounding viewport's axes and
  each shadow-root code pane's horizontal offset without causing React renders.
- `diffViewSwitches.ts` lists the remembered display switches (word-level,
  ignore-whitespace, wrap, context) that the worktree header's `…` shows as
  checkbox rows beside its unified/split choice (`diffViewMenuGroups`); the
  style choice is left out where unified is forced.
- `diffOptions.ts` owns the pure prefs → pierre options mapping (Catppuccin
  Latte/Mocha themes, matching `common/highlighter.ts`). Word-level maps to
  Pierre's `word-alt` (joins adjacent changed spans — its own default — not
  plain `word`, which leaves per-token boxes fragmented). Ignore-whitespace maps
  to `parseDiffOptions.ignoreWhitespace`, which Pierre only consults when it
  computes the diff from `oldFile`/`newFile` contents (not for pre-parsed patch
  text).
- `comments.tsx` owns the thread card and `useLineCommentComposer`. Each mounted
  file or diff owns its draft and selection target. The hook returns stable
  annotation entries; the views map them to Pierre's separate file and diff
  annotation types. The thread card is the app-wide thread SHAPE: author, body
  (Markdown, through the shared `common/CommentBody` — one comment body look for
  the whole app, at the size it was typed at rather than the diff's mono
  caption), replies, then ONE bottom row of icon actions — reply (the shared
  `common/CommentComposer`), resolve/reopen, and delete at the far right behind
  a Yes/No confirm, which it previously performed on a single unguarded tap. It
  offers no per-comment handoff to an agent (that is a review, submitted as a
  batch from `../review/`) and no jump (it renders on the line it annotates),
  and it badges the anchor only when it has MOVED. Two anchor modes via
  `LineCommentsConfig`: current-content surfaces (no `refOid`) display threads
  at re-anchored `current` positions; committed surfaces pass `refOid` (the
  resolved commit oid of the displayed new side) — threads then display at their
  immutable creation anchors for exactly that commit, and new comments are
  created with `NewWorktreeCommentAnchor.ref` so the server snapshots them at
  that commit.

## Contract notes and rationale

- Import this folder only lazily (`React.lazy`) — it pulls the pierre + Shiki
  stack into its own chunk; never static-import it from the main bundle.
- Diff display modes live in `usePrefs` (`diffStyle`, `diffWordLevel`,
  `diffWrap`, `diffExpandContext`) so every surface follows one remembered
  configuration. Exception: split is a desktop-only mode — mobile surfaces
  render unified regardless of the pref (the worktree page passes override prefs
  and hides the style toggle) without writing the pref back.
- Pierre renders in shadow DOM and ships no CSS; do not add stylesheet imports
  for it. Typography is set ONLY through the four supported host custom
  properties: every `File`/`FileDiff`/`MultiFileDiff` carries the
  `app-diff-host` class (`index.css`), which maps `--diffs-font-family`→central
  mono, `--diffs-header-font-family`→central sans, `--diffs-font-size`→scaled
  `caption` token, and `--diffs-line-height`→the `caption` line height, so
  diff/file code matches Shiki exactly and tracks the text-scale preference. Do
  not fork Pierre's internal selectors or use render options for fonts.
- Pass a `cacheKey` that changes with the rendered content/patch so pierre's
  worker highlight caching stays correct.
- Diff/file surfaces should subscribe to `DiffWorkerProvider` completion
  versioning and remount their pierre view when background highlighting
  finishes; this makes cached highlighted output appear automatically even if
  the underlying web component misses an async paint. Every surface also runs
  `useDiffScrollRestoration`: Pierre owns horizontal scrolling in shadow-root
  code panes while the page owns vertical scrolling outside them, and a host or
  column replacement must restore both independently. Mutation and resize
  observation covers asynchronous highlight paints and layout changes as well as
  React remounts.
- Native code text selection arms the route's Add-comment action. Pierre's
  gutter utility and line-number selection are off; bare row taps never create
  comments. `DiffCommentBarProvider` coordinates selected targets from lazily
  mounted files in a changeset and publishes
  `{ canComment, onComment, pendingCount, onSubmitReview }` through
  `review/CommentActuation.tsx`. The route's Add-comment action consumes the
  active selection. Pierre's controlled `selectedLines` highlights a linked
  `#L…` range, not the native text selection.
- `useDiffTextSelection` reads a native range inside a single Pierre shadow root
  and maps its endpoints to offsets in the displayed new-file text. A selection
  can span lines: the selector keeps the full quote and the last line gets the
  annotation. Patch-only views lack full text to map the selection. If either
  endpoint is on the deletions side, a toast explains that comments attach to
  the new side of a diff.
- Safari clamps ordinary `getRangeAt()` results at a shadow boundary. The hook
  asks for `Selection.getComposedRanges({ shadowRoots })` where available, with
  the variadic `getComposedRanges(...shadowRoots)` fallback used by Safari
  17–18.1. It rejects ranges outside the view. A collapsed or invalid range, an
  outside pointer-down, or Escape clears that view's snapshot. Pointer-down on
  `[data-comment-actuation]` or the legacy `[data-comment-bar]` is exempt; shell
  actuation controls prevent its default so the click can consume the snapshot
  before iOS collapses the selection.
- The inline `common/CommentComposer` row opens below the last selected line.
  Opening clears both the native selection and Pierre's range highlight. The
  view cannot publish another target while its draft is open. Enter sends,
  Shift+Enter inserts a newline, and Escape or Cancel closes the composer. Only
  an empty draft closes on an outside tap. Pierre retargets shadow-DOM taps to
  `.app-diff-host`, so taps inside a diff or file do not dismiss it.
- Following a comment LANDS ON IT: `LineCommentsConfig.focus` ({ commentId,
  nonce }) names a thread, and `useFocusComment` scrolls the annotation into
  view and rings it briefly. Each thread's annotation carries a
  `data-comment-anchor` marker for exactly that lookup — the annotation itself
  is Pierre's, so nothing of ours could find it otherwise — and the search
  RETRIES for a bounded number of frames, because the annotation arrives
  asynchronously and in changeset mode the file's section only mounts once the
  scroll brings it near the viewport. The surfaces wrap their Pierre element in
  a `display: contents` div purely to have a light-DOM root to query; it adds no
  box.
- Comment/reply textareas mirror the chat composer's typography (`16px`, relaxed
  line height, inherited sans font) on every viewport. Do NOT use React
  `autoFocus` on coarse pointers: focusing as Pierre inserts the annotation
  makes iOS Safari zoom/pan the visual viewport to a corner despite the 16px
  field. The Add-comment handler focuses a temporary input during the tap, then
  the new-comment field takes focus with `preventScroll` when its annotation
  mounts. Reply only requests autofocus on fine pointers. Keep annotation chrome
  compact: subtle edge accent rather than a nested card, transparent field, two
  rows, and short action controls.

## Verification commands

- Run `pnpm --filter @assistant/web build` (chunk budgets) for changes here.
