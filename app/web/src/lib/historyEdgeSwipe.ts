import type { ShellEdgeSwipe } from "../components/shell/AppShell.tsx";

type Navigate = () => void | Promise<void>;

/**
 * What the phone's screen-edge pulls do on this screen (`app/web/docs/ui-shell.md`,
 * Small Screens): the leading edge is history Back, the trailing edge history
 * Forward, each armed only when it has somewhere to go.
 *
 * Back with nothing behind it — a deep link, a notification tap, a cold launch —
 * still leaves an object screen: a document by its own Close, anything else for
 * its section's list, REPLACING the entry so the next pull does not bring the
 * screen straight back. A list screen with nothing behind it arms nothing.
 *
 * The list is drawn under the leaving screen only when Back provably lands on
 * it: the recorded href of the entry behind matches the selected section's list
 * path. Everything else gets the shell's plain backdrop.
 */
export function historyEdgeSwipe(input: {
  /** Whether the host lets the app claim the screen edges at all. */
  ownsEdges: boolean;
  canBack: boolean;
  canForward: boolean;
  /** The href recorded for the entry behind, if any. */
  backHref: string | undefined;
  /** The selected section's list path. */
  sectionPath: string;
  /** The current screen IS the section list (the left panel as a screen). */
  browserScreen: boolean;
  /** The route is a document; `documentClose` is its Close, once registered. */
  documentRoute: boolean;
  documentClose: Navigate | undefined;
  back: Navigate;
  forward: Navigate;
  /** Leave for the section list in place of the current entry. */
  replaceWithSection: Navigate;
}): ShellEdgeSwipe | undefined {
  if (!input.ownsEdges) return undefined;
  let back: ShellEdgeSwipe["back"];
  if (input.canBack) {
    back = {
      onNavigate: input.back,
      // The browser screen already shows the left panel; drawing it again
      // underneath would only duplicate the screen being pulled aside.
      revealsLeft:
        !input.browserScreen &&
        hrefPathname(input.backHref) === input.sectionPath,
    };
  } else if (input.documentRoute) {
    back = input.documentClose
      ? { onNavigate: input.documentClose, revealsLeft: false }
      : undefined;
  } else if (!input.browserScreen) {
    back = { onNavigate: input.replaceWithSection, revealsLeft: true };
  }
  const forward = input.canForward ? { onNavigate: input.forward } : undefined;
  return back || forward ? { back, forward } : undefined;
}

function hrefPathname(href: string | undefined): string | undefined {
  return href?.split(/[?#]/, 1)[0];
}
