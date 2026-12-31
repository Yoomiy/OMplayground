# Device clock audit (2026-12-23)

## Authentication

Run `cd apps/web && npm test -- src/lib/authClock.test.ts src/lib/startupRead.test.ts src/lib/serverClock.test.ts src/lib/sharedDeadlines.test.ts src/lib/recessClock.test.ts`.
The Auth tests document the installed SDK's behavior with independent server and
device clocks. The tests compare stock and corrected SDK behavior on two consecutive RPCs
with simulated HTTP. Separate storage fixtures exercise recovery and the SDK's
background refresh timer.

Before the adapter the web singleton used default Auth settings.
In auth-js 2.103.3, session reads, restoration and periodic refresh compare
absolute expiry against Date.now(). A slow device can keep sending an expired
token. A fast device can refresh even a newly issued token on every read.
Disabling periodic refresh alone leaves the session-read behavior in place.
An authenticated recess snapshot cannot bootstrap recovery if the token has
already expired. Test cold start from storage as well as active sessions.

Account for both automatic RPC authorization and explicit session reads
(e.g. Voxel, classroom, game launches and telemetry). Coordinate with the
existing solo save refresh in `game/SoloGameContainer.tsx`. Verify refresh
rotation across tabs, sign-out during refresh, sleep, offline recovery and
clock correction. Never replay arbitrary writes on ambiguous failure.

## Shared deadlines

A timezone change alone does not change Unix time. The application does not
change the system clock or ask users to change their settings.

| Area | Clock behavior |
| --- | --- |
| ChallengeDock and challengeNotifications | Compare invitation expiration against shared time. |
| sessionPresence, useMyPausedGames and VoxelSessionContainer | Compare presence deadlines to shared time. Re-arm paused game timers after a significant correction. |
| ChessBoard | Subtract the server tick from shared time. Until synchronized, count down from the last received balance using elapsed time. The server adjudicates timeouts. |
| ClassroomPresentationPublisher | The expiry fields belong to a local IndexedDB material cache. Keep its existing device time reference to avoid invalidating stored materials. |
| recessAccess and usePlaygroundAccess | Use shared time for the snapshot and legacy schedule paths. Keep school windows in Asia/Jerusalem. |
| Rocket and Wobble | Use performance.now() for reconnect windows and startup durations. |
| Solo save retries | Relative timers already handle constant offsets. |
| Telemetry | Retain the client timestamp and include estimatedServerMs in context when device time differs by at least 30 seconds. |

## Independent browser check

Chromium loaded the installed Supabase JS browser bundle with default options
against disposable GoTrue v2.188.1 and Postgres. Three isolated pages changed
only Date.now() by 0 or ±2 hours. All signed up and passed GET /user after
2 seconds. At 111 seconds the slow page still returned the original 105-second
token from getSession(), six seconds expired, with zero refresh requests.
GoTrue rejected it with 403. The other pages returned 200. The fast page
already refreshed at the first read. The short lifetime caused frequent
refreshes even on the control page, so use the one-hour fixture for frequency
comparisons. This probe covered Auth directly, not PostgREST or the full UI.

## Shared time rollout

Deploy the game server first, then the web app. GET /health keeps its original
fields and adds serverNowMs with Cache-Control: no-store. Verify the field is
a current Unix timestamp in milliseconds. No new database migration is needed
for this stage. The previous recess RPC migration remains useful.

The web app starts a credential-free sample in parallel with startup. It uses
VITE_GAME_SERVER_URL in production and the Vite proxy during development.
The clock also receives timestamps from existing access snapshots. It estimates
one-way transit as half the round trip. This is an approximation, particularly
when the RPC spends time refreshing auth or doing database work. The estimate
is for client scheduling only. Keep authorization decisions on the server.

serverClock.now() returns undefined until the first valid sample. Recess uses
device time only when neither source has provided a sample. After a failed
resync, the clock keeps its last anchor, which can be stale after suspension.
For authentication, authNow() rejects the anchor whenever wall and monotonic
elapsed time diverge by more than five seconds. Auth falls back to device time
until a new sample arrives. The rapid refresh estimate has the same safeguard.
A further discontinuity can trigger another check after a failed wake request.
The UI keeps its previous deadline estimate. A manual wall adjustment and a
suspended monotonic clock cannot reliably be distinguished offline.
The SDK initializes independently. Storage reads are synchronous even during
bootstrap or wake. A normal SDK refresh can still hold the browser lock.
The five-second lock timeout measures a contender's wait to acquire it.

After two TOKEN_REFRESHED events for the same user within ten seconds, a
fast device without a clock sample estimates token issuance from expires_at
minus expires_in. This estimate follows performance.now() and applies only to
the matching access token. It never rejects a refresh or changes storage.
Events before listener registration, widely spaced refreshes and traffic in
other tabs make this a heuristic, not a hard cap.

If PostgREST rejects the profile, admin, invitation list or access read with JWT expired,
the caller can wait for the existing background check outside the auth lock.
It asks the SDK for the current session and retries once for the same user.
No sample means normal error handling. Never use this helper for writes.
See [clock and session traces](diagnostics-coverage.md#did-a-child-recover-from-an-expired-token-at-startup).

## Time sharing between tabs

Tabs on the same origin and browser storage partition use a BroadcastChannel
scoped to the health URL. Every tab still fetches its own sample. A tab without
a fresh estimate requests time in parallel. A usable reply informs subsequent
session reads while the request continues. When that request fails quickly,
the clock allows up to 150 ms from request start for a reply. A later sample
can help subsequent operations but cannot undo an earlier request.

Only direct health or database samples are shared. A message contains timing
values only. No tokens, account IDs or persistent offsets are shared by this
channel. Each receiver preserves sample age using performance.timeOrigin and
performance.now(). A fresh local estimate wins over messages. The tab's own
direct response replaces provisional peer time.

Ignore samples older than five minutes, inconsistent with wall-clock elapsed
time by over five seconds, or implying an offset over seven days. The last
bound applies only to peer estimates. When channels are unavailable or no
tab has a usable sample, independent synchronization still works. Simultaneous
outages can still leave a tab using the device clock. No extra polling.

In Chromium with a synthetic one-hour session and ±2 h clock offsets, make
one tab return HTTP 503 for /health and delay another response by 500 ms.
Both should read about an hour remaining while a healthy tab is open.
Check the [clock evidence](diagnostics-coverage.md#clock-evidence) separately
for fallback and handoff.

## Authentication adapter

The web client uses the Supabase auth.storage option. On a skew of at least
30 seconds, the adapter translates JWT exp into a device-relative expires_at
on reads. A server expiry 45 minutes from now remains 45 minutes from the
device clock. On writes the adapter restores the original exp, including
when SDK operations persist an in-memory session. The token itself never
changes. Parsed claims are scheduling hints only. Server verification is
unchanged. No authentication patch or global Date override is required.

Consumers of getSession() and auth events must not treat expires_at as an
authoritative timestamp. It can be translated or original depending on whether
the session came from storage or a token response. Recheck this behavior
when upgrading auth-js. The adapter cannot correct new SDK paths that read
the token directly. Existing solo save recovery stays in place.

Storage-disabled browsers use a per-page memory store. Unknown storage
formats pass through unchanged. When direct and peer time sources are unavailable at
startup, the SDK uses device time and skew may still affect refreshes.

Look for "Server clock skew" (device minus server, rounded to minutes, absolute
difference at least one minute), "Server clock unavailable" and "Server clock
restored". These events use the ordinary best-effort telemetry queue. Missing
events cannot establish that synchronization succeeded.

## Earlier browser verification with blocking storage adapter

Chromium used the web singleton bundled with the unpatched SDK. A simulated
health response arrived after 100 ms. Local GoTrue v2.188.1 issued real
150-second tokens. With offsets of 0, ±2 and ±24 hours in Tokyo and New York
timezones, each second tab opened without an immediate refresh. After 156
seconds the active control and fast pairs each made five background refreshes.
The two slow sessions were restored from saved browser storage in fresh
contexts. Each pair of tabs shared one refresh. All ten /user requests returned
200 and persisted expiry matched JWT exp. Correcting the clock and signing out
across tabs also succeeded. These short lifetimes exercise refresh thresholds
and do not predict production request rates. This test did not simulate a real
laptop sleep or use production services.

## Nonblocking startup verification (2026-12-24)

Chromium loaded the web singleton and AuthProvider against disposable GoTrue
v2.188.1. Two tabs opened a saved valid session simultaneously with health
deliberately stalled. After ten additional getSession calls per tab the health
request was still pending and navigator.locks.query showed no held locks.
Offsets 0, -2 and -24 hours needed zero refreshes. Each fast pair (+2 or +24
hours) made two refreshes total. Signing out propagated to the second tab.
The separate startupRead.test.ts uses the installed SDK with simulated HTTP
to exercise expired tokens and concurrent reads. Neither check measures
production gameplay or latency.
