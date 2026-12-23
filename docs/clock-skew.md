# Device clock audit (2026-12-23)

## Authentication

Run `cd apps/web && npm test -- src/lib/authClock.test.ts src/lib/recessClock.test.ts`.
The Auth tests document the installed SDK's behavior with independent server and
device clocks. They use the real SDK request path, a simulated HTTP service and
no background refresh, isolating what happens on two consecutive RPCs.
They deliberately describe the baseline. Add separate application tests requiring
successful requests and bounded refresh counts when introducing the fix.

The web singleton in `lib/supabase.ts` uses default Auth settings.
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

## Other web clock consumers

| Area | Effect to test |
| --- | --- |
| ChallengeDock and challengeNotifications | A slow clock retains expired invitations. A fast clock hides live ones. |
| sessionPresence, useMyPausedGames and VoxelSessionContainer | Server deadlines control displayed player lists and projection recovery. Fast clocks can clear presence or trigger immediate recovery. |
| ChessBoard | The 100 ms tick subtracts server lastTickAt from device time. A fast device can send a premature timeout check and a slow one can inflate the displayed time. Verify server adjudication independently. |
| ClassroomPresentationPublisher | Published media expiry originates on the sender. Check receiver validation and cross-device skew before changing the protocol. |
| recessAccess and usePlaygroundAccess | Keep the existing monotonic school clock. Verify serverNowMs is present in production since legacy responses fall back to device time. |
| Rocket and Wobble reconnect windows, local cache ages and throttles | Constant offsets cancel for local elapsed time. Test clock jumps separately. |
| Telemetry | Preserve receipt time and distinguish client timestamps from trusted server time. |

These are code inspection findings. They do not establish that each symptom
occurred in production. A timezone change alone does not change Unix time.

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
Do not assume freshness for token refresh solely because now() has a value.
The SDK still initializes independently and uses device time internally.

Look for "Server clock skew" (device minus server, rounded to minutes, absolute
difference at least one minute), "Server clock unavailable" and "Server clock
restored". These events use the ordinary best-effort telemetry queue. Missing
events cannot establish that synchronization succeeded.
