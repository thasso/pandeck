# Notifications

How an alert about finished work reaches the user, on every runtime this app
has. This is a contract because the same alert is offered to several clients at
once and exactly one of them may raise it — a mistake in that choice is not an
error anywhere, just a phone that buzzes twice or never.

## What earns an alert

The server builds one payload — `{ title, body, navigatePath }` — and sends it
by every route it has (`deliverAppNotification` in `app/server/src/webPush.ts`).
What EARNS one is `docs/messaging.md`'s policy: a result the user was waiting
for (an owned turn finishing, CI concluding, a workflow reaching a merge
decision) or an agent that has STOPPED and cannot continue without them (an
approval it proposed, a question it asked). Session alerts use the same
ownership and outcome rule as the Sessions inbox. A coordinator-owned
`session_spawn` child's ordinary question, approval or completed turn does not
alert the user. A peer send refused at the hop limit is the exception below.
When a peer report wakes its parent, a successful parent turn also stays quiet
while another `responseRequested` peer reply remains outstanding; its first run
after the final expected report alerts normally. A direct human turn and a
parent failure remain their own results during orchestration, and a user-aborted
turn is not news. The Sessions inbox follows the same rule: an intermediate
parent wake creates neither an outcome revision nor a new **Done / Unread
response** state, but unread state from before that wake remains. This
distinction is structural: prompt origin and durable peer-request state decide
it, never titles or transcript text.

A blocked agent is pushed once when the block appears. The durable card and the
inbox's `needs-you` tier carry it after that. Coordinator-owned children stay
quiet here too; their parent owns the loop. A peer send refused at the
causal-chain hop limit needs the human even when its sender is
coordinator-owned: it pushes once per sender and chain, links to that sender,
and leaves a durable `needs-you` condition until a human resets the chain.
Repeated refusals of the same chain do not push again.

## A turn result waits for the session to settle

A run completing is not the session finishing. Its idle edge drains queued work
at once and runs auto-approvals whose outcomes become the next turn, so the
completion only decides WHETHER a turn earns an alert. `sessionIdleAlerts.ts`
holds that alert and decides WHEN it goes out:

- A held alert always has a timer and goes out once the session has shown no
  activity for 5 seconds. Run starts, completions and closed turns (synthetic
  host commands, which end without a provider completion, included) refresh that
  window; a missed event can delay an alert but never strand it.
- **Hard busy** always waits, with no cap: a run in flight, a delivery pass
  queued or running, an auto-approval executing. That is the chain still
  working.
- **Soft busy** waits up to `notificationBackgroundHoldMinutes` (default 10)
  after the chain's latest completion: a lane owing a turn (reminders excepted;
  a Stop hold owes nothing), an auto-approved card not yet executing, and
  awaited background work (`intent: "awaited"`, excluding work whose requester
  asked it to stop). If awaited work is still running at the cap, the alert goes
  out as **Waiting on background work** with the work's label; its wake-up turn
  later alerts on its own. Service work never holds.
- The chain carries one alert, and a failure in it is never downgraded by a
  later success. A completion that earns nothing still refreshes a held alert.
- It is dropped when some client shows the session in a window it reported as
  visible and focused (`clientPresence`, sent by the socket only when that state
  changes, against the away state every connection starts in).
- It is dropped by Stop (`holdAutomaticTurns`, even when the run had already
  completed), by an aborted run, by the session's deletion, and by a block alert
  for the same session: one wait, one alert.
- Reload and graceful shutdown flush held alerts through a lifecycle drain
  participant, bounded at 15 seconds (past the background drain's 10-second
  natural-completion grace). A chain that resumes after the restart (owed
  delivery and auto-approval outcomes are durable and delivered on boot) is
  dropped, after waiting out an executing auto-approval; the resumed turn earns
  its own alert. A chain parked on awaited background work, which does not wake
  the session after a restart, waits for that drain and then alerts, as
  **Waiting on background work** if the work is still active at the deadline. A
  settled chain alerts at once.

Block alerts are never gated: they are the reason to interrupt. CI-conclusion
alerts are skipped while the owning session is busy by the same measure
(running, delivery owed, auto-approvals pending, awaited background work); its
own settled alert reports what the agent did with the result.

## The three routes

No single route reaches every client:

| Route                               | Reaches                                 | When the app is closed |
| ----------------------------------- | --------------------------------------- | ---------------------- |
| Web Push                            | Browsers and installed Home Screen apps | Yes                    |
| APNs (`app/server/src/apns.ts`)     | The native iOS app                      | Yes                    |
| The live socket (`appNotification`) | Whatever is connected right now         | No                     |

The socket copy exists for the runtimes that can have no push subscription at
all: the native shell is a WKWebView, which implements neither `Notification`
nor `PushManager`, so the Declarative Web Push flow Settings offers cannot even
subscribe there. On macOS that is the only route the app has.

## Web Push in the browser

The server sends every subscription the same Declarative Web Push payload
(`{ web_push: 8030, notification: { title, body, navigate } }`). Where the
subscription comes from depends on the browser (`webPushBrowserSupport` in
`app/web/src/lib/webPush.ts`):

- **Safari 18.4+** offers `window.pushManager`, so subscribing needs no service
  worker and Safari can show the payload by itself. Production still installs
  the root worker, which WebKit shares with the window subscription: its `push`
  handler shows the notification, and a shown replacement suppresses Safari's
  own copy, so it appears once.
- **Chrome, Edge, Firefox and older Safari** subscribe through a service
  worker's `pushManager`. `app/web/public/push-sw.js` handles `push` by showing
  the payload's notification and `notificationclick` by routing to its
  `navigate` path. An open window is focused and handed the path as a
  `pa-open-target` message, which goes through `lib/openTarget.ts` like any
  outside open request; with no window, a new one opens on that path. A target
  on another origin opens `/` instead.

Production's caching `sw.js` imports `push-sw.js`. The dev server registers
`push-sw.js` alone, since a caching worker would serve stale modules under Vite.
Either way the worker is registered when the Notifications settings page checks
support, so a browser that never opens it never gets a dev worker. Push needs a
secure context: HTTPS, or `localhost`.

A subscription stores the origin its notifications navigate within: the page
that subscribed, not the API that stored it. The page states it in the subscribe
body (`origin`), because the request's `Origin` cannot always say it:
`VITE_SERVER_PROXY` rewrites that header to the API's own. The claim is
validated like any stored origin (HTTPS, or HTTP on loopback) and refused when
invalid. Trusting it is safe because it only aims the caller's own
token-authenticated subscription, and the push worker refuses any target outside
its own origin. A client that sends none falls back to the admitted browser
`Origin`, then to the request's public base URL (`subscriptionOrigin` and
`webPushInstallationOrigin` in `app/server/src/webPushHttp.ts`). The worker also
refuses a same-origin path starting `//`, which would resolve to another host
once handed on as a path.

Every Web Push is signed with a VAPID contact (`webPushSubject` in
`webPush.ts`): the deployment's `publicBaseUrl` origin when it is `https` on a
public-looking hostname, otherwise the project's URL. Push services judge the
contact, not only its format: Apple's answered `403 BadJwtToken` to the old
`mailto:web-push@localhost` default, which Mozilla's accepted, so Safari and
Home Screen apps received nothing while Firefox worked. `web-push` refuses an
`http:` contact outright, which would fail every push.

## Private push state

`webPushStore.ts` persists VAPID keys and subscriptions under
`DATA_DIR/web-push`; `apnsStore.ts` persists device registrations under
`DATA_DIR/apns`. Both use `privateJsonFile.ts` for atomic JSON writes,
tightening their immediate directory to `0700` before writing a `0600` temporary
file and renaming it. Validation and read-error behavior stay in the stores. The
APNs credential is read-only, including when configured outside `DATA_DIR`, and
the writer never changes its contents or permissions.

## Who acts on the socket copy

The server broadcasts `appNotification` to every connected client and does not
decide — only the client knows what it is capable of.
`shouldRaiseAppNotification` (`app/web/src/lib/apnsPush.ts`) is the single
answer:

- **A browser** ignores it. It has its own Web Push subscription for the same
  alert and would otherwise notify twice.
- **The macOS shell** always raises it. It has no push route.
- **The iOS shell** raises it until its APNs registration takes, then goes
  quiet. Once Apple is delivering, raising the socket copy too is what makes
  every finished turn buzz twice.

Duplicates across several open windows are collapsed by the shell rather than by
electing a window in the page, which would have to survive that window closing
mid-alert.

## Where a tap goes

`navigatePath` is app-relative and every route carries it, so a tap lands in the
same place however the alert arrived. Web Push navigates to it directly; the
shell hands it to `openurl::open_target`, which addresses one window and leaves
the string opaque — the page resolves it (`app/web/src/lib/openTarget.ts`),
because teaching the shell the route table would mean rebuilding the shell
whenever a route moved.

The shell parks the newest target for the addressed window before emitting an
`assistant://open-url` wake-up. The page registers its listener before the first
`take_pending_open_url` drain, then serializes drains for later wake-ups. The
command returns `{ target: string | null }` without clearing the slot. After
navigation the page calls it again with `acknowledgedTarget`; only a matching
parked target is cleared, so a newer tap survives an older acknowledgement.
Events with no listener and replies arriving after teardown leave the target
parked for the next page. A tap before any window exists waits for the first
page. Acknowledged navigation is not repeated on reload.

The web client also accepts older installed shells' string-or-null replies.
Those shells do not park live taps, so only for that reply shape does an empty
drain fall back to the event's target. Deploy the web before installing the new
shell. The router fixes work with existing shells; retained delivery across
reload and teardown needs a rebuilt shell.

A session target remains the requested route while disconnected and until its
snapshot arrives. The cached session list may omit it; that is not a reason to
switch back to the previously viewed chat.

On iOS the target travels under one key, `paTarget`, in both a local
notification's `userInfo` and at the top level of the APNs payload beside `aps`
(`userInfo` for a remote notification IS the whole JSON body). The shell reads
it one way for both. **Renaming it means changing `app/shell/src/usernotify.rs`
and `app/server/src/apns.ts` together**; a mismatch shows up as a tap that opens
the app and loses the session.

## Personal Assistant unread

The singleton stays hidden from ordinary session lists. Its unread dot uses the
ordinary session-list projection, including the live harness timestamps and the
archive/settlement rules. A small `permanentAssistantUnread` socket message
carries that boolean to every connected client on connect and when it changes on
session-list invalidation, including one-row updates. Connect sends the hub's
same cached value, so a slow initial read cannot overwrite a newer push. It is
singleton metadata, not a domain collection or a second definition of unread.

Both the assistant navigation slot and the right-panel tab use `UnreadDot`. The
nav marker is an absolute overlay, adds no width or count, and travels with the
icon into desktop and mobile overflow. The browser hides both dots while
`/assistant` or the visible Personal Assistant panel is on screen. Opening the
Assistant arms the same server read dwell as opening any ordinary session; live
content uses the existing viewer read marks. Leaving `/assistant` releases its
PA view. A hidden PA panel keeps its independent connection and transcript
mounted, but releases its server view so an unseen tab cannot keep reading
incoming content. Revealing it reopens that view with the retained timeline
range as a cache descriptor, preserving loaded history and row state.

A successful Slack-sourced queue turn is acknowledged only after its answer
reaches Slack. Delivery failure leaves it unread. The acknowledgement advances
the ordinary read marker through that turn's completion boundary only if there
was no older unread content, no additional prompt during the turn, and the
singleton binding is still the same. The read marker is monotone and stops at
the answered turn's boundary, so later content stays unread. Delivery is
fire-and-forget and never holds up PA intake; each Slack HTTP request has a
10-second timeout. Only read acknowledgements follow earlier delivery
completion, so out-of-order Slack responses cannot strand an already-delivered
boundary. An older unread item remains unless the user read it meanwhile. Web
turns and other unseen content are never acknowledged by this Slack exception.
While a Slack answer is still running or awaiting delivery it can be unread;
successful delivery clears only its own boundary.

## Setting up APNs

Without a credential the server simply never pushes, and the iOS app falls back
to raising alerts over the live socket while it runs. To turn it on:

1. The App ID must exist with Push Notifications enabled. Building the shell for
   a DEVICE does this for you: `build.rs` puts `aps-environment` in the
   entitlements, so Xcode's automatic signing registers the App ID and issues a
   profile carrying that entitlement. The App ID is the shell's bundle id (this
   document uses `com.example.personal-assistant`) under the development team
   you sign the shell with (`docs/reference/native-shell.md`). To check, look
   for `aps-environment` in
   `~/Library/Developer/Xcode/UserData/Provisioning Profiles/*.mobileprovision`.
2. In that same team's developer portal, create a **Key** with the Apple Push
   Notification service enabled and download the `.p8`. It can only be
   downloaded once. Note its **Key ID**.

   The portal offers two scopes, and both work — but the server has to be told
   which, since a key signed the wrong way is rejected as `InvalidProviderToken`
   and nothing more specific. **Team Scoped (All Topics)** is `keyScope: "team"`
   below (also the default when the field is absent) and can push to every app
   in the team. **Topic Specific**, bound to the bundle id, is
   `keyScope: "topic"` and additionally names that topic in the token's `sub`
   claim. Prefer topic-specific in a shared organization account: it is the same
   amount of setup, and a leaked key then reaches this app instead of all of
   them.

3. Give the server the key as JSON, mode `0600`. It reads
   `$DATA_DIR/apns/credential.json` by default, or whatever
   `APNS_CREDENTIAL_FILE` points at — the nixos module's `apnsCredentialFile`
   sets that, so the key can be a sops-nix secret rather than a file copied onto
   the host by hand. Either way the shape is the same:

   ```json
   {
     "keyId": "SEE_AUTHKEY_FILENAME",
     "teamId": "A1B2C3D4E5",
     "bundleId": "com.example.personal-assistant",
     "keyScope": "topic",
     "privateKey": "-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----\n"
   }
   ```

   `privateKey` is the PEM **contents** of the `.p8`, not a path to it — the JWK
   the portal also offers is rejected. `keyId` is the 10-character id in the
   `AuthKey_<keyId>.p8` filename, NOT a value to invent; a wrong one is refused
   as `InvalidProviderToken` like every other credential mistake. Building the
   file with `jq` gets the PEM's newlines escaped correctly:

   ```bash
   jq -n --rawfile key AuthKey_KEYID12345.p8 \
     '{keyId:"KEYID12345", teamId:"A1B2C3D4E5",
       bundleId:"com.example.personal-assistant", keyScope:"topic", privateKey:$key}'
   ```

4. Check it with `pnpm run check:apns`, which reads the credential exactly as
   the server does and then asks Apple, so it works before any device has
   registered. It pushes to a device token that belongs to nobody — Apple
   authenticates first, so `400 BadDeviceToken` is the PASS. A key the portal
   restricted to one environment answers `403 BadEnvironmentKeyInToken` from the
   other host, which is expected and does not fail the check unless the app's
   device tokens live there.

A malformed file is treated as "push is not configured" rather than failing the
server — a mistyped key must not take the server down — so `check:apns` and
Settings → Notifications are how you find out, not the exit code.

None of this gates a merge or a deploy, and it needs no restart: the credential
is read per notification, so adding it later takes effect on the next one.

The device half needs nothing from the user: the iOS app asks for the
notification permission at launch, registers for push, and hands its token to
`POST /api/apns/device` on every page load (`useApnsRegistration`). Apple
reissues a token on reinstall or a restored backup, which is why it is
re-registered every time rather than once; the server retires a token Apple
reports as `BadDeviceToken`/`Unregistered`.

### Development and production are different hosts

A device token is valid against exactly one of `api.sandbox.push.apple.com` and
`api.push.apple.com`, following the `aps-environment` the app was signed with,
and sending it to the wrong one is rejected as nothing more helpful than
`BadDeviceToken`. So the app reports its own environment rather than the server
guessing: `build.rs` bakes it in, `push_registration` returns it, and it is
stored with the token. A locally installed or ad-hoc build is `development`; set
`APNS_ENVIRONMENT=production` when building for TestFlight or the App Store.

### Verifying it

Settings → Notifications shows the three facts that have to line up (the iOS
permission, a device token, a server key) and its button sends a real push
through `POST /api/apns/test`, reporting Apple's answer. That indirection
matters: a locally raised banner proves the permission and nothing about Apple,
and Apple reports a rejection to the SERVER and never to the device.
