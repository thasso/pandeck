# UI Shell Concept

Binding concept for the app shell: layout, navigation, and object linking in
`app/web`. Changes to the shell, sidebar, routing, or page composition must
follow it. Wider exploration material lives in `docs/` on the `app-shell`
branch; where it conflicts, this document wins.

## Core Question

> What am I working on, in what context, with which agent, using which
> resources?

The app is one connected work graph, not a bundle of mini-apps. Sessions, tasks,
projects, and future object types are different views into the same graph. A
user may start from any object; the UI makes the current object clear, shows
what it is connected to, and makes it easy to continue from there.

## Objects

The shell is built around first-class object types (e.g. session, task, project,
worktree, Knowledge Base file). Objects reference each other; each object type
defines which references it carries (e.g. a session may reference a task, a
project, and the worktree it executes in).

Every object type has exactly one **canonical sidebar location**. Adding an
object type means a new primary section, a browser shape, a main-pane view, and
related-object rows — never a shell rewrite.

## Shell Layout

```text
┌──────────────────────────────────────────────────────────────┐
│ App header (wide layouts only): history arrows, panel toggles│
├───────────────┬───────────────────────────┬──────────────────┤
│ Left sidebar  │ Main pane                 │ Right sidebar    │
│               │                           │                  │
│ Object browser│ Current object/view       │ Inspector        │
│ Primary nav   │                           │ Context/actions  │
└───────────────┴───────────────────────────┴──────────────────┘

Left sidebar:  Where am I browsing?
Main pane:     What am I looking at?
Right sidebar: What is this connected to, and what can I do next?
```

Shell layout state is scoped to the browser tab through `sessionStorage`: left
and right panel openness, the selected left-sidebar section, and desktop
right-panel tabs survive reloads without leaking into another tab.

Settings → Appearance → Layout selects a browser-local `layoutMode`, persisted
with `usePrefs` in the browser store, never in server settings. `automatic` is
the default and follows the existing 767px maximum-width breakpoint. `desktop`
keeps the app header, inline resizable panels and desktop header actions at any
window width; `mobile` uses the single-pane screens and bottom dock even in a
wide window. A forced mode never changes on resize. On a narrow Desktop window,
users can close side panels with the header toggles to leave more room.

`LayoutProvider` resolves that preference once for `useMobileLayout` consumers
and writes the same result to the root's `data-layout` attribute. Shell CSS uses
the semantic `desktop:` variant instead of viewport breakpoints, including
body-portaled controls. Content wrapping, dialog widths, physical safe areas and
keyboard/input capabilities still follow the actual viewport or device. Layout
does not change touch/Enter behavior or reset tab-local panel and navigation
state. Isolated components outside the provider retain Automatic behavior.

The main pane renders exactly one current object or view. The right sidebar is
the **object panel** for the main-pane object, never a second navigation tree.
It is a single **Details** inspector — summary, related objects, and
object-aware actions — with no embedded chat: agent work always happens in a
real session. The panel's open/closed state is pure user state at every size —
unlike the left sidebar, whose visibility becomes route-driven on small screens
(see Small Screens): navigation never opens or closes the object panel, and it
is never disabled — for a surface with nothing to inspect it is at most empty.
On small screens it presents as the bottom object dock rather than a side pane,
and its **Actions** are the object's single action home there: what a wide
layout shows in the main pane's header row belongs in the dock on a phone.

## Layers

Anything portaled to `document.body` — modal surfaces, toasts, popovers — lands
in the root stacking context as a SIBLING of every other portaled thing, so its
z-index is the whole of its ordering: being opened FROM a modal buys a panel
nothing. The scale is therefore fixed, and a new floating surface picks the band
it belongs to rather than a number that looks free:

| Band  | What sits there                                                                      |
| ----- | ------------------------------------------------------------------------------------ |
| ≤ 40  | In-page chrome inside the shell's own stacking contexts (dock, rows)                 |
| 50    | Shell panel overlays, in-flow tooltips and non-portaled panels                       |
| 60    | Toasts (`ToastViewport`)                                                             |
| 66–70 | Modal surfaces: the bottom card in overlay position, sheets, dialogs                 |
| 80    | Portaled `Popover` panels — above the modal layer, on purpose                        |
| 90    | A confirmation raised OVER any of them (`common/dialogs.tsx`, `raised`)              |
| 100   | Full-screen takeovers and dev overlays (login terminal, shortcuts, the image viewer) |

Comment actuation is shell furniture, never a floating bar over content. A
commentable surface publishes its affordances without giving the shell its
anchors, threads, or transport: wide layouts render **Add comment** and any
pending **Submit review** in the page header; small layouts render them in the
object dock's action row and the sheet's **Actions** list. Add comment stays
visible but disabled until the surface owns a selection or named structural
target, with “Select text to comment” naming the enabling gesture.

A chat session is the first surface on the unified model, on EVERY layout: its
header carries exactly two actions — **Add comment** on the transcript
selection, then **⋯** (the shared `HeaderMenu`: `chatViewMenuGroups`' transcript
view options and the session's actions, a top sheet on a phone). The session
header publishes those actions itself (`sessionInspectorActions`), because on a
phone the inspector only mounts while its sheet is open; the inspector panel
therefore lists no Actions and no View section on any layout — it holds the
session's relations and sections. Neither the composer nor the dock row offers
Comment any more, and the session header has no separate worktree button: in a
worktree its title block (title, branch, uncommitted counts) is the link to the
worktree's changes. The other things beside the title are the **next scheduled
prompt** chip and the **Watch** chip (Schedules, below): siblings of the title,
never nested in the title block's link, each shown only while an enabled
repeating Schedule or an active Watch targets the session. Documents and
worktree changes still follow the split above until they move to the same model.

Until every bottom-edge surface has migrated into shell furniture, the shell
keeps `--app-bottom-chrome-inset` equal to the resting bottom card plus the safe
area inset, or only the safe area when there is no card. The chat and Knowledge
portal composers position themselves against that inset so they do not cover
existing bottom chrome.

The 80 band is the load-bearing one: a picker inside a dialog would otherwise
open behind the dialog's own backdrop, where it is invisible and swallows the
click that should have chosen an option. That failure is silent — the popover
state opens and closes exactly as designed — so keep panels at 80 and keep
modals at 70 rather than raising a single surface past its neighbours. The 90
band is the exception the rule needs: a confirmation is asked FROM a menu, sheet
or dialog and has to be answerable over it. It is reserved for `ConfirmDialog`
with `raised`, which hosts no picker of its own.

## Asking the user

Confirmations, destructive guards and rename prompts are the app's own DOM, from
`components/common/dialogs.tsx` — never `window.confirm`/`alert`/`prompt`, which
the Tauri shell's WKWebView silently drops, turning the guarded action into a
dead control (`nativeDialogAudit.test.ts` enforces this). A handler that asks
and then acts awaits `useDialogs().confirm` / `.promptText`; a flow that owns
its own open/busy/error state (the worktree clean and removal guards) renders
`ConfirmDialog` directly. Both are the same surface, so a confirmation looks and
behaves the same wherever it is raised: Escape, the backdrop and Cancel all
answer no, Enter answers yes, and the keys it consumes never reach the app-wide
shortcut dispatcher behind it.

## App Header Bar

Wide layouts only, and window chrome rather than page content: the history
arrows lead it, the theme switch and the two panel toggles trail it, and nothing
route-, session- or workflow-specific belongs in it (that is what the local page
header, session header, composer and dock are for). It survives on wide layouts
because a closed sidebar cannot host the control that reopens it.

Between the centred app status slot and the theme switch sit the subscription
usage meters (`HeaderUsageMeters`, `docs/usage.md` "What the header shows"):
app-wide state, not page content, so they qualify. They take the flexible
stretch right of the status slot, never the bar's height, and fold to rings when
that stretch is too narrow. Settings → Appearance can turn them off. The
server's host metrics (`HeaderHostMetrics`, `docs/host-metrics.md`) follow at a
fixed width in the same bar language: the load of the machine Pandeck runs on.
Their card names that machine, because the desktop app may be attached to a
remote box. They have their own Appearance toggle and disk-meter choice.

The history arrows are the one navigation CONTROL in the app that retraces steps
rather than addressing a place, which is why they are here and not among the nav
bar's slots, unlike the surfaces' own Back, which targets the selected section's
index route. A phone has no header, so there the same two moves are the native
shell's screen-edge pulls (Small Screens). They disable at the ends of the app's
own history: the app counts the entries it created (`lib/historyNav.ts`),
because the platform answers no question about history's shape, and back must
stop at the app's first entry rather than walking out of it.

In the native shell this bar IS the window's title bar rather than a row under
one, which is why the shell costs no extra chrome height. That makes it drag the
window, and makes its leading edge reserve the window controls' width.

## Left Sidebar: Object Browser + Primary Navigation

The left sidebar has two zones:

- **Object browser** (top, taking all remaining height) answers "which object in
  that space?" — it shows the selected section's content in a shape that section
  defines (flat list, grouped list, tree, settings list, …). It is never a
  global mega-tree. A section's browser may include bounded, directly-related
  child rows when that relationship is part of the section's canonical browse
  shape (for example Project → Worktree → recent Sessions), but it should not
  become a cross-object catch-all tree.
- **Primary navigation** (a compact icon bar pinned to the bottom) answers
  "which kind of space am I in?" — one slot per section, work sections and the
  Settings system area in one flat user-defined order, plus the app-level
  **actions** (below). The browser is what the user reads and scrolls, so it
  gets the height; the bar sits at the bottom where it is thumb-reachable on a
  phone.

The nav bar carries **no counts or badges**: uniform slot widths are what make
the overflow fold exact. The Personal Assistant is the one unread-dot exception:
its singleton is absent from session lists, so an absolute icon overlay signals
unseen content without changing slot width. It also appears on the folded icon
in the overflow menu. `docs/notifications.md` owns its read and Slack rules.
Schedules is the one count exception: the number of Schedules whose last
occurrence failed sits in an absolute badge on an icon-only slot's icon
(`CountIcon`), so the slot keeps its width, and after the label wherever the
label shows (`InlineCount`: the active pill, the overflow), where an overlay
would cover the label. It is hidden at zero; the slot's accessible name carries
the count, in the bar and in the overflow (`docs/schedules.md`). The active
section renders as an icon + label pill (130px, room for "Schedules" and its
count), every other slot is icon-only, and whatever does not fit at the bar's
current width folds away. The bar measures itself, so a resizable desktop panel
and a full-width mobile browser screen share one presentation; the active
section is never folded away. Slot order is a browser-local user preference
edited in Settings → Appearance.

Where the folded slots live differs by viewport, and only there. A wide layout
puts them behind a trailing **More** popover. A phone has no More control at
all: the bar is the header of the same bottom card the object dock uses, so
dragging it up (or tapping its grabber) reveals them with full labels. One card,
one gesture, one set of chrome at the bottom edge of every phone screen — a
modal sheet with a title row and a close button for "the rest of the navigation"
was the odd one out.

App-level actions (New Session, Personal Assistant, Usage, Background) are NOT
sections, but they ARE navigation, so they share the nav bar as ordinary slots:
same width, same treatment, one user-defined order over both kinds. A surface
qualifies as an action, not a section, when it opens exactly one page with
nothing to browse alongside it — Usage is one page stacking every provider, so
it needs no browser. An action just navigates and leaves the selected section
alone; on small screens the object screen it opens replaces the browser.

They used to sit in the app header instead, to stay reachable without opening
the sidebar. That cost the whole header, and a header is the worst real estate
on a phone: one tap is now sometimes two (from an object screen, back first),
which is the price of having no app chrome at the top at all. Because the bar
folds what folds, which actions stay one tap away is a user decision rather than
a design one — and a slot the user has never seen lands at its default position
rather than at the end, so a new action is not born behind More.

Settings as a primary section shows its configuration pages in labeled groups in
the object browser, with the most frequently oriented surfaces first. Each group
uses `ListGroupSection`: an edge-to-edge sticky header with its icon, no count,
and tab-local remembered disclosure state. Navigating to a settings page opens
its group; the reader can collapse it again. Settings entries are one-line
`common/ListRow` items, flush with the shared headers, using the same selected,
hover and keyboard-focus treatment as Attention and Pull Requests. Model
configuration and provider account setup share a Models & providers group, but
each provider keeps its own page rather than mixing account types in one form. A
section whose mapping is still unclear may ship with a minimal or empty browser
until the shape is decided. A section only one client can act on (Port
forwarding, the macOS shell) stays routable everywhere and renders a page that
says what it needs, but is listed only where it works (`shownWhen`). A settings
section that reads a domain list subscribes only while the main pane RENDERS it
— the browser listing its entry reads nothing — because for the skills library a
subscribe is what makes the server rescan the user's working tree.

The Projects browser shows the Project tree with grouping and filters. It does
not list Initiatives or subscribe to `initiatives`. The Initiative index and
page (`docs/initiatives.md`) still select Projects as their sidebar section.
They hold `initiatives` independently of sidebar visibility, with Tasks and
Projects for the live map. The visible Sessions browser also holds `initiatives`
for the session cards' markers. There is no Initiatives section of its own or
Initiative view inside a Project page.

When an Initiative detail read answers, the cache keeps the open page's graph
read plus the six most recent idle reads. Closing or switching pages changes
which read is protected without evicting any entry. Eviction on the next answer
drops the cached data, revision and recency entry together.

Tasks use one server-authoritative Backlog projection across the sidebar and
full-page browser. A `tasks` topic subscription replaces browser-local cached
Task data, and mutation broadcasts update every subscribed tab/PWA instance. The
staged-session routes (`/sessions/create` and the `/sessions` empty draft) do
not subscribe merely because they exist: the create route's visible quick start
needs projects and worktrees, while either route subscribes to Tasks only for
the interval in which the staged-context Task field is expanded. A visible Tasks
sidebar still subscribes independently.

Tasks Focus and Inbox use `common/ListRow` in both the sidebar and full-page
browser. Focus has three stable lines: Project left and Task id right above the
title, the title in the middle, and a non-interactive status glyph with
remaining Task metadata below. Inbox adds its description preview as a third
line only when present. Inbox uses a single shared Accept action to triage an
item into the task list without changing its status. Its metadata status glyph
is informational, never a status-changing control. Their real title links,
metadata links and inline status/suggestion/dismiss controls remain interactive
inside a plain click surface (`interaction="content"`), not an ARIA button.
Focus buckets use `ListGroupSection` in both hosts, including shared sticky
headers and remembered disclosure state. Tasks, Attention and Pull Requests
share `browserRowDensity`: `tight` in Desktop layout and `comfortable` in Mobile
layout, including the full-page Task browser. The Backlog keeps `common/Tree`
for hierarchy, selection, keyboard, swipe and drag behavior, with shared
`ListRowContent` and `ListRowActions` inside each Task row. Full rows put
Project left and the status glyph immediately before Task id on the right above
the title, then Sub-tasks disclosure and metadata on the bottom line. Omit that
line when neither is present, placing the session action beside the title
instead. Sub-tasks is the first bottom-line item only for parents; it uses the
existing persisted expansion state. Task rows reserve no chevron gutter or leaf
spacer. Project headers and compact pickers retain tree disclosure controls;
compact pickers stay single-line. The only row action opens or starts a session;
status is informational, while archive retains its keyboard/swipe paths. The
shared content owns all row padding; Tree adds only hierarchy indentation.
Action presses do not start a drag. Task metadata shows worktree navigation
alongside PR/CI, never in its place. One worktree shows its branch name when
space allows, then compacts to the icon. Several distinct worktrees show a count
that opens their individual links. Count only worktrees present in the current
worktree collection and used by non-archived sessions started from the Task, not
sessions that merely referenced it. Old session references to removed worktrees
do not count. The browser, inspector and git-status watches use this same
filter. Dirty dots belong to their worktrees; PR/CI badges are deduplicated
across worktrees. Worktree names reach memoized Backlog surfaces as a
content-stable projection, not raw worktree records.

Browser hosts use the shared `browserRowDensity` policy from `lib/rowDensity.ts`
with the resolved layout, not per-view spacing exceptions. Density controls
spacing and control sizes, never the number of lines or metadata visibility.
Task tree `presentation="browser"` retains context, title, optional metadata and
session actions at either density. `presentation="picker"` explicitly selects
single-line content and standard tree disclosure without polling for hidden
metadata. Width and pointer coarseness remain independent; shared touch actions
retain their separate labeled targets of at least 44px.

The Sessions browser takes the same decision from the same host
(`lib/rowDensity.ts`, one type for both browsers): its cards and shelf rows are
`tight` on the desktop rail and `comfortable` when the sidebar is a phone
SCREEN. The phone grows the card's inline controls to 32px and keeps
thumb-height shelf rows. Expanded peer rows are the deliberate exception: they
remain compact one-line rows at 32px because the parent card owns the fold and
stacking another set of card-sized rows obscures that hierarchy. Density is a
prop the host passes down, never a breakpoint a row reads for itself.

The Sessions browser is headed by a STABLE bar, and stability is its whole
contract: three counts — waiting on you, running a turn, background processes —
always rendered, at a constant size, dimming to zero rather than unmounting. It
is sticky, so the sidebar's shared scroll cannot carry it away, and it owns the
panel's top EDGE: the sidebar drops its top inset for a section whose browser
draws a header bar, because a sticky box cannot claim an edge that padding has
taken (Chromium clamps `top: 0` to the scroll container's content box), and the
inset would otherwise be a strip for rows to scroll through above a pinned bar.
Nothing else above the cards may come and go: the background-work line that used
to live there appeared and vanished with work no user action started, which
shoved the whole list — and, in a scrolling container, the reading position with
it. The counts are not announcements (`docs/messaging.md`) and carry no live
region; they state what this browser already holds. Each is a GLYPH plus a
number, with the words as the accessible name, because the sidebar is a rail
resizable down to 220px and the type scale is a user preference — a phone, where
the browser is a full-width screen, has more room than the desktop rail, not
less. A count with a destination is a button: waiting-on-you moves to the first
such row, and background opens `/background-tasks`. The **Needs you** block
keeps its label and gives up its count to the bar, which states it whether or
not the block exists. The **Settled** and **Archived** shelves carry no count
either: the size of the history is not a decision, and the open shelf's own
paging says how much more there is. Both shelves use `ListGroupSection`, with
the shared sticky group header and icon. Settled paging and lazy archive loading
stay owned by `SessionInbox`. There is no session search: finding a session by
title is the shelves' job, and the field cost a permanent row of chrome for it.

Every browser bar — Sessions, Tasks and Pull Requests — is one
`common/ListToolbar`, drawn above the browser's scroll container at the compact
header's `h-11`. Its slots fix the order: the list's own controls lead (a view
or grouping switch, counts, the refresh indicator), the filter sits at the right
edge, and a `⋯` of actions on the WHOLE list comes last. A section adds such an
action as data (`OverflowAction`: label, icon, busy, disabled, hint) and the
menu appears only once a section has one; Pull Requests' Refresh is the first.
An action about one object never goes here: it belongs to the object's page
header, whose `⋯` the inspector fills (Inspector, above).

Attention adds the same `ListFilterPopover` used by Tasks to that fixed bar. Its
Project picker is shared with Tasks, including All projects and Unassigned.
Status filters use attention groups: Needs you, Updates / issues, Working, Idle,
Settled and Archived. Updates / issues includes unread replies, failures,
interruptions and stalled work. Empty or all-selected status choices mean all.
`Prefs.attentionFilters` is browser-local and independent of Task filters.
Project resolution uses the session's Project, then its worktree's Project;
Workflow Runs use their own Project. While Attention is visible it subscribes to
Projects and Worktrees as well as Workflow Runs, using existing topics only.

Filtering follows cluster/workflow folding: a matching member keeps its whole
unit and its context, without changing the Needs-you boundary or item order.
Settled history is filtered before paging; Archived remains lazy-loaded and
filters only the history already read. Empty results say so and offer Clear
filters rather than claiming there is no work. Header counts stay global; Needs
you clears filters before focusing waiting work, opening the first Needs-you
Project group if needed. Pending settle/swipe exits stay visible until their
existing command sends. These controls filter sessions and Workflow Runs, the
only items Attention holds.

The same popover offers Group (None / By Project / By attention) and Sort
(Manual / Recent activity), saved independently of Task grouping in
`Prefs.attentionFilters.groupBy` and `.sort`; a stored `byProject: true` reads
as By Project. Neither counts as a filter, and clearing filters keeps both.
`arrangeAttention` (`lib/attentionFilters.ts`) shapes the bands.

By Project gives Needs you and the working set each their own shared
`ListGroupSection` Project bands. Settled and loaded Archived history group
inside their existing shelves, with non-sticky nested bands. Projects follow
registry order, unknown Projects follow, and Unassigned is last. A cluster or
Workflow Run belongs to its owner's Project and stays whole, including
cross-Project peers.

By attention bands every unsettled item by its tier — Needs you, Updates /
issues, Working, Idle, with counts, empty bands omitted — so a card that changes
state changes band. The Needs-you band is the Needs-you block. A quiet session
with queued work on its way in (`queuedWork`, including an opening prompt held
for a slot) bands as Working, as one busy with background jobs does. A
coordinator whose own agent is idle sits in Working while any peer folded under
it works (a running turn, awaited background jobs, or queued work on its way in,
said as "N queued"; a declared service does not count): that peer is not named
or bubbled, it only keeps the cluster out of Idle. The shelves are not banded by
attention.

Manual keeps the inbox order below. Recent activity orders each band by the
newest meaningful moment on the item, its live peers or its run's roles. Both By
attention and Recent activity move cards on their own, so while the pointer is
over the list the arrangement it entered on is held (bands, and Recent activity
order; new items join the top of their band), and leaving the list lets it catch
up. Manual order is never held, so a drop lands at once.

Group disclosure is remembered per tab; selected rows reopen their group. Only
Manual sort drags. Reordering stays inside the item's band and includes
filtered-out items of that band, so hidden items keep their positions and
dragging never changes Project or attention membership.

Under Manual and no attention bands the cards hold still: a card's state never
moves it. **Needs you** and the working set below it are each ordered by one
number per item, highest first — `inboxPositionOf`: where the user dragged the
item, else its creation time — so a list nobody has dragged reads newest first,
and a new session or run arrives at the top. The working set below **Needs you**
is the one group that DRAGS (a mouse after a few px, touch after a long press,
so a click still opens and a quick thumb still swipes; no keyboard drag, since
the cards own their keys). A drop writes the dragged item alone, at the midpoint
of its new neighbours or a step below the last; a drop at the TOP takes the old
top's number and moves the old top down under it, because nothing may be placed
above the current top — a higher number could be in the future and hold a card
above sessions not yet created. Only when the neighbours leave no number between
them is the whole group renumbered (`planInboxDrop`); a renumbering larger than
the server takes (`MAX_INBOX_POSITIONS`) is refused before anything moves, with
a toast. The position is durable (`setInboxPositions`,
`session_index`/`workflow_runs.inbox_position`), the same on every device, and
survives the item leaving: a card that goes to **Needs you** or the Settled
shelf comes back to the place it was dragged to. Needs you does not drag,
because it empties as it is answered; the shelves are history, ordered by when
each was put down; a cluster's peers keep their spawn-tree order.

Sessions **Settle** is an ACKNOWLEDGEMENT of an outcome, not a visibility flag
that activity resets. A user-facing run on a directly owned session raises a
durable attention revision when it COMPLETES or FAILS, and at nothing else: not
when a turn starts or streams, not on tool activity, and not when the transcript
is read or routed to. A successful coordinator turn driven by a peer report is
intermediate while another explicitly requested peer reply remains outstanding.
It raises no revision and clears only the unread state that turn introduced; an
older unread item remains unread. The final expected report, a direct human turn
and a coordinator failure are user-facing outcomes. The cursor and the visible
badge have different jobs. An unread successful response is in the attention
tier with **Done**. Once the session has been open for the three-second read
dwell, it becomes a quiet **Idle** card in the active tier. Every card keeps
three stable rows. The first holds the objects it hangs off, with the time at
its right edge (a running session's time is how long the run has taken). The
second is the title, led by one fixed slot: the session's type icon while it is
Idle, otherwise the state's badge as an icon. The third holds what the work
produced and what is moving — the pull request with its number, else the
worktree's uncommitted lines and commits ahead of base; background work; a
cluster's peers — with shared `ListRowActions` for Settle and a labeled overflow
menu. Touch layouts place those actions in a separate, generously spaced strip;
the row's content stays visible while its menu is open. A row shows each item
whole or drops it; only the branch shortens, into the width the others leave.
The state's sentence — a failure message, "Unread response" — is part of the
card's spoken label, not a visible line: the badge already says it. So is
everything a row drops for lack of room; a control on a row's hidden overflow
line is made `inert`, so keyboard focus never lands on what is not shown. Queued
work is the one sentence still shown, beside an Idle card's empty slot. The
expanded peer rows show type icon, state icon, title, its running background
jobs, its own peers' count when it coordinates any, and time, with Idle as a
neutral badge. The card's first and third rows are as tall as the inline actions
take in that density (20px on the rail, 28px on a phone), so the title sits
centred between them and no action's touch target reaches into the title row
(`CARD_OUTER_ROW`). The card stays in the working set until Settle acknowledges
the cursor; its presence there already states that it is unsettled. Every object
is opened from exactly one target: Project from its front text item, Worktree
and Task from the back action face. Their front metadata remains context, not a
duplicate target. A latest failed outcome stays visibly **Failed** after
reading, even if a later run start cleared its error record.

A settled session runs its next turn from the Settled shelf and comes back when
that turn produces a user-facing result. Reading it here or in another tab
changes only its unread presentation and acknowledges no outcome. Settle
acknowledges the revision the CLICKED row carried, so an outcome that landed
between the render and the click stays visible instead of being hidden by a
stale click. Only a human-decision blocker overrides the shelf, a question, an
approval, or a pull request waiting for a Task choice, because work that cannot
proceed without an answer must never be collapsed away. A coordinator-owned
spawned child raises no top-level attention of its own: its result belongs to
the run above it.

A coordinator and the peers it still owns are ONE Sessions inbox item
([Task-675](pa://task/675)). Grouping reads the durable spawn edge and its
ownership, and nothing else — never a title or a role word: a peer folds while
its ownership is `coordinator` and its spawner is present, unarchived and
matched by the current filter, so a `taken-over` peer, an `unknown` one, and one
whose spawner is gone each stay a card of their own. Depth is unbounded: the top
level is for the sessions the user drives, so every peer a coordinator still
owns folds under it however deep the chain runs. A cycle guard breaks a looping
chain at a deterministic root, so every session still belongs to exactly one
item. The card states the coordinator's own status plus a compact session count
over every depth and renders no peer as a card of its own. The disclosure itself
states what the tree is doing right now — agents running a turn and background
jobs, each an icon and a number counted over every peer — because a coordinator
that has gone quiet under its peers has no provider state of its own, and "an
agent is busy" and "a job is still going" are different answers to whether to
wait. Jobs count only work somebody waits on: an item its agent declared a
service (a dev server, a watcher; `background_tasks` `set_intent`) is said
apart, as services, in the aggregate, and neither spins the fold nor puts its
session in the working tier — it is running, but no reason to wait. They sit
inside the disclosure because it is the line's first item and never wraps out of
sight; on a narrow card its word "sessions" drops like every label on the line.
A spinner replaces the peer glyph while any peer is working, and a named
Answer/Approve/Pick task/Failed badge, capped so a long title truncates inside
it, carries the peer that needs the user. The complete
running/jobs/waiting/failed aggregate stays in the card's accessible name and
the disclosure's tooltip.

A quiet card answers the last question too — finished, or waiting for a poke.
Every session row lists the peers that still owe it a reply
(`awaitingRepliesFrom`): it asked (`responseRequested`), their turn ended
without the answer, and nothing from them — nor from a peer they handed the work
to since, on that handoff's chain — has reached it since. A request still being
delivered or retried is not owed yet; one whose reply was cancelled or failed
before it arrived still is. When a card's tree — the session and every peer
folded under it — is owed a reply but nothing in it, nor any peer owing one, is
moving (no turn, queued work — a reply still being delivered or retried counts —
background job it waits on, or a retained host not kept up by services alone) or
waiting on the user, the tree is STALLED: the card carries a warning chip, **No
reply from «peer»** (`+N` when several owe, kept apart from the title so it
never truncates), that opens that peer, says so in the card's spoken label, and
rises to the attention tier. When the one owed the reply is the card's own
session — a peer asked its coordinator, which went quiet — the chip names the
peer that waits instead, **«peer» awaits a reply**, and opens it. It is judged
over the whole tree, not request by request, because a coordinator often routes
an implementer's report to a reviewer instead of to itself; while anything in
the tree works, an open request is work in progress, not a stall. A peer that is
archived, settled or gone owes nothing here — the user put it down; a peer the
user took over still owes until it answers or is settled. A forwarded report on
another chain than its handoff (the user prompted the forwarding peer in
between, closing its chains), a forward of two or more hops, or a peer released
with a plain message stays owed until that peer is settled, the request is
withdrawn, or it expires (30 days). A stuck request is closed from the stall
chip itself: its ✕ (offered when the list carries the request's key,
`awaitingReplyKeys`) withdraws every request the named session owes the tree (or
the named asker awaits from the root), as each requester would, and prompts
nobody, so the chip moves on rather than coming back for an older request; the
chat's ledge line offers the same. The requester's sent card offers **Withdraw
request** too. The other way round, a peer that asked a sibling something on
their shared chain is cleared by that sibling's own report, as if it had handed
the work on. The composer ledge says the same for the chat on screen, judged
over the tree that chat's card would fold — for a chat deep in a tree, its own
subtree, so a coordinator still working above it does not hide its line though
the top card shows no chip — a peer the user took over or a run's role is not
this chat's work — and a chat that spawned no one but asked an existing session
for a reply shows that line alone. A settled tree is on the shelf and raises
nothing; one kept up by an unsettled peer still shows its chip.

The other direction is the owing session's OWN condition. A request it neither
answered nor settled after its last reply reminder (`unansweredRequestsFrom`,
`docs/agent-workflows.md`) puts a second warning chip on its card, **«requester»
awaits a reply** (`+N` for further requesters), that opens the requester and
rises the card to the attention tier; its ✕ (offered when the list carries the
requests' keys, `unansweredRequestKeys`) closes every one of those requests as
its requester's withdraw would, prompting nobody. It sits beside any stall chip,
each opening its own session; only a stall chip saying exactly the same words
about the same session replaces it. A folded owing peer lifts its cluster like a
peer waiting on the user, and the cluster names it (**Reply owed in «peer»**);
the bubble's ✕ — on the card and on the coordinator's composer ledge — closes
those requests the same way, so the peer need not be opened. A bubble lifted by
a question or a failure offers no such close. A settled or archived owing
session shows nothing.

Workflow Run role sessions are the run's item and raise no chip of their own. A
card with no chip and nothing moving is done.

What the fold may never hide is the work that needs a human. A folded peer
asking, awaiting approval, waiting on a Task choice, holding background updates
a turn did not handle (**Not handled**: Recover or Dismiss them in its queue
strip; a settled peer holding them is not shelved, `isShelvedSession`) or
holding an unresolved failure LIFTS the whole cluster to that tier, is named on
the card, and opens from it in one action — and it keeps the cluster in the
working set even when the coordinator itself is settled, so a settled
coordinator can never bury a peer's question or failure. A failure here is the
FAILED BADGE. A later run start may clear the failure's message, but the
unacknowledged failed outcome keeps the session classified as `failed`, so the
cluster still counts and bubbles it. More generally, a settled coordinator with
an UNSETTLED peer folded anywhere under it stays a card in the working set,
because work the user has not put down may never be folded into a row that is;
otherwise it and every session folded under it take the shelf, each as its own
shelf row, so none of them leaves the shelf while a peer runs. A settled peer
merely running again does not bring it back: it runs from the shelf raising no
outcome, exactly as the coordinator's own next turn does, so the card does not
come and go with every peer turn. The coordinator's composer ledge still shows
that run. The same rule holds inside the tree: a settled peer folds only while
live work hangs below it, so a live peer it spawned stays under the coordinator
above instead of surfacing as a card of its own. A settled peer its coordinator
sets going again — a turn, or background jobs — is live work itself: it runs
from the shelf raising no outcome, so it folds, counts under running (a turn),
jobs (background work it waits on) or services, refuses the coordinator's Settle
in its own wording like any busy peer, and returns to history when it goes quiet
(`isDormantInSpawnTree`). A settled session kept up that way shows no failure:
the server withholds `settledAt` from a row whose latest outcome is open, so a
shelved row's stored error is one the user already acknowledged, and it neither
counts nor bubbles. Settled peers are otherwise history: out of the counts, the
Settle cascade and the tree.

Settle on a session settles it AND the peers it still coordinates, in one
command: its own `session:<id>` outcome revision is acknowledged through the
revision the clicked row carried, and the server settles every folded peer
through its current outcome revision, the server-side privilege the user's
acknowledgement of the coordinator grants. Membership is the shared spawn forest
(`spawnClusterForest` over `spawnClusterMembers`: the unarchived rows no
working-set Workflow Run owns, folded along `coordinator`-owned edges with the
same cycle break the browser draws), so what a card shows folded is exactly what
its Settle shelves — on the card, on a folded peer's own row in the disclosure,
and in the Session inspector, which all read the same `sessionSettleCascade`.
The browser shelves those peers optimistically with it, so none of them surfaces
as a card of its own in the gap before the authoritative list lands. The
mutation is all-or-nothing, in one store transaction: a peer the shared session
predicate still blocks — waiting on a human, still running, queued — blocks the
Settle in that peer's own wording, read in forest order so the disabled button
and the server's refusal name the same peer, because a coordinator put down
while a peer stayed up would have that peer resurface as a card of its own. A
peer's FAILURE never blocks it: acknowledging that is what the Settle is for.
Unsettling brings back the one session alone.

A shelved coordinator-owned peer raises no outcome attention of its own, so it
comes back in exactly one way: a later FAILURE unsettles it (server-side, with
no revision), and the fold bubbles it under its coordinator again — a settled
coordinator included — so a failure can never stay buried on the shelf. A later
completion leaves it there: that result is the coordinator's to act on, and the
coordinator's own outcome is what brings the cluster back. The settled
coordinator rule above is therefore for a peer that came back on its own, or was
spawned after the coordinator was put down.

The card names the most urgent such peer. The composer's spawned-sessions ledge
names EVERY one, most urgent first, each opening its session: the first three
under its collapsed line and the rest behind **N more**, which lists them in
place. In a big tree the chat is where the user goes to find what is waiting,
and naming one at a time would surface the next only after the first is dealt
with.

A bubbled FAILURE is also dismissible from the card itself and from the
composer's spawned-sessions ledge, which is where the user meets it. Dismissing
is NOT a Settle: it sends `dismissSessionFailure` for that peer alone, naming
the failure the clicked row showed (its `lastError.at`, omitted when it showed
none, and its outcome revision, 0 when it carried none). The click carries those
rendered primitive values through the card/ledge callbacks; it must never
replace them with a fresher session-list row from hook state. Both memoized
content keys include the bubbled failure identity, so a newer timestamp or
revision updates the control before it can dismiss that newer failure. In one
store write the server clears that error record and acknowledges the latest
outcome only if it is a pending FAILURE, never a completion. Nothing optimistic
happens; the session-list broadcast takes the bubble away in every tab. The
peer, its queued and background work, its own peers and the coordinator stay
where they are — nothing is settled, archived, retried, cancelled or deleted —
so it is offered whatever blocks that peer's Settle. A stale click (a newer
failure, or a revision the row never showed) writes nothing and is re-sent the
newer row. A coordinator-owned failure raises no revision, so only its timestamp
tells two apart: a second failure in the same millisecond is indistinguishable,
an accepted residual. Acknowledging a failure would make a stored Settle stamp
it had superseded hold again, putting the session back on an old shelf and
straight into retention, so that obsolete stamp is cleared with it; a stamp that
still holds is kept. A peer waiting on a HUMAN is never dismissible: the work
cannot proceed without the answer, so that bubble is dealt with by opening it.

All session lists use the ownership-aware
[session identity pattern](ui-components.md#session-identity), including peer
folds, related-object lists and history shelves.

The card's DISCLOSURE is the one way a folded peer is listed, and it lists every
one of them as a TREE: each peer directly under the session that spawned it,
indented by its depth, siblings in inbox order. A peer that coordinates peers of
its own shows their count, and any peer running background jobs shows how many.
The button states what the click will do, and closing it returns to the
cluster's single row. Listed that way, folded peers are ordinary rows of the
browser: focusable, swipeable, and openable. When the coordinator's tree also
holds settled peers, the open fold ends in a plain `ListExpansionRow` named
"Settled", with its count and leading chevron. It uses the session rows' height
and typography rather than a category band. Expanding it reveals only settled
peers beneath that header, leaving the live peer rows unchanged. Peer and Task
sub-task disclosures also put their chevrons before their labels. Settled peers
stay on the Settled shelf (listed here under a prefixed row id, so the two rows
never share one), offer no Settle, and count for nothing on the card. No other
settled session listed in the tree offers a Settle either — a bridge kept by
live work below it, a settled peer running again, or a settled role of a
Workflow Run: it is already down, and the coordinator's (or the run's) own
Settle is the one that reaches it. Those live rows still count on the card,
though: in its total, and under running or jobs while they are busy. A session
whose peers are ALL settled has no fold at all: the card is about live work, and
that history is on the Settled shelf and in the session's own composer ledge.

A formal **Workflow Run** is one Sessions inbox item too
([Task-676](pa://task/676)). Every live run — active or paused — is a card of
its own, and its role sessions are not: a paused run appears under **Needs you**
with the actionable reason it stopped for, an active run sits in the working
list with its phase and next action, and both state their own sessions in one
disclosure ("3 sessions") instead of spending a card on the coordinator, the
implementer, each review pass, the fixer and the verdict. The card has the
session card's three rows and rules: Project, branch and Task with the time; the
Task title led by the Workflow icon while the run is simply moving, else by the
run's state badge; then the disclosure, a role that needs you, the pull request
(from the role session that owns its card) and the phase, with Settle at the
right edge. The pause reason and next action are the card's spoken label. The
item is named by the TASK the run works on, since a run has no title of its own;
the Task's title is a best-effort join on the Backlog rows this tab already
holds, so a browser that has none shows the id and the run is still complete. A
visible Sessions browser therefore holds `workflow` for the run cards and
`initiatives` for the session cards' markers. The browser does not hold `tasks`.

Membership is STRUCTURAL: the ids on the run's recipe card projection, and
nothing else. No rule here parses a session's title or looks for a role-like
word, so a run cannot suppress a session it does not own. The corollary is the
safety property: a run whose projection is absent or unsupported folds nothing —
it is still shown from its summary, and every one of its sessions keeps the card
it always had.

The run's ENDING is the thing the user acknowledges ([Task-677](pa://task/677)),
so the item crosses the terminal boundary instead of vanishing at exactly the
moment its outcome matters. A run carries a durable attention cursor with the
same shape and rules as a session's: a revision raised only by a MEANINGFUL
event — reaching a pause or gate (a failure pauses the run with its reason),
completing, or being cancelled — and never by a run or step starting, by tool or
agent progress, or by viewing the run or any of its sessions in any tab. A run
that completed, failed or was cancelled stays ONE item under **Needs you** while
that revision is unacknowledged, stating its outcome (Merged, Completed or
Cancelled), its reason where it has one, and its Task, and opening the same
`/tasks/:taskId#workflow-run-:runId`; its role sessions stay folded under it,
whatever pending outcomes of their own they hold, because the server keeps
shipping the card projection for a terminal run until it is settled. A
historical terminal run from before the cursor existed carries none and is never
resurrected.

Settle is the ONE verb the run item carries, and it is offered exactly while
there is an event to acknowledge. It sends the revision the CLICKED item
rendered, captured at the click rather than read when the command is finally
sent after the exit animation, so a stale click cannot acknowledge an outcome
that arrived after the render — the item stays awake, optimistically and
authoritatively alike. Settling the run also settles the role sessions it
structurally owns, server-side and through their current outcome revisions, in
the same mutation: the run is the attention owner, its roles are evidence, and
no per-session Settle is required afterwards. The mutation is all-or-nothing. A
run whose current gate is an unresolved user decision — a ceiling decision, a
merge decision — cannot be settled, and neither can one whose cancellation is
still in flight; the item's Settle is disabled with the shared refusal wording,
the same fragment the server refuses the command with. A role session the shared
session predicate still blocks — waiting on a human, still running, queued —
blocks it too, in that session's own wording, because a run acknowledged while
one of its roles stayed up would clear the item and have that role resurface as
a card of its own. A role's failure never blocks it: acknowledging that is what
the Settle is for. Settlement is broadcast to every subscribed client, so a
Settle on the phone clears the item on the laptop, and the session list is
flushed BEFORE the run list so no tab sees the settled run while its roles are
still unsettled.

Settle is not the only way a run leaves the item list. Cleaning up a completed
run's checkout — the control on its Workflow card — retires the worktree,
settles every session on it, and then settles the RUN, because that click is the
last step of the delivery the item is waiting on: leaving it to be acknowledged
separately would send the user to the inbox for a click with nothing behind it.
Nothing else settles a run on its own: a cleanup run from the live PR card
retires the checkout only, and so does one run by a role session of the run
itself — that session is mid-turn and cannot acknowledge the run it belongs to.
In both cases the item stays for its own Settle.

Once settled, the run and its sessions are released to what they would be on
their own: the sessions become ordinary rows (settled, on the shelf, until their
own next outcome), and the run leaves the working set until a newer event raises
its revision — for a terminal run, never. A paused run behaves the same way:
settling a failure pause parks the run on its Task, where Retry and Resume are,
and resuming it makes it a live item again without waking it. An active run is
always an item while it works, and offers no Settle unless it still carries an
unacknowledged event.

What the run may never hide is the work that needs a human, so the two rules the
clusters have hold here too: a role session asking, awaiting approval, waiting
on a Task choice or holding an unresolved failure LIFTS the run's item to that
tier and is named on it as a target of its own, and a query that matches a
folded role session lists that session's row under the run — as does the item's
own disclosure, which lists all of them. Those rows are ordinary rows of the
browser: focusable, swipeable, and openable. Beyond Settle, a run carries no
archive, delete or run control of its own: those are on the Workflow card on its
Task, which is where its evidence is, and where selecting the item lands.

The two kinds of item are ordered in ONE list by the same rule — the dragged
position, else creation time — because a run is the coarser unit of the same
attention, not a more important one. A run's own sessions are folded out of the
Settled shelf as well, since a session put down inside a live run belongs to the
run rather than to a shelf the user cannot see it from.

One Workflow Run is addressed as `/tasks/:taskId#workflow-run-:runId`: it
belongs to its Task, so it is a FRAGMENT, exactly as one message of a session is
(`/sessions/:id#m-<entryId>`). The Task page gives each Workflow card that
fragment as its id, and jumps to it once the run has actually arrived — both the
Task row and the run list load asynchronously, and native fragment scrolling
resolves once against a page that does not have the element yet. The jump
scrolls the card into view and focuses it, once per address, honouring reduced
motion.

Initiatives have their own index and detail pages (`docs/initiatives.md`) rather
than items in the Sessions inbox. A session card instead MARKS the Initiative it
belongs to, leading its first row: the Initiative glyph, and for a session
recorded as coordinating it (`coordinatorSessionIds`) a small bar of the
Initiative's done/total progress beside it. A session started from one of its
Tasks (`sessionIds`) gets the glyph alone. The role, name, progress and any
further Initiatives are the marker's tooltip and part of the card's spoken
label; clicking the marker opens the Initiative's page. A session in several
Initiatives is marked once, by the first recording it as coordinator, else the
first listing it. Membership comes only from the summaries, never from spawns or
titles; peer rows folded under a cluster carry no marker.

## Pull Requests

The **Pull Requests** section replaced **Worktrees** in the navigation bar, and
the replacement is the point: a branch on disk was never the unit of work
waiting on a human. The pull request is, and the checkout is one of the things
it is joined to. Worktrees did not lose a home — they are browsed on their
Project page, which is where a project is the subject, and `/worktrees/:id` is
unchanged. There is no `/worktrees` index any more, and a stored `worktrees` nav
slot MIGRATES to `pull-requests` in place, so a user who arranged their bar
keeps the position rather than finding the replacement at its default one.

The browser lists what wants something from you, never a repository's whole open
list (that is the Project page). A toolbar above it groups and filters, like the
Tasks list: group by turn (the default), by project or by date of the last
update; filter by project, by the reasons a pull request is listed for (review
requested, following, yours, assigned, team, cleanup) and by hiding drafts. The
choices are browser-local preferences. The bar's `⋯` holds **Refresh**, with the
shown answer's age as its hint (`docs/pull-requests.md`, The Pull Requests
view); the detail page offers the same Refresh among its object actions. When
automatic refresh is off, a refresh has failed, or there is no snapshot and
nothing is running, the list and the detail page offer Refresh in place. The
detail page owns the notice when both panes are visible. On a phone, the
expanded dock owns it while it covers the page. An incomplete refresh keeps the
rows already on screen and does not claim that a missing PR is gone. The
separate cleanup list stays visible. On a cleanup report the Pull Requests
browser owns the notice when visible; otherwise the report shows it, separate
from the report's own evidence and Recheck.

By turn, the groups answer "whose move is it", in this order:

1. **Your turn** — a review to give or give again, an unseen reply to your
   review or comment after it, or your own pull request needing feedback
   addressed (a change request or unresolved threads), CI fixed or conflicts
   resolved.
2. **Their turn** — you requested changes on this head, or yours waits for
   review.
3. **Waiting on CI** — yours, and the running CI is all that blocks it.
4. **Done for now** — you approved this exact head.
5. **Other** — team-only requests, drafts, stale follows and anything the
   evidence cannot decide. It starts folded and is never counted as yours.
6. **Needs cleanup** — merged or closed, with a local worktree still holding the
   head branch and not covered by an available cleanup row. A failed cleanup
   read leaves the PR row available, even if the cached cleanup rows still show.

The exact rules are the classifier's (`docs/pull-requests.md`).

Every group is a `ListGroupSection` band: sticky, collapsible, its open state
remembered for the tab. The same band divides Tasks Focus and the Backlog
grouped by project, so a sidebar list is sectioned one way everywhere.

Under them, **Worktree cleanup** lists every spawned worktree as Ready, Blocked
or Needs inspection, each with the cached fact that decided it
(`docs/worktree-ownership.md`, The cleanup queue). The section stays below the
PR groups in turn, project and date views; the toolbar's project and Cleanup
reason filters apply to it. A covered terminal PR is folded by checkout id
before PR counts are computed. An active PR is never folded. The report links to
full PR identities in its evidence and to any additional terminal PRs from the
shared inbox snapshot.

Clicking, using Enter on the focusable row, or choosing **Inspect** opens
`/pull-requests/cleanup/:id`, a report for the spawned checkout. ArrowUp and
ArrowDown move across visible PR and cleanup rows from the row or its action.
The row is selected while the report is open. The report is an object screen on
a phone, with Back to the Pull Requests index; browser history and reload
preserve the checkout id.

The report leads with **What would be lost?** and **Where is the work
preserved?**, followed by use and blockers before the detailed evidence. A clean
file scan does not downplay branch deletion when commits have no verified copy.
The lead names the ref or merge that was verified, distinguishes local from
network copies, and keeps files and notes at risk visible even when the branch
is preserved. The queue's advisory state is separate. The page labels the check
time and offers **Recheck**; a same-checkout refresh retains earlier evidence
with a warning and a different id gets a placeholder. **Open worktree** is
secondary. **Remove worktree…** is on the report, by the list of consequences,
and uses the existing verified worktree removal dialog. Stale or failed evidence
cannot offer removal from the report until rechecked. The queue row has no
destructive action. There is no bulk action.

**Ask AI to assess** sits below the factual lead. **Edit question** focuses the
editor without submitting; only **Run assessment** or **Retry assessment** sends
it. The answer shows the question, what the stored records support about work
completion, and the checkout check's separate limits. It never enters the
factual verdict or removal dialog. The browser counts 60 seconds from the start
of the report request, including transit and sleep. It uses local elapsed and
wall-clock intervals, not the server's displayed timestamp. A forward clock jump
can expire the report early; a backward jump never gives time back. The page
rechecks on resume, visibility, focus and `pageshow`, before opening or
submitting removal (including a retry), and before AI actions and accepting
answers. Expiry requires an explicit **Recheck**. The removal dialog still
verifies the checkout on the server.

When only the clock expires, an answer already received stays readable with an
outdated warning and no rerun. The page drops late answers. Recheck, navigation,
removal or a known change in the checkout or tip clears the advice. A provider
or model failure does not replace the report.

Within a group the most recently updated is first, an unknown `updatedAt` sorts
LAST rather than first, and the tie-break is the row's identity — project,
provider, repository and number — which makes the order total, so a poll that
changed nothing cannot reshuffle the list. That identity is the row id, the
selection comparison and the ROUTE alike: a number alone names nothing, since
every repository has a #1 and one project can hold two repositories (a spawned
worktree publishing to a `pushurl` fork). Addressing on project and number would
give two rows one URL, highlight both, and open whichever came first.

A row is a `common/ListRow`, shared with the attention inbox, using three rows:
the project and the author ("you" for your own), with the age closing the line;
`#number` and the title under the state glyph; then ONE line saying whose turn
it is and why, an actionable blocker (failing CI, conflicts) as one compact
chip, and exactly one action: **View reply** / **View comment** (a link opening
the first unseen reply in a new tab, which marks every listed unseen reply of
that kind read) where somebody answered you — **Open on GitHub** (the pull
request's page, marking nothing) when only replies over the cap are unread —
**Review** (or **Open review** once its draft is staged) where a review is yours
to give, otherwise **Open**. A Start review job for the row's current head takes
over the line and that one action through the same pure source
(`pullRequestRow`), ahead of a reply: its stage with a busy icon and **Open**
while in flight, "Review session started" with **Open review** (that session),
or "Review failed · reason" with **Retry**, or the turn's own action where a
retry cannot help. It never adds a chip or moves the row to another group, and a
job for an older head, or any job on a Needs cleanup row, says nothing
(`docs/pull-requests.md`). Since the row holds a control it is a focusable group
rather than a button: it is a tab stop of its own and Enter on it opens the
detail page, and ArrowUp/ArrowDown move between rows from the row or from its
action. The branch, the local checkout, the other reasons and routine CI live on
the detail page, so the row reads the same at a 320 px rail and a 390 px phone
instead of compacting into unlabeled icons. The line distinguishes UNKNOWN from
a negative answer, because absence on the wire means the provider was not
reached: an unread review reads as unknown and files under Other, never as done.

One pull request opens at
`/pull-requests/:projectId/:provider/:repositoryKey/:number` — the detail page.
The repository key (`owner/repo`) is ONE percent-encoded segment, because it is
a single opaque identifier rather than two path components, and a provider this
build does not have is rejected rather than parsed. Its first line is the row's
whose-turn line. It states the provider's answer (checks, review, mergeability,
the exact head) and the local objects the pull request is joined to: the
worktree with its dirt and drift and a link into its changes, the sessions —
each in its whole spawn tree, so the coordinator and the peers beside a linked
session show too — and the linked Tasks. Below those it renders the conversation
read (`docs/pull-requests.md`): the description, the individual checks, the
timeline of comments and reviews, and the review threads, each block with its
own load state. A `mergeable: null` is the provider still computing and says so;
it is never rendered as a conflict.

The joins keep four answers apart, because the ids are authoritative and the
lists that resolve them are not. No ids is the only "none" the page may claim —
the inventory said so. A resolved id renders even from a stale list. An
unresolved id whose list is cold, stale or failed reserves its row. Only against
a FRESH list is one stated as absent (an archived session or Task), since
nothing is still coming for it.

The section polls ONE inventory while it is visible (`GET /api/pull-requests`,
~60s), and the detail page reads that same projection rather than fetching for
itself: two reads would double the provider traffic and let the list and the
page disagree about the same pull request.

The pull request's ACTS are the object panel's, in the one Actions list every
object type has (Object panel below; `docs/pull-requests.md` owns each contract,
including the endpoints and the shared seams): on a wide layout the page
header's `…` menu, on a phone the object dock. In order: **Start session in
worktree**, **Start review**, **Customize review…**, **Create worktree**
(**Update worktree** once one exists), **Merge & clean up…** (**Clean up…** for
a terminal pull request), and **Open on GitHub/Forgejo**. The page draws no
action bar, but it offers the same acts where their subject is: Create worktree
beside the worktree, Start session, Start review and Customize… beside the
sessions (with the Start review job's line under them), Merge & clean up under
the description, Clean up in a note on a terminal pull request whose checkout
remains, and a plain link to the provider in the title's line. One
`PullRequestActionsProvider` owns those flows for the routed pull request, so
the page and the panel share one busy state and one merge dialog.

Start session in worktree is the primary action — the one the wide header and
the dock's action row draw in the primary slot — but only once a local worktree
holds the head branch. Without one the slot is empty and the panel lists the
action DISABLED, with creating the worktree as its reason: the session is the
reason to create the worktree, and hiding it would hide the reason. Create
worktree is that checkout alone (`POST /api/pull-requests/checkout`, the same
convergent create-or-update Review performs); the inventory is refetched so the
page's local join shows the checkout, and the toast that reports what the
checkout did carries **Start session** as its action.

Nothing that cannot do what it says is offered: a terminal pull request whose
checkout is gone has neither a merge nor a cleanup, and Review and Create
worktree exist only while the pull request is OPEN, since a merged one has
normally had its head branch deleted and the only possible answer would be that
it is gone. A merge the pull request itself blocks (draft, a KNOWN conflict,
unreadable capabilities) is disabled with its reason, and because a disabled
row's tooltip reaches neither a keyboard nor a phone the page, under its title,
states the same sentence as TEXT. The merge confirmation is one
`components/common/dialogs.tsx` dialog listing every consequence with a per-item
opt-out and the sentence under each control describing what THIS click will do;
it is owned by the panel, which the app keys by the pull request so no
consent-bearing refusal survives into another one. Each action busies only its
own row (R5). A failure from the merge dialog stays in the dialog, which holds
the retry; a checkout's refusal — dirty, diverged, a head on a fork — has no
durable inline home, because the row that asked is a menu entry (closed on a
wide layout the moment it was chosen; a button, not a failure surface, in the
dock), so it travels as a toast NAMING the pull request (the same rule the
worktree panel's delivery rows follow). Success is silent unless the pull
request left the inventory with its checkout — then the sanctioned toast names
it. Every attempt refetches the inventory rather than patching the list in
place.

**Review** is one row for the whole start of a review: the server creates or
updates the local checkout of the pull request's head branch, and the app then
NAVIGATES to the staged new-session composer with the project, that worktree and
the linked Task attached and a review prompt PREFILLED — never sent. It is the
same staging path as the worktree comment review and the `/review` handoff
(staged context plus an editable composer draft), not a second one, so runtime,
persona and the text itself stay the user's. Success is silent because the
navigation IS the confirmation; a refusal is the toast above and the row stays
the retry, since the act converges (a checkout that was created is found by the
next attempt and merely brought up to date). An answer that lands after its
panel is gone neither navigates nor vanishes: it becomes the sanctioned toast
naming the pull request, with the hand-off as its action.

## Schedules

The **Schedules** section (`docs/schedules.md` owns the contract) has, on a wide
layout, a minimal browser: the active Schedules, each with its next due time and
a warning marker when its last occurrence failed. On/off, delete, Pause all and
the Done filter are on the page, not in the browser.

`/schedules` is the section index route, as Pull Requests' is. On a wide layout
it is the **Schedules page** beside that browser. On a phone the browser screen
renders the full page in the minimal browser's place (`Sidebar`'s
`schedulesScreen` slot, keeping the section's nav bar), and the main pane
renders nothing behind it, so the page's controls are never only behind the
inert main pane. Its rows wrap to compact lines below the `sm` breakpoint and
the column header hides. The page is one table of rows (`ListRow`,
`interaction="content"`) with the Active/Done filter and the Pause all switch in
its header; the delete confirmation belongs to the page, not the row, so an
optimistic removal cannot unmount the dialog holding its own error and retry.
`/schedules/:id` is one Schedule's detail: the editable prompt, timing and
target, the next three occurrences in the Schedule's fixed zone, and the history
read. While its own delete is in flight the detail keeps showing the last
summary rather than "not found"; success navigates to the index. Every refusal
renders in place with Try again on the surface that owns its write, the one that
sent it or reopened while it was pending; a surface claims only those keys, so a
refusal whose control is gone is announced instead (`lib/messageArrival.ts`).
Each surface reports its claim separately and the shell claims their union, so
two surfaces mounted at once never overwrite each other's claim. A frame that
keeps its content mounted while hidden (the right panel shut, a phone's dock not
expanded, a right-panel tab behind another, a phone's main pane under a screen,
an overlay or the expanded dock's sheet) wraps it in `OnScreen`
(`components/shell/onScreen.tsx`); a surface claiming failures reads
`useOnScreen()` rather than trusting that it is mounted. A delete dialog is
portaled above any cover, so its owner claims its key while it is open.

A session's Schedules also show in two places outside the section. The session
inspector has a **Schedules** section, present only while the session has any:
each row's name links to the detail and its switch is the page's own on/off
write. The session header carries a chip beside the title for the earliest
enabled repeating Schedule: the next due time from `md` up, and on a phone the
icon alone; at every width its accessible label and tooltip name the instant
with its zone and the Schedule. Both read the shell's Schedules state; neither
adds to the session list items.

Watches (`docs/watches.md` owns the contract) belong to Schedules. The browser's
first row, **All Watches**, opens `/watches` and carries the current count and a
warning marker when one needs attention; the Schedules page header has a
**Watches** link, which is how a phone reaches it. `/watches` is the Watches
page and `/watches/:id` one Watch's detail. Neither is a section index route: on
a phone each is an object screen whose Back returns to `/schedules`, and the
index, which inspects nothing, suppresses the dock and carries Back in its
header. The session inspector's **Watches** section keeps compact rows and
creation, its names linking to the detail. The session header's Watch chip links
to the session's one active Watch, or to the page when there are several; it
shows the count from `md` up and the icon alone on a phone. All three read the
shell's `watches` topic state. Writes are tracked per control key, and each
surface claims only keys it sent while on screen, as above.

## Navigation Rules

The left sidebar and main pane are decoupled: the selected section is UI state,
not a function of the route.

1. Clicking a browser item updates both sidebar selection and main pane.
2. Clicking a link in content or inspector updates the main pane and
   **preserves** sidebar section and scroll state.
3. Opening a deep link with no prior sidebar state shows the object's canonical
   sidebar location.

Scroll state in rule 2 is a promise about the READER, not about the DOM: a
browser is remembered per section and restored when it comes back, wherever it
went in between. It has to be, because a phone unmounts the whole browser the
moment an object screen opens (see Small Screens) and the section's own list
also arrives after its container does. What is restored is the row the reader
left at the top edge, not a pixel offset — these lists re-sort under them.

Routes identify objects, not sidebar state: one canonical route shape per object
type (`/sessions/:id`, `/tasks/:id`, `/worktrees/:id`, …) plus section index
routes such as `/knowledge` and `/schedules`. `/initiatives/:id` is one
Initiative and `/initiatives` its index, a real page rather than a browser
screen; both belong to the Projects section, so Back from either goes to
`/projects`. The member Task selected on an Initiative page is a fragment,
`#task-<id>` (see below), so a selection survives a reload and back/forward pass
through it. The singleton Personal Assistant has the dedicated `/assistant`
route so its empty first-use state is not mistaken for the ordinary
`/sessions/create` draft surface. No legacy aliases.

Document routes share one navigation shell around source-specific renderers
(`docs/document-presentation.md`). `/files/<absolute path>` addresses a live
host file and `/artifacts/<session>/<path>` addresses captured session output.
Knowledge Base and worktree files keep their canonical `/knowledge/files` and
`/worktrees/:id/files` routes. A host-file route has no sidebar location or
index because there is no useful list of every file on the host. Worktree routes
carry the worktree id; an absolute filesystem path never supplies it.

`/background-tasks` is the canonical registry of session-owned background work,
an ACTION surface with no sidebar location; `?task=<id>` anchors one item by its
PA id, which is what an agent's link hands back to you. An anchored row is
PINNED past the page cutoff and scrolled to once the data arrives, and it
overrides the list's remembered reading position: a deep link is a promise that
the row it names is on the page it opens, and a target that is merely not
rendered is a harder break than one that is not scrolled to. Background work is
not a provider turn, so it never sets a session's run state: a session card
shows it as its own chip, and the owning session's inspector shows it as its own
section. Both, and the registry route, are the only surfaces that hold the
`background` topic — the session list states the global count in its bar and
per-session activity on the row, both derived from the session summaries it
already has.

A part of an object is addressed by a URL FRAGMENT, never by another route
shape: `/sessions/:id#m-<entryId>` names one message of a session, by our own
durable log entry id. The fragment is the address — it survives a reload and a
share, and back/forward pass through it — but never the mechanism: the
transcript is a windowed suffix that owns its own scroll position, so arriving
at one asks the server where the entry sits (`resolveTimelineAnchor`), loads
back to it, and only then scrolls. Landing in the right session at the wrong
place is a broken link, so a jump that cannot load its target says so instead of
quietly stopping at the tail.

### Keyboard navigation

App-wide keys register through `components/common/shortcuts.tsx` and are listed
by its `?` help. A command key names the `primary` modifier, never a literal
Ctrl or ⌘: it is ⌘ only inside the macOS shell, whose native menu claims just
⌘N, ⌘R and ⇧⌘R, and Ctrl everywhere else — a browser on a Mac included, where ⌘P
prints and ⌘K reaches the address bar.

primary+P opens the session quick-select (`SessionQuickSelect` over the generic
`common/QuickSelect`): a modal search over every session, the best match
selected, ↑/↓ or primary+J/K to move and Enter to open. Own sessions rank above
peers a coordinator still owns, and the working set above settled above
archived; the archive loads on the first typed character. On wide screens the
selected session's latest turns show beside the list on a connection of the
dialog's own, which views a session only while the preview asks for it and
releases it on every change — viewing marks a session read. The preview draws no
composer and no failure notes, so its connection's failures are toasts
(`lib/messageArrival.ts`, `preview`).

## Object panel: Details

**Details** is the whole object panel — the inspector. On wide layouts it opens
as the **Inspector** tab in the right-panel tab bar, whose `+` opens the panel
home and whose tabs are closeable. A tab's surface is built when it is first
SEEN — the active tab of an OPEN panel — not when it is merely open: a panel
draws an object, so it fetches and subscribes on mount, and tabs are restored
from `sessionStorage`, including with the right panel shut. Once shown it stays
mounted behind whatever is in front of it and while the panel is closed, which
is what makes a tab switch free. The Inspector is the one exception in both
directions: it publishes the page header's overflow actions rather than only
drawing, so it is mounted whenever its tab is open. Closing every tab leaves the
panel open on a centered list of available panels; **Personal Assistant** is the
second panel and opens an independent view of the server-owned permanent
conversation, so it can remain beside the routed main-session chat. **Session**
is the third and shows ANY session the same way, chosen from the picker in its
title row or asked for by a session row's **Open beside**; its one action hands
the session to the main pane. Which session it shows is panel state, kept in
`sessionStorage`, and never touches the address bar. Both are the center's chat
(`SessionChat`, fed by `useSessionChat`), never a second chat surface: the same
transcript, composer, ledges, approvals, questions and comments, on a connection
of their own because the server binds one viewed session per connection. That
connection opens on no session of the route's, reads the session list and the
other app-wide lists from the main connection, and opens everything a transcript
links to in the main pane, a fork included; a new draft inherits the viewed
session's runtime, so it is created on the panel's connection and the Session
panel goes with it, while the Personal Assistant panel, pinned to its session,
offers none. Viewing is what marks a session read, so a chat panel keeps its
transcript but releases its view while it is not on screen, and asks for the
delta when shown again. **Knowledge** is the fourth (offered only while the
Knowledge Base is on in Settings, as is the sidebar section): the Knowledge Base
folder on the SAME worktree page the Worktree panel below draws — Files with
File/Preview/History, and Changes — in a narrow column. Moving inside it is
panel state, like the Worktree panel's, and its one action hands the file or
view it is on to the main pane. A panel surface is opened from elsewhere by
request: `kb_show`'s transcript card opens its file here. **Worktree** is the
fifth, and it is the only panel that addresses no object of its own: it follows
the OPEN SESSION to the worktree that session executes in, drawing the same
Changes and Files page the `/worktrees/:id` route draws — diffs, files,
commenting and review submission included — so the changes can be read beside
the chat producing them. There is one layout for that page everywhere: Changes
is the whole changeset in one scroll, Files is the open file (or the README),
and the file tree lives in the left sidebar on the route. The page has no tabs,
rail or by-file review. A narrow column — the panel, a phone — has no sidebar
beside it, so its header adds **Browse files** and, on Changes, **Jump to
file**, each opening a sheet over the page, and its diffs are unified. A sheet
is bound to the pane that opened it (`EdgeSheetContainer`) rather than dropped
over the whole app: in a panel it covers the panel, which exists to sit beside
what the reader is comparing against, and on a wide layout the main pane's
sheets (a file's History included) cover the main pane and leave the sidebars
visible. Only a phone's sheets cover the screen. Moving inside it (a view, a
file, a diff scope) is panel state and never touches the address bar, which
keeps naming the main pane's object. Like the tabs, that place is kept in
`sessionStorage` (per worktree here, so a session brought back reopens its
worktree where it was) and survives a reload; its one action hands the worktree,
at the view it is on, to the main pane. A session with no worktree, and one
whose worktree is gone, each say so rather than drawing an empty page. The tab
bar is panel chrome, not a second object-title row. On small layouts none of
this tab state exists: the right panel remains the direct flip-up Inspector
dock, and a Knowledge card there offers its route alone. Top to bottom, for the
current main-pane object:

1. **Summary** — type, title, key status.
2. **Related objects** — the object's references resolved and rendered as links
   (rule 2), as defined per object type (e.g. session → task, project,
   fork/draft lineage). New peer sessions created by `session_spawn` retain
   durable parentage here: the child shows **Spawned by** and its coordinator
   shows **Spawned sessions**, with each row opening the related Session. A
   child the user has explicitly taken over is marked **Taken over** on that
   row, ahead of its running/model/thinking detail and read from
   `spawnOwnership`, never from a title or a role word; a coordinator-owned or
   untracked child carries no marker. A child whose opening prompt waits for a
   slot under its coordinator's cap states **Status: Waiting for a slot
   (position N)** on that row and in its own Details, from the list's
   `waitingForSlot`; every session title row (`SessionTitleRow`) marks it with a
   trailing hourglass in any status, and a quiet card's second line says it
   under a muted **Waiting** badge. A spawned session's own panel offers **Take
   over** — the ONE way ownership moves, since messaging a peer is a poke that
   leaves its coordinator in charge — and, once taken, **Hand back**, naming the
   coordinator it returns to. The inspector LISTS this relation; the Sessions
   inbox is what folds it into one card (above). Beside it, **Worktrees from
   this session** lists every worktree the session's spawn tree owns by the
   server's answer (`treeSessionIds`, `docs/worktree-ownership.md`) — created by
   it or a peer below it, or run in by one of them, archived peers included — as
   worktree rows, each with its pull request's mark; a tree that owns nothing
   but the worktree the session runs in, which Details names, draws no group.
   The panel holds the Worktrees topic whenever it shows a session. A group may
   bound its first page (a session's Tasks shows five) and reveal the rest on
   demand. Task inspectors also list **Worktrees** as shared worktree rows,
   deduplicated from the non-archived sessions started from that Task, using the
   same association rule as its browser row. Each opens the worktree in the main
   pane. While visible, the Task inspector holds the Worktrees topic, preserves
   retained rows during refresh, and shows loading or retryable failure in the
   group rather than claiming an unread collection is empty.
3. **Runtime** — a started session's model, effort and account for its NEXT
   turn, with "Next turn: …" and Reset while a change is pending, and a Handoff
   estimate when that change moves the session to another engine
   (`docs/session-runtime-switching.md`). The composer's "Next turn" chip and
   `/model`, `/effort`, `/account` without an argument open the inspector here
   and scroll the section into view (a group's `revealNonce`), in the right
   panel or the phone's object dock.

An Initiative page is the one main-pane object whose panel can show ANOTHER
object: selecting a node on its map, or a row of its list, opens that member
Task (or outside blocker) in the panel as the Task route shows it across its
page and its panel — the Task detail (body, status control with its busy and
failure states, description, links, runs) over the ordinary Task inspector (its
sessions, empty or not, Start a session, context and actions). The detail owns
the Task's body read, so an archived or outside Task, one that no longer exists,
and a failed or reconnecting read behave as on the Task page, and the selected
Task's failures have their home there while the panel shows it: shut, behind
another tab or the panel home, with the Inspector tab closed, or in a collapsed
dock, a failure about it is announced naming the Task. The Task's actions are
the panel's too: its Start and its `…` menu sit in the Task header drawn inside
the panel (on a phone, the dock's row and sheet), in an action scope of their
own, so the Initiative's page header never offers to start, archive or delete a
Task. Selecting is the user asking to see it, so it opens the panel; navigation
still never closes it. With nothing selected, the panel summarizes the
Initiative and offers no Initiative action. Agents manage Initiatives.

On wide layouts, object-aware secondary actions (archive, delete, rename, and
similar) live in the `…` menu on every main-page header; the primary action
remains visible in that header beside the comment controls. The inspector does
not repeat an **Actions** section there. Every header has exactly ONE `…`, and
it is always the header's rightmost control (only a Close follows it):
`PageHeader` draws it from the page's own `menu` groups merged with those
published object actions, through `common/HeaderMenu`, so it is the same
dropdown on every wide page and the same sheet dropping from under the header on
a phone — chat, worktree, Knowledge Base and document viewers alike. A page
never builds its own menu or trigger. Zoom is a group in that menu, never a row
of header buttons. A Knowledge Base page's view pivots (History, and Changes vs
base in a worktree) sit before it as toggle icons: none on shows the file
itself, so no second toolbar sits under the header. Preview is not a pivot but a
toggle in the `…` (worktree and Knowledge Base alike): on, the file itself shows
rendered. Each opened file starts on its context's default — a Knowledge Base
previews Markdown, a worktree shows source (its README landing excepted), and a
line anchor always shows source. On small layouts the header `…` holds no object
action (at most a document's view pivots, see Small Screens), so the object
dock's inspector retains the full **Actions** section.

There is no embedded agent panel. The **Start a new session** action navigates
to the new-session page (`/sessions/create`) with the inspected object (and any
derivable context) already staged as removable chips, so the user only fills in
what is missing, types a prompt, and sends. Every agent-enabled object type
(Task, Project, Worktree, any document) exposes this one action rather than a
nested main-pane split. A worktree review handoff is the same editable draft: it
stages the worktree plus the selected comment bundle and prefills a review
prompt; sending to an existing session stays an immediate send that jumps to
that session. A document's comment tray (a host file) is not a handoff: sending
it moves the comments into the chosen session's composer and goes there
(`docs/comments.md`).

## Structured Context

A session does not belong to exactly one thing; it has a **context envelope** of
structured object references, carried as references on the wire — never pasted
text. Mentions and attachments that name an object resolve to references. The
inspector shows the envelope as object references.

## Draft Sessions

An install with no usable account has no draft to stage: its New Session routes
show the first-run welcome screen instead, with both panels, the top bar and
edge-back omitted (without touching saved layout) and the nav bar reduced to New
Session and Settings (`docs/onboarding.md`). During the guided setup that
follows, the New Session routes lead to `/assistant`, which keeps that focused
shell and adds a Finish setup header.

Creating a session is instant — no modal setup flow. A draft session opens as a
main-pane view with the composer focused; starting from another object stages
that object as initial context. While drafting, the inspector is in **context
staging** mode: staged references are visible and removable. The first send
commits the initial context envelope; later attachments are recorded as
turn-level context events, not merged into the initial envelope.

A project-only draft defaults to that project's main checkout and the Developer
persona, including when the worktree list arrives after the project is staged.
This default uses the main-checkout marker, not the branch name or activity
order. It applies only before any runtime or other context has been staged;
explicit persona/worktree choices, Tasks, documents and review handoffs keep
their selections. Untouched defaults follow a change of project to its own main
checkout. Removing the default worktree does not select it again. A project
without an available main checkout keeps the ordinary Assistant draft.

The draft has no header on any layout — it is visibly a new session, and the
header would only say so — until that first send. From acceptance until the
dedicated naming agent settles, every surface uses the stable **Unlabeled
Session** placeholder; it never derives an interim title from the prompt or a
provider default. While generation is actually running, the title uses the
shared reduced-motion-safe working-text treatment. A successful answer replaces
it directly with the final title. A failed naming run settles on an informative
deterministic first-prompt fallback only AFTER the working state ends, so it
does not reintroduce an interim-title flicker; disabled naming skips the working
treatment and uses that fallback as soon as the session row lands.

A session URL with no messages is a draft's only while nothing says otherwise.
An id route is rehomed to `/sessions/create` only for a proven client-staged
bootstrap, decided from the viewed snapshot first and the list second
(`canonicalizeEmptySessionToCreate`): a snapshot naming its direct spawner
(`SessionState.directSpawnedBy`) or holding incoming peer prompts keeps the id,
as does a listed row with messages or a spawn edge. A row the list lacks proves
nothing until a list has answered on this connection, so a waiting, refused or
cancelled child keeps its page however its snapshot and its first list row are
ordered.

## Small Screens

On small screens the shell does not collapse to overlays; it collapses to
**screens**. There is no app header at all: one pane fills the viewport and
which one is a function of the route. The header's actions are nav-bar slots and
its panel toggles never existed here, so nothing was left to hold — and the top
of a phone screen is the worst place to spend on chrome. The shell owns the top
safe-area inset in its place, so an installed PWA still clears the notch. A
narrow macOS shell window is the same problem with window controls for a notch:
the shell puts an empty, draggable 36px title-bar row there instead, styled like
the wide header, so the first row of the page clears them and the window can
still be moved.

- A **browser screen** is a section index route (`/sessions`, `/tasks`,
  `/projects`, `/pull-requests`, `/knowledge`, `/schedules`, `/settings`): the
  left sidebar fills the viewport — object browser above, and the nav bar at the
  bottom as the resting header of the same bottom card every other screen has,
  its folded slots one drag up. Nothing competes with it there, since the
  composer only exists on session routes.
- An **object screen** is any other route: the main pane fills the viewport and
  carries a **back** control: up to the selected section's list, drawn as a
  panel glyph (`PanelLeft`) rather than an arrow, because on a phone that list
  IS the left panel and an arrow would promise the history step the edge pull
  takes. Its own header is not automatic: on a phone a surface earns one only if
  it says something the content does not. Identity that the screen already makes
  obvious, and metadata about an object that does not exist yet, cost a row that
  a phone would rather spend on content — the new-session screen therefore has
  no header at all, since it is visibly a new session and back sits in the
  dock's row. It earns one the moment the first prompt is sent: the screen is
  then a session being created, and the row states the identity that prompt is
  going to (see `loading-states.md`, the optimistic session shell) rather than
  metadata about nothing. Where a header earns its place it is ONE compact row
  of identity: a session keeps its title, because a transcript never states it,
  and drops the subtitle (those counts are in the dock sheet's own sections,
  with the lists). A control that belongs to the identity itself rather than
  beside it can ride ON the glyph — copying the IDENTIFIER, which is what names
  the object to a human: the session id, a Task's `Task-123`, a Project's key.
  That row states the identifier rather than restating the body, and which one
  that is decides where editing lives: a Task's long title moved out of the row
  into the page (with the rename pencil beside it), while a Project's short name
  stays in the row behind its key (`PD - Pandeck`), appears nowhere else, and is
  renamed from the row itself. Wide layouts keep their taller headers; there is
  room, and that row also carries the controls the dock takes over on a phone.
- The session page header uses that same compact identity row on every viewport:
  its glyph copies the session id, its title names the transcript, and
  Tasks/Tools metadata stays in the right panel where it has room. Wide layouts
  retain only the right-aligned session actions in the row; phones place those
  actions in the object dock.
- **Back** on an object screen navigates to the index route of the currently
  selected section, never `history.back()`. A deep link with no history then
  behaves like a tap from the browser. It lives in the object dock's action row
  where the screen has a dock, and in the leading position of the screen's own
  header where it does not (Settings, Usage). Document screens are the explicit
  exception: their Back and Forward retrace app-owned history, while Close
  returns to the exact opening entry or the source fallback. All three live in
  the same dock row on a phone with typed source actions, composed rather than
  replacing worktree comment/review/session actions, and their POSITIONS are
  fixed: Back and Forward are the leading pair, Close is pinned at the far right
  end, and only the source's and object's actions occupy the scrolling middle. A
  wide header uses that same order. The shared document shell registers them; no
  document renderer adds a fixed mobile toolbar.
- Section selection stays UI state, so navigation rule 2 still holds: only the
  browser's _visibility_ is route-driven. A nav-bar tap selects the section and
  navigates to its index route; opening an object from the browser navigates to
  the object screen, and that is what hides the browser.
- Navigation on a phone is therefore: the nav bar on the browser screen, back
  and the object's actions in the dock's row on an object screen. Nothing lives
  in a top corner, which is what let the header go. The one exception is a
  Knowledge Base file's view pivots (History, and the Preview toggle): they
  choose how the screen presents the file rather than act on it, so they sit
  behind a `…` at the end of the document's single header row, and no second
  toolbar or repeated name/path bar sits under it.
- The right object panel becomes the **object dock** at the bottom edge: ONE
  card in two positions, resting with only its **header** showing (non-modal —
  the page scrolls and clicks through behind it) and sliding up into a **sheet**
  over the screen. Open/closed stays pure user state — the header is the
  trigger, so the app header carries no panel toggles at all on small screens:
  both panels have a thumb-reachable way in, and the top-right corner is the
  worst place to put one. Screens with no object to inspect (a browser screen,
  Settings, Usage) get no dock. The sheet carries **no identity header** — it
  sits over the object you are already looking at, and the screen's own header
  says which one that is.
- The dock's header is a grabber strip above the object's action row, and it is
  the card's top edge in both positions, so nothing in it moves as the card
  grows. All of it drags, both directions, tracking the finger continuously
  between the two rest positions — the card is one element, so there is no
  hand-over and no separately animated entrance to get wrong. A release lands at
  whichever end the position and the throw imply. Tapping the grabber toggles (a
  gesture is never the only way), and the backdrop and Escape also close. No
  labelled or close button on top of that: the row's width belongs to the
  object's actions.
- The action row stays visible in both positions, so the sheet's **Actions**
  section does not repeat the object's primary action while the row is showing
  it: the panel lists it again exactly when no chrome outside the panel does
  (`shell/RoutePrimaryAction.tsx` publishes it once; the panel hoists on that,
  never on "the row has some actions"). Add comment is the deliberate exception
  — it stays in both the thumb-reachable row and the sheet's complete Actions
  list. Back leads the row, the object's actions trail it, and the gap between
  them is drag target. Those trailing actions SCROLL horizontally when they
  overflow, so the row has one more slot beyond them, fixed at the far right for
  the one control that may never scroll away (a document's Close). Both ends —
  the leading `back` slot and that trailing one — sit outside the scroller;
  everything else belongs in the middle.
- That row ENDS in one slot, and the slot holds the thing to do right now: the
  object's primary action, or **Submit review** while comments are waiting to
  go. One slot rather than two controls, because the row's last position is the
  thumb's and both want it; swapping the interior rather than re-flowing the row
  is the same rule the session row follows for Send/Stop/Comment. Nothing is
  lost by the swap: the sheet the review opens offers to start a session without
  the comments, and the object panel lists the primary again while the slot is
  not showing it. **Submit review appears only while something is pending** —
  the batch is derived from the comments no session has been handed, so an empty
  one would send nothing at all, and a count of zero is not news.
- The WIDE page header carries that same pair, in the same order, for the same
  reason: it is the always-visible chrome there, and an object's primary action
  reachable only through a panel the reader may have closed is not reachable.
  Whichever of the two is on screen, the panel hoists the primary.
- Everything in that row is an icon-only ghost control, the app's chrome-row
  icon button. A labelled accent pill was both the widest thing in the row and a
  claim the action does not earn — "Start session" is not the call to action of
  a task you are reading — and the row is where the screen's back control now
  lives, so one control shape has to serve navigation and object actions alike.
  The session row's Send/Stop is the single exception, and it earns the filled
  treatment by not being an object action at all: it is the composer's primary
  action, wearing the composer's own tone in the composer's own place.
- Screen edges belong to whoever owns the history gestures there, and in a
  browser that is never us: iOS drives back/forward from both edges even in a
  Home Screen app. In the native shell it is us — WKWebView's own back/forward
  gestures are off, and unsupported on iOS anyway — so the shell gives the edges
  the same meaning the browser would: the leading edge is history BACK, the
  trailing edge history FORWARD (below). Away from the edges the main pane keeps
  no global pan of its own (horizontally scrolling regions, diff gutters and the
  touch text-selection flow already own touch there).
- **Edge-swipe history** retraces steps; the back control addresses a place. The
  two agree when you came from the list and differ once you follow links between
  objects, which is when you want both. Each edge arms only when it has
  somewhere to go, only where the app owns the edges (`lib/nativeShell.ts`), and
  only in mobile layout. Back with no app history behind it (a deep link, a
  notification tap, a cold launch) still leaves an object screen: a document by
  its own Close, anything else for the selected section's list, PUSHED so the
  list can hand the screen back. A list screen with nothing behind it arms no
  Back, and Forward with nothing ahead leaves its edge alone — with one
  exception. The list is the leftmost screen, and its Back button (like that
  fallback) pushes the list over the object rather than stepping back to it, so
  the object you left lies BEHIND the list, not ahead of it. With nothing ahead
  and an object screen behind, the list's trailing edge returns to that object
  (one step back, the transcript or page where you left it), and its leading
  edge, which would only reach the same entry, stays unarmed. The browser screen
  is a screen like any other here, not a panel stacked over one, so the gesture
  drags it. The rules are `lib/historyEdgeSwipe.ts`, and the leaving screen
  stays off-canvas until a traversal's `popstate` lands.
- Nothing stacked over the screen may be dragged out from under: a modal sheet,
  dialog or popover owns the finger that touches it, and its own dismissal is
  what a gesture there would have to mean. That is settled STRUCTURALLY, not by
  a register each new surface has to join — a list of exceptions fails silently,
  and the failure is a dialog navigating away under the hand. A layer over the
  screen is either portaled to `document.body`, and so outside the DOM subtree
  the gesture listens on (which is why it listens on the DOM and not on React's
  event tree — portals travel up THAT one), or it is `position: fixed`, which is
  what makes it a layer rather than page content; a touch under either never
  starts the gesture.
- The gesture drags the whole shell aside. When Back provably lands on the
  selected section's list — the href `lib/historyNav.ts` recorded for the entry
  behind matches its path, or the no-history fallback goes there — that list is
  revealed beneath, parallaxed in from the left: the left panel's own content,
  mounted for the gesture and drawn under the leaving screen, so the pull is a
  stack being popped. Every other destination, and every Forward, slides over a
  plain backdrop carrying the direction's chevron: the shell never draws a page
  it is not going to, and it cannot draw an arbitrary history entry. It follows
  the finger 1:1, resists near the far edge, and a release either commits (a
  third of the width crossed, or a flick that says the direction) or springs
  home — TOUCH only, and the navigation fires when the screen has FINISHED
  leaving, in the same batch that drops the transform, so the destination is
  never seen sliding out. The pull is aimed ONCE: a touch in the strip that
  leans inward is taken from the scroller under it — the page stops scrolling
  for that finger — and from then on the gesture is judged on the horizontal
  alone, however far the thumb arcs. Asking a thumb to hold a direction for the
  length of a screen is what makes an edge gesture feel unhittable, and the
  yield cone is there for the touch that has not been taken yet, not for the one
  already following. The math is `components/shell/edgeSwipe.ts`, on the same
  rule as the row swipe below: thresholds belong in a tested module, not in a
  component tuned by feel.
- A LIST ROW may carry one swipe action PER SIDE (`components/common/SwipeRow`),
  and it obeys the edge rule above rather than being an exception to it: a touch
  starting within `SWIPE_EDGE_GUARD_PX` of either edge belongs to the edge's
  owner — the browser's gestures, or the shell's — and never becomes a row
  swipe. That guard is load-bearing rather than courteous: a row swipe in either
  direction is one of the edge gestures' own directions, so it is the only thing
  keeping one finger from arming both, and it is therefore WIDER than
  `EDGE_SWIPE_ZONE_PX` (asserted in `swipeGesture.test.ts`, since the two are
  separate modules and neither would notice the other moving). The rest of the
  shape is fixed so rows cannot each invent one — TOUCH only (a mouse keeps the
  row's click and its drag-to-reorder), only a MOSTLY vertical drag that the row
  has not claimed goes back to the scroller, and the row springs back below the
  commit threshold. The math is `lib/swipeGesture.ts` — thresholds belong in a
  tested module, not in a component tuned by feel.
- A row with two actions settles its DIRECTION once, at the engage, and the
  travel is clamped to it: dragging back through the start point springs the row
  home rather than opening the other side. One gesture means one thing, and the
  two sides of a row are not neighbours in consequence — on the Backlog they are
  archive and delete. For the same reason the panel's COLOUR says which action
  is opening from the first px rather than at the threshold (a destructive one
  is `danger`, not the accent): arming says "release now", but only colour says
  WHAT, and a thumb needs that while it can still pull back. A row may carry one
  side and not the other, and where neither applies it has no swipe at all, so
  it does not take touches away from the list's scrolling for nothing.
- Which side is which is a product decision, but not a free one: RIGHTWARD is
  the light, frequent "I am done looking at this" and LEFTWARD is the heavier
  removal behind it. The Backlog reads archive/delete and the Sessions inbox
  reads settle/archive, so the same word lands on different sides of the two
  surfaces — which is the point rather than an oversight. What a thumb learns is
  the WEIGHT of a direction, not a vocabulary, and archive is the lighter of the
  two acts on one surface and the heavier on the other. A new surface picks its
  pair on that axis.
- A row swipe is aimed ONCE, exactly as the edge gesture above is: a touch that
  leans toward a side this row HAS an action on (`SWIPE_CLAIM_PX`, horizontal at
  least matching vertical) is TAKEN from the scroller it started in — a
  non-passive `touchmove` `preventDefault`, said before the row engages and
  while the UA can still be told not to pan — and from then on the gesture is
  judged on the horizontal alone, however far the thumb arcs.
  `touch-action: pan-y` is the resting state, not the arbitration: it does not
  preempt this code, and on its own it left every swipe at the mercy of a pan
  starting underneath it, which takes the pointer with it (`pointercancel`).
  That ending is bounded — a cancelled gesture can never commit, because a
  commit needs a release — but it is a failure the hand can neither see nor
  correct, and it is what made the row swipe unreliable in the field while the
  edge swipe, which claims, was not.
- The yield cone is therefore for the touch that has NOT been claimed yet:
  vertical takes such a gesture only when it is unmistakable in its own right
  AND clearly the larger motion (`SWIPE_VERTICAL_YIELD_PX`,
  `SWIPE_VERTICAL_DOMINANCE`), and a tie goes to the swipe. A thumb does not
  swipe along a ruler, and a cone tight enough to reject drift rejects the
  gesture people actually make. The claim's own cost is the mirror of that, and
  is paid on a row rather than in a reserved edge strip: a touch claimed in
  error does nothing at all, because scrolling cannot be handed back. Two things
  bound it: the lean rule — 6px of travel out-running the vertical is not how a
  list scroll begins — and the requirement that the lean point at a side this
  row actually has, so a one-sided row never pays the cost for the empty half.
- The commit threshold is VISIBLE, because a gesture that hides where it commits
  is a gesture you can only learn by getting it wrong: the revealed panel flips
  to an armed treatment the moment releasing would run the action, and back if
  the finger returns below it. The flip is instant, because a threshold is a
  line and a state fading across it is one you can misjudge mid-gesture. The
  panel's WORDING is not part of the flip: it names the action for the whole
  gesture, because a label that rewrites itself at the threshold asks the reader
  to re-read it only to find the action unchanged. The distinction never rests
  on colour alone — filled accent, bolder text and a larger icon carry it
  without wording — and it holds through the spring-back, so a committed swipe
  confirms itself rather than going neutral as the action fires. Where there is
  no spring-back there is no hold: under `prefers-reduced-motion` the panel
  leaves with the travel, its position being the travel.
- The panel is the row's FAR SIDE, not a box laid over it: square and borderless
  like the row, parked past the edge the row uncovers, and moved by the row's
  own transform, so it slides in from that side glued to the row's edge, its
  icon and label riding in at the leading edge as it is uncovered.
- That threshold is a PROMISE, not the whole rule. A flick commits below it on
  direction alone (`SWIPE_FLICK_VELOCITY`, as at the edge): a finger that leaves
  the glass at speed has said which way it meant, and asking it for distance as
  well is what makes a gesture feel unresponsive. The asymmetry only ever errs
  outward — everything the armed panel promises still commits, and the panel
  arms at the release of a flick that never reached it, because the confirmation
  is the only thing that says the action is running. The same speed decides the
  other way: a row thrown back rightward is a swipe RETRACTED, whatever the
  panel promised a moment earlier. A finger that stops is judged by where it is
  rather than how it arrived, or holding the row open and lifting would be read
  as the flick it no longer is.
- A swipe that REMOVES its row finishes the removal: the row carries on in the
  swipe direction and the gap it leaves closes, drawing the list up behind it,
  because a row that springs home and is then deleted shows the gesture being
  undone and the row disappearing for no visible reason. The action says whether
  it took the row (`onCommit` returning true) — the removal is what is animated,
  never the request — and the list must hold the row until the exit reports it
  is done: a Task list comes back without an archived row within a frame or two,
  long before a hand can see it leave. A row still there long after its exit
  comes BACK, because a hole in the list is worse than a row that returns.
  Nothing else in the list moves sideways: a row that changes depth (archiving
  promotes a parent's finished subtasks to the root) animates to its new indent
  rather than appearing at it, and a subtree that was collapsed is opened BEFORE
  the row leaves, so what it held arrives in place instead of popping into a gap
  that has already closed.
- A swipe cannot ask a question BY ITSELF, so what it commits to must be
  recoverable one way or the other: either the action is REVERSIBLE and paired
  with an Undo receipt (archive), or the swipe commits to the CONFIRMATION and
  not to the act (delete — the row springs home, the dialog decides, and nothing
  is animated out until the answer is yes). What may never sit under a thumb is
  an unrecoverable act with neither. Both are offered only on rows where they
  will succeed: a row whose action would be refused must not slide, because the
  refusal has nowhere to appear mid-gesture.
- Acting from the sheet **collapses** it: following a related object, running an
  action, or opening a linked surface changes the screen the sheet is covering,
  so it gets out of the way rather than hiding the result. Only actions with no
  visible effect there (copying a link) and the view toggles, which are flipped
  in bursts, leave it open.
- The bottom edge is ONE slot, and the dock's card is what rests in it — on a
  session screen too. There is no collapsed composer on a phone: the dock's
  action row carries what that bar used to, and on a chat screen it LOOKS like
  what it carries: the row is the resting composer, drawn as the composer's own
  bordered box showing the placeholder or the unsent draft. Tapping it replaces
  the whole card with the expanded composer, and closing that — sending, or a
  tap outside — brings the card back. So the phone shows either the card or the
  composer, never both, and every screen rests on the same card with the same
  grabber and the same back control. An icon-only row was the same controls
  without the one thing a chat screen has to state, and it left the new-session
  screen with nothing input-shaped on it at all.
- Writing a COMMENT takes that slot the same way, on any screen that offers it:
  the surface's composer replaces the dock's card (it says so with
  `composerOpen` on the comment-actuation channel) rather than stacking a second
  row under it, and it is the chat composer's card — same width, same field,
  same action row — because a phone that shows two different input boxes at the
  same edge has two inputs, not one. It states no quote: the passage it
  annotates is selected on the screen right above it. Its trailing corner
  carries what the surface can answer — cancel, delete when it holds an existing
  comment, and submit — and the field is FOCUSED by the tap that opened it,
  since asking to comment and then having to tap again is the same wasted
  gesture that rule exists to end.
- That row is BOOKENDED, two controls a side, and the symmetry is structural
  rather than decorative: the field sits between equal clusters so it lands on
  the same axis as the grabber above it. Inset 44px on one side and 4px on the
  other, it read as shoved sideways with its corner against the card's own. The
  clusters are held 16px off the screen — the card's own 8px gutter doubled by
  the row's padding — because the outermost control is now the one that sends,
  and a filled button hard against the edge reads as cropped rather than placed.
  - The sides are split by what they act on. The left pair LEAVES this
    conversation: back, then the session's context jump — its worktree when it
    has one (with the uncommitted-changes dot, the one indicator worth seeing
    without opening the sheet), else the object it hangs off, else the
    composer's paperclip. That order is one rule in
    `src/lib/sessionDockContext.ts`, not per-caller guesswork. Before the first
    send there is no such object yet, so on the new-session screen that slot
    carries the staged-context picker: the same "where does this go", asked
    ahead of time. A worktree is not one of that screen's answers to reach for —
    it is one of the things the picker stages.
  - The right pair belongs to the MESSAGE, in the order the composer's own
    toolbar has them: the mic, then Send. The draft resting in the field can
    therefore leave from the row itself, rather than only after opening the
    composer to press the same button again; Send is enabled exactly while there
    is a prompt to send, and a send the composer is refusing opens it on the
    hint that says why instead of doing nothing.
  - Both right slots keep their place in every state. A transcript selection
    does not change the row: Comment lives in the session header. A turn puts
    Stop in Send's slot (the same primary action the composer swaps in place,
    drawn as the composer draws it — a filled box, not one more ghost glyph),
    greys the mic beside it and makes the face state that turn, inert, because
    the composer can neither steer nor queue yet; a recording puts the live
    trace in the field with its discard and Stop in the mic's slot, leaving Send
    inert until the sentence lands. One row, one geometry, three interiors.
  - A phone session screen has no nav bar, so New Session is reached from the
    browser screen's nav bar rather than from this row: the bottom edge of a
    chat is worth more to the chat than to the next one.
- Dictation happens in that field: it is the one state with no textarea
  involved, so it is the one state that never raises the keyboard. The row keeps
  its controls through it — the field is wide enough to hold a trace without the
  rest stepping aside — but the sheet still cannot be opened over a recording,
  because the only thing worth hitting mid-sentence is Stop and nothing may
  cover it. Starting from the expanded composer's mic hands over to that field
  rather than recording in place, so there is one recorder and one recording UI
  either way, and the finished text lands back in the composer at the caret it
  remembered.
- The dock stays inside the app's own viewport box rather than being pinned to
  the browser's: it is chrome you must be able to hit, and on iOS Safari a
  viewport-fixed element extends behind the floating address bar. Modal sheets
  are fixed and deliberately DO bleed down there — a background should not leave
  a sliver of page under the browser's bar — but a resting header cannot afford
  it.

Everything above is gated on the shell's single mobile breakpoint; the
three-pane layout is untouched.
