# Diff and file surfaces

- Pierre renders in shadow DOM and ships no CSS. Never import a stylesheet for
  it or fork its internal selectors; typography is set only through the four
  supported host custom properties on `app-diff-host`.
- Pass a `cacheKey` that changes with the rendered content or patch, remount the
  pierre view on worker completion, and keep `useDiffScrollRestoration` on every
  surface so host/column replacement cannot reset either scroll axis.
- The `options`, file and annotation objects handed to pierre must be the SAME
  objects while their content is unchanged: its render effect compares them by
  identity, so a fresh one rebuilds the code DOM and re-runs highlighting.
  Callers build them inline; hold them by value
  (`DiffSurface.stability.test.tsx`).
- Native code text selection arms the route's Add-comment action. Keep the whole
  selected quote and attach at its last line. Leave Pierre's gutter utility and
  line-number selection disabled. Bare row taps never create comments. Clear the
  selection when opening the composer and do not publish another target from
  that surface while its draft is open.
- Slotted annotations inherit `white-space: pre`; reset it or comments never
  wrap.
- Never use React `autoFocus` on coarse pointers here: focusing as the
  annotation appears makes iOS Safari zoom and pan the visual viewport.
- Comments attach to the additions/current side only. A selection with either
  end on the deletions side must explain why it cannot be used.
- Committed surfaces pass `refOid` so threads render at their immutable creation
  anchors; current-content surfaces re-anchor instead.
- Split is desktop-only: a mobile surface renders unified through override prefs
  and never writes the shared `usePrefs` display mode back.
