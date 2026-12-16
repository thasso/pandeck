# Subscription usage

Four surfaces show how much of a provider subscription an account has consumed:
the **Usage page** (full detail per account), the **new-session provider cards**
(a two-row meter per account), the **workflow start sheet's** expanded runtime
row, which offers the same account cards, and the desktop **header meters** (two
micro bars per account on every route). They read one server-owned cache; none
queries a provider on render. This document is the contract for that cache —
ownership, delivery, refresh policy, and what each state means.

Automatic account selection also reads this cache (`account-routing.md`). It
never synchronously fetches usage when a session or background run starts. The
host picks after the model, effort and workflow plan are fixed; account usage
never enters coordinator context or changes the plan. Explicit workflow role
accounts and approved peer runtimes remain pinned.

## Sources

| Provider       | Source                                                                                                             | Windows                                                                   | "No data" case                                                              | Fetch cost                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `claude`       | Claude Agent SDK experimental usage control request; under the gateway, `GET /api/oauth/usage` through the gateway | 5-hour, weekly, per-model weekly, generic `limits[]`, extra-usage credits | `rateLimitsAvailable: false` (the login reports no 5-hour or weekly limits) | CLI subprocess, seconds; under the gateway, one HTTPS call |
| `openai-codex` | ChatGPT backend `GET /backend-api/wham/usage`                                                                      | 5-hour, weekly, named model caps, spend control, reset credits            | `available: false` (missing/expired token)                                  | one HTTPS call, sub-second                                 |

Those are the only two `CredentialProfileSummary.provider` values, so both card
types show real data. Fetchers live in `claudeSdk/usageQuery.ts`,
`claudeSdk/usageViaGateway.ts` and `piSdk/openaiUsageQuery.ts`; the direct ones
read credentials that never leave the server, keyed by credential-profile id
(accounts are isolated per profile directory).

Under the credential gateway (`ASSISTANT_GATEWAY=1`, `workers.md`
"Credentials"), the OpenAI usage, reset-credit and consume requests go to the
gateway's `/chatgpt` prefix with the profile's server lease, and the gateway
adds the token and account id. The server then reads only whether `auth.json`
holds a Codex login and when it expires, so `not-signed-in` and `expired` behave
as before. A refusal the gateway answers itself ("Pandeck gateway: …") is a
temporary failure: it is thrown as its text, keeps the last snapshot and backs
off like any error, and is never `rejected`, `forbidden` or "Reconnect".

Claude usage under the gateway sends `GET /api/oauth/usage` to its `/anthropic`
prefix with the profile's server lease, and the gateway adds the access token.
The server reads `.credentials.json` only for `claudeAiOauth.subscriptionType`,
the plan label; no CLI child runs and nothing refreshes the token. A marked
refusal throws its own text, an upstream 401 throws "Claude did not accept the
usage request.", and any other non-2xx throws "Claude usage request failed (HTTP
<status>)."; each keeps the last snapshot, backs off, and sets no health state.
A 200 whose body has no recognisable 5-hour or weekly window shows as
unavailable usage (`rateLimitsAvailable: false`), never as a credential state.

Usage fetch outcomes also feed account health, owned by `accountHealth.ts`.
OpenAI's `unavailableCode` distinguishes missing credentials and rejected 401
logins from an expired read-only access token or a forbidden 403 usage endpoint.
The latter two do not prove a dead login. Claude timeouts likewise change no
health. See `account-routing.md` for transitions and alerts. Only the included
windows feed limit benches; OpenAI spend control and credits are display-only,
because a spend budget governs extra credits, not the included allowance.

## Ownership

`app/server/src/usageCache.ts` owns every snapshot:

- **In memory**, keyed by credential-profile id. Several tabs plus the Usage
  page share one snapshot.
- **Persisted best-effort** to `DATA_DIR/cache/usage/<profileId>.json`
  (tmp+rename, file mode `0600`, tolerant of corrupt files — the same shape as
  `DATA_DIR/cache/jira`), so a restart does not blank every card. A file whose
  recorded provider no longer matches the account is ignored. What is stored is
  the RAW provider snapshot, so it holds more than the card payload does (an
  OpenAI file includes the account email and spend-control detail); it never
  holds a token.
- Writes use `privateJsonFile.ts`, retaining compact JSON with a trailing
  newline. Parent directories are created with `0700`, without changing an
  existing directory's mode. A stale temporary file is tightened to `0600`
  before writing. Disk failures log the existing warning and leave the fetched
  snapshot available in memory.
- Deleting an account removes its entry **and** its file.

It is server-owned because the credentials are: the Claude fetch spawns a
process and must be single-flighted globally, and no browser may hold provider
tokens.

## Delivery

`usage` is a `BroadcastTopic`. Subscribing is the authoritative read, so
subscribe = instant cached snapshot, and every later refresh pushes to all
subscribers with no polling and no extra HTTP round trip. Metering surfaces and
Settings sections with agent model slots subscribe (`lib/broadcastTopics.ts`),
and so do the desktop header meters, on every route, while Settings → Appearance
→ "Show usage in the header" is on and an enabled subscription account exists.
Because the header holds the topic everywhere, subscribing alone revalidates
only by the AMBIENT rule (below); a metering surface asks for the full rule
itself when it arrives. Desktop `/sessions` also holds `usage` for its
quick-start cards and Automatic preview; the mobile Sessions inbox does not.
Navigating away releases that hold. The workflow start sheet adds `usage` to the
route's topics while open and drops it when closed. Settings slots use snapshot
arrivals to re-resolve Automatic account previews, keyed by each indicator's
profile id and `fetchedAt`. The Settings index and sections without model slots
do not subscribe.

The wire payload is `UsageIndicator` (`app/shared/usage.ts`): profile id,
provider, `short`/`long` window `{usedPct, resetsAt}`, `limitsAvailable`,
`refreshing`, `fetchedAt`. It is never the raw snapshot — account email, spend
control and credit detail stay off the card path. Disabled accounts never appear
in the indicator list and none of the cache's own triggers fetch them (an
explicit `/api/usage/*` read for a disabled account's id is still answered — the
account stays resolvable for sessions already bound to it).

`GET /api/usage/claude`, `GET /api/usage/openai` still serve the Usage page's
full detail. They read the same cache; `?refresh=1` forces a live fetch and
writes through.

## Refresh policy

Always serve the cache instantly and revalidate in the background — a fetch
never blocks a render.

|                                  | Claude | OpenAI |
| -------------------------------- | ------ | ------ |
| Fresh (serve, no revalidate)     | 5 min  | 2 min  |
| Ambient refresh after            | 12 min | 8 min  |
| Stale badge (dimmed + `⟳`) after | 15 min | 10 min |
| Min interval between fetches     | 60 s   | 20 s   |
| Hard-invalid → `—`               | 60 min | 30 min |

The **ambient** rule is what the header meters and every subscribe ask for. It
refreshes an account only when a finished run left it dirty and that run's own
refresh (below) is no longer pending — so the minute heartbeat never undercuts
the configured delay — when one of its cached windows has passed its own
`resetsAt` (the meter would otherwise sit on `—`), or when it is about to dim as
stale. An idle account therefore costs one fetch per ambient interval while a
tab is visible, not one per freshness interval, and the busy accounts are
refreshed by the turn-end trigger anyway.

The fetch half of that table lives in `usageCache.ts`; the display half
(`USAGE_STALE_MS`, `USAGE_HARD_INVALID_MS`) lives in `app/shared/usage.ts`,
because the **client derives staleness from `fetchedAt`** rather than being told
it: a snapshot ages by the clock, with nothing happening on the server to push a
new value, and an account stuck in failure backoff would otherwise keep claiming
to be fresh.

One more hard-invalid rule for both providers: once `now` passes the displayed
window's own `resetsAt`, the cached percent is known-wrong (the window rolled
over), so that row degrades to `—` rather than showing a stale number. Within a
window a stale percent is only ever a lower bound, which is what makes dimming
it safe.

### Triggers

1. **Page open** — the primary path. Render from cache; subscribing kicks an
   ambient refresh, and a metering surface (Usage page, new-session cards,
   desktop `/sessions` quick start, workflow start sheet, Settings model slots)
   sends `refreshUsage` as it arrives, on moving to another metering surface and
   on every reconnect, refreshing whatever is not fresh.
2. **Turn end** — `subscribeSessionRunCompleted` fires once per provider run:
   the run's bound credential profile is marked dirty and refreshed after a
   debounce, still respecting the min interval, but **only while a client is
   connected**. The debounce is
   `AppSettings.accountRouting.usageRefreshAfterRunMinutes` (Settings → Models,
   0–60, default 5): runs ending while one is pending share it, so a busy
   account costs one fetch per interval. A refresh the min interval, backoff or
   a running fetch blocks re-arms for the moment a fetch is allowed rather than
   being dropped. Legacy unbound sessions dirty the protected default their
   engine reopens them on: `claude-default` for Claude or `default` for pi,
   where the install has it, else nothing. This fallback is for usage only;
   account health still requires an explicit binding. With no client attached
   nothing is fetched for any provider; the account stays dirty and the next
   page open pays for the refresh. The cache itself therefore never does
   headless work (the auto-redeem sweep below is the bounded, OpenAI-only
   exception), which is also why persisting it matters.
3. **Session end** needs no trigger: a session's last turn is already a run
   completion. `setSessionIdleHook` is deliberately **not** used — it is a
   superset (host commands included) and would double-fetch.
4. **Visible heartbeat** — while a usage-subscribing surface is mounted and
   `document.visibilityState === "visible"`, the client nudges the server once a
   minute: with the full rule while a metering surface is on screen, with
   `ambient: true` while only the header meters are. It is only a hint: the
   cache no-ops while fresh. Hidden tabs stop.
5. **Manual** — the Usage page's refresh button (`?refresh=1`) bypasses
   freshness and writes through. Redeeming an OpenAI reset credit forces the
   same, since it resets a window.
6. **Auto-redeem sweep** — the ONE headless exception, OpenAI only; see
   [Reset credits](#reset-credits) below.

### Concurrency and failure

Single-flight per account. At most **one Claude subprocess at a time globally**
(the rest queue) and **two concurrent OpenAI fetches**. The Claude fetch keeps
its 20 s timeout; OpenAI gets 10 s. On failure the last good snapshot is kept,
the account stays dirty if a turn had marked it (a failed attempt learned
nothing), and it backs off 1 → 5 → 15 min, capped at 30 min. A logged-out or
mid-login Claude account can hang to its timeout, so the backoff applies to
timeouts exactly as to errors.

The global Claude gate is a deliberate trade: pressing Refresh with several
Claude accounts serializes them, so worst case is roughly N × 20 s where it used
to be parallel. One subprocess at a time is worth more than a fast refresh of a
page nobody watches per-account.

An unforced HTTP read prefers an older snapshot over an error — it only fetched
because it had nothing fresh. A **forced** read (`?refresh=1`) reports the
failure instead: it is a user pressing Refresh, and answering 200 with the
numbers already on screen would make the button look like it did nothing. The
page keeps showing its last snapshot next to the error.

## Reset credits

OpenAI grants "Full reset" credits that clear a currently-hit window early. A
credit lapses thirty days after its grant — at the grant's time-of-day in UTC,
so "expires Sep 21" typically means 04:21 that morning in Berlin — and the
backend then DROPS the row from `/wham/rate-limit-reset-credits` (there is no
`expired` status to show). `applicableCount` from `/wham/usage` is how many are
usable right now; it is 0 unless a window is actually hit.

### Redeeming

`POST /api/usage/openai/redeem-reset` `{ creditId, profileId?, force? }`.
Without `force` the server re-reads `/wham/usage` and refuses with 409 unless
`applicableCount > 0` — redeeming with nothing hit may spend the credit for
nothing. The Usage page's button is enabled whenever a credit is banked; when
nothing is hit the confirm dialog carries that warning and sends `force: true`
("Redeem anyway"). A 409 to an unforced attempt (the snapshot's "usable now" was
stale) switches the open dialog to that same warned path rather than looping.
The choice is the user's, not the button's: an unspent credit is worth exactly
nothing once it lapses.

### Expiry rendering

Expiry is banded by `resetCreditExpiryLevel` (`app/shared/usage.ts`), and the
countdown is `formatUsageReset`'s banded duration, never a rounded-up day count
(the `in 1d` that hid eight remaining hours):

| Level      | Remaining          | Row reads                                              | Tone    |
| ---------- | ------------------ | ------------------------------------------------------ | ------- |
| `ok`       | > 5 days           | `expires Oct 4 · in 13d`                               | faint   |
| `soon`     | ≤ 5 days           | `expires Sep 24, 04:21 · in 2d 22h`                    | warning |
| `imminent` | ≤ 24 h             | `expires today 04:21 · in 7h 40m · auto-redeems 22:21` | danger  |
| `pending`  | ≤ auto-redeem lead | `expires today 04:21 · in 2h · auto-redeem due`        | danger  |
| `expired`  | past               | `expired …`                                            | faint   |

Clock times are the browser's zone and locale; the raw ISO expiry rides on the
row's `title`. Spent rows the backend still lists render dimmed as
`redeemed <when>`.

### Auto-redeem

`app/server/src/openaiResetAutoRedeem.ts` spends a still-available credit on its
own once it is within the lead of expiry, applicability guard OFF: the worst
case equals letting it slip, the best case is a weekly window back at zero. The
lead is `AppSettings.accountRouting.openAiResetAutoRedeemHours` (Settings →
Models, 0–168, default `OPENAI_RESET_AUTO_REDEEM_LEAD_HOURS` = 6). Six hours
leaves the whole preceding day for a deliberate redemption and still absorbs a
server that was down for an evening. **0 turns auto-redeem off**: the sweep then
reads and redeems nothing, and the Usage page drops the `auto-redeems …` /
`auto-redeem due` hints and says a credit lapses at expiry.

In gateway client mode the lead is a shared setting, so every box of the user
with a lead above 0 runs the sweep; `settings.md` "Gateway client mode: shared
settings" says how to confine it to one box.

This is the one usage job that runs with NO client attached, and it must: the
no-headless rule exists for the Claude subprocess, while a 04:00 expiry is
exactly what a client-driven refresh never sees. Its cost is bounded:

- Sweep at boot and every 15 minutes, one invocation at a time, best-effort.
- Per enabled OpenAI account it looks at the cache and fetches only when the
  snapshot is older than the lead (so a credit granted since the last look is
  discovered — credits live thirty days), already names a due credit (a live
  re-read before the irreversible POST, in case it was spent in the ChatGPT
  app), or is counts-only (`availableCount` above the available rows it lists:
  `fetchOpenAiUsage` degrades a failed detail read that way for the page, but
  for the sweep it is no answer about expiries). The last two force the read,
  since an unforced one serves a fresh cache as is. Idle, that is one sub-second
  GET per account per lead interval.
- A failed or counts-only re-read does not stop a redemption the cache calls
  for: cached due rows are kept, because the provider refuses a spent credit for
  free, whereas an unspent one lapses.
- Every consume for an account+credit carries ONE `redeem_request_id` for the
  life of the process, so a failed POST is retried by the next sweep as the same
  request rather than a second spend; a confirmed redemption is never POSTed
  again, even if a failed follow-up refresh leaves it looking available.
- After a redemption the account is force-revalidated, so open cards see the
  reset window. Claude accounts are never touched.

The outcome is logged (`[usage] auto-redeemed …`); there is no separate journal.

## What the header shows

`HeaderUsageMeters` sits in the desktop app header between the status slot and
the theme switch, in the bar's existing height. Per shown account: the provider
icon, then initials only when the provider has several shown accounts
(`lib/accountAcronyms.ts`: "Default" → `D`, "Private account" → `PA`), then two
stacked micro bars, 5-hour above weekly. No numbers are printed: two per account
read as noise and one chosen percentage misleads. When the bars do not fit the
space right of the status slot, each account folds into a double ring (inner
5-hour, outer weekly) with the same icon and initials.

- Fill, colour thresholds, stale dimming and the pending shimmer follow the card
  rules below; a window the provider does not report draws an empty track.
- Accounts that report no plan limits (`limitsAvailable: false`) are left out;
  the Usage page explains them.
- Hovering or focusing it opens a card with every shown account's name and full
  `UsageCycleMeters` rows; clicking opens the Usage page. The button's
  accessible name spells out each account's percentages, since the bar has no
  text.
- Phones have no app header, so they have no header meters.

## What the card shows

The provider card (`common/RuntimePicker.tsx` → `common/UsageCycleMeters.tsx`,
shown by the new-session landing and the workflow start sheet) keeps the account
icon **and** name — several accounts can share one provider, so the provider
word moves into the card's label. Below it sits a fixed-height slot of two
generic cycle rows, `5h` and `wk`, each a micro meter with the number
right-aligned (`62% · 14:00`; time-of-day for the short cycle, weekday for the
long). Each provider adapter maps its own windows into those two slots, or one,
or none.

- Fill is **used**, never remaining. Length, colour and the printed number are
  redundant channels, so the meaning survives without colour.
- Colour thresholds are shared with the Usage page (`usageLevel`): green below
  70, amber 70–90, red at 90 and above.
- The slot keeps its height in every state, so a card never reflows: fresh =
  solid; stale = dimmed fill + `⟳`; nothing trustworthy = `—`, shimmering (the
  shared `Skeleton` primitive at the track's geometry) only while `refreshing`
  says a fetch is actually running — a flat track next to `—` is the honest
  other case (nothing known, nothing being done about it, e.g. an account deep
  in failure backoff). Where there is no meter the row says why rather than
  showing an empty one — `no plan limits` (a Claude login that reports no 5-hour
  or weekly limits), `sign in` (OpenAI credentials missing/expired),
  `no weekly limit` (a provider with a single window).
- Errors never reach the card: the last good value stays, marked stale. Error
  text belongs on the Usage page.
- Nothing depends on hover, and the existing snap-scroll row carries the mobile
  affordance.
- The card carries NO `aria-label`: one would replace the accessible name
  computed from its content and take the meters — the numbers and the reason
  lines — away from a screen reader. The provider word rides on the card's
  `title` and the provider icon's own label instead.
- Meters are for the PERSON reading them. The workflow start sheet shows them so
  a user can pick which account a run burns, and never passes them to the run:
  the coordinator chooses from the role sets it was given, and a usage-aware
  choice would make the same Task run differently from one hour to the next
  (`docs/agent-workflows.md`).
