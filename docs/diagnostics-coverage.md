# Diagnostics coverage

This inventory describes the code in this checkout. Confirm which builds are deployed before applying it to production. Use the [troubleshooting guide](production-troubleshooting.md) for incident triage and [logging guidelines](LOGGING.md) when adding events.

## Implemented evidence and limits

| Flow | What we can establish | What remains uncertain |
| --- | --- | --- |
| Clock sync and auth correction | [Clock evidence](#clock-evidence) records health results, rapid refresh protection, startup read recovery and session lookup failures | No complete sync denominator, adapter activation count or per-tab refresh outcome |
| Sign-in and refresh | Supabase Auth requests, [session lookup errors](../apps/web/src/hooks/useAuth.tsx), expired JWT save retries and their outcomes, expiry flags on social recovery | [Password retries](../apps/web/src/lib/password.ts) can produce multiple requests per sign-in. No common ID links sign-in to the eventual access decision or abandonment. |
| Board multiplayer | [JOIN_ROOM acknowledgement](../apps/game-server/src/index.ts) duration and result, [client failures](../apps/web/src/game/GameSessionContainer.tsx), socket lifecycle and [first board commit](../apps/web/src/utils/flowDiagnostics.ts) paired with admission | A React commit cannot prove visibility or input. Joining again can reflect reconnection. |
| Game voice | Token outcome, [voice transitions](../apps/web/src/game/voiceDiagnostics.ts) and LiveKit events | An issued token does not establish that a participant heard audio. |
| Direct messages | [Inbox operation](../apps/web/src/lib/directMessages.ts) transport errors, RPC errors, invalid responses and recovery of list, current thread or same send request | No reliable end-to-end duration or link from a failed send to recipient display after retry. Keep message contents out of diagnostics. |
| Challenges | [Operation failures](../apps/web/src/lib/challengeApi.ts), [list recovery and same-challenge entry retries](../apps/web/src/components/ChallengeDock.tsx) | A successful challenge response does not establish a successful room join. A failed refresh can affect several challenges. |
| Voxel | [Dedicated service events](../apps/voxel-server/src/service-events.ts) distinguish admission, worker readiness, checkpoint and lease failures. [Input recovery](../games/voxel/src/client/runtime.ts) reports RECOVERED. | A worker or input recovery cannot prove a world resumed on screen. This runtime uses a separate reporting path. |
| Rocket and Wobble | Parent attempt, config, frame origin, startup milestones, failure stage, launch response ID when present, first game state, observed exits and automatic backup link via `fallbackOf` | Cross-origin resource errors and exits that never reach telemetry |
| Solo launch | Attempt starts, save and module timing, manual retry lineage, delays, exits and [mode-specific milestones](solo-game-integration.md#startup-and-saved-progress) | Actual first interaction, early route failures and games that expose only document load |
| Solo saves | Rejected writes in Supabase, local unsaved warning, queued write and delete recovery, replacement credentials and unconfirmed writes | Whether the latest pending snapshot was durably restored after recovery |
| Web assets | Recognized React boundary and unhandled chunk errors carry available filenames. First visible same-origin frame resource error on selected file types can include HTTP status. | Caught errors can follow other paths. A changed entry alone cannot identify why a download failed. |
| Classroom | [Token, RTC connection and error events](../apps/web/src/pages/ClassroomPage.tsx), participant events, timed reconnect outcomes, presentation delivery result and publish failures | Whether each participant saw or heard the track after reconnect |
| Drawing | Delayed acknowledgement, subsequent completion or disconnect, revision checks | User-visible duration when the browser stops reporting |
| Feedback | Optional [local timeline](#feedback-timeline) including launch attempts, retries, classroom state and network changes | Activity before sign-in, a reload, a different tab or the retained window |
| Telemetry delivery | [Client and server timing, retry IDs and delivery counters](LOGGING.md#interpreting-browser-delivery) | Clock skew, unacknowledged beacons, terminal losses and failures before the app starts |

## Feedback timeline

The [feedback history](../apps/web/src/utils/feedbackHistory.ts) retains the latest 50 selected events from the last ten minutes of the signed-in tab. It lives in memory and resets on sign-out, account change or reload. Refreshing credentials for the same account keeps the history. A browser can record events even if Railway is unreachable. Feedback submission still needs Supabase.

The existing logs checkbox controls both console logs and the timeline. When enabled, the report insert can include a versioned `diagnostics` object capped at 15 KiB of compact JSON. The timeline uses fixed event names, coarse pages, registered game keys, safe asset basenames, status codes and attempt or service request IDs. Do not pass raw messages, URLs, tokens, account IDs, save data, room codes or telemetry payloads. Existing browser details, screenshots and console logs are separate from this allowlist.

Apply the [nullable column migration](../supabase/migrations/20261217204600_feedback_diagnostics.sql) before deploying the web app. No new grants or changes to the list RPC are required. Existing feedback readers (admins and teachers) can inspect the timeline. The viewer queries the column for one report on expansion. Unchecked and older reports have no timeline. If the API explicitly rejects the missing column, submission retries once without it. An ambiguous network failure does not trigger another insert.

## Pending production validation

Submit a test report with logs enabled and another with logs disabled. Check both in the viewer, including switching accounts in a shared tab. Follow the [rollout checks](deployment-checks.md#manual-rollout-checks) during busy use. Check both successful and failed paths. Compare like releases and network conditions. Report missing outcomes separately. A timeout followed by a successful backup can describe one interrupted launch. Use `fallbackOf` for an automatic backup and `retryOf` for a manual solo retry. Without a link, label associations as inferred.

## Reading recovery events

Group by operation and `attemptId`. A first failure opens a recovery attempt. Repeated failures share it. A successful retry emits `RECOVERED`, and other possible outcomes are `FAILED`, `CANCELLED` and `UNCONFIRMED`. Missing outcomes remain unresolved. Ordinary successful social operations produce no recovery events. Local matching keys such as message request IDs stay out of these events.

For `session_refresh`, waiting or receiving replacement credentials is intermediate. Recovery requires the protected save operation to succeed. A newer snapshot can supersede the original. A write without a returned row is unconfirmed. These events cover save-related expiry, not all auth refreshes. A classroom reconnect measures RTC connection state only.

## Stage 4 measurement plan

Use the following rules for the first post-rollout comparison. Choose comparable busy periods, record the active deployments and include follow-up time for retries that cross the window boundary.

1. **Embedded games.** Start with distinct startup attempt IDs. Collapse a linked automatic backup into its original launch. Keep manual retries separate. Count live, failed, explicitly exited and unresolved launches separately. Measure time to first state from the original start, including fallback time. Report backup successes over observed backup starts. Flag orphan results when the start is missing.
   For Wobble, an admission rejection before first state is a startup failure.
   Older bundles only logged some denials as operation failures. The analyzer
   uses join-stage NOT_IN_ROSTER and SESSION_COMPLETED as fallback failures
   when the attempt has no explicit result. Check CANNOT_START separately
   against countdown, next round and race events for the same session. A
   rejection after readiness does not establish that a race failed to start.
   In `wobbleReconnects`, count interrupted, recovered and failed connection
   events separately. `after20s` is the subset of recovered events with
   `reconnectMs` at least 20,000. Match attempt IDs to investigate individual
   outages. A recovered connection does not establish race participation.
2. **Solo games.** Count distinct `SOLO_STARTUP_STARTED` attempts by game and mode. Match outcomes by attempt ID. A delay can precede success. Exclude resume-choice time from download latency.
   For boards, match `BOARD_STARTUP_STARTED` to rendered, load failure or exit. Compare `admittedMs` and `renderedMs` from the same start. Either milestone can arrive first.
3. **Other flows.** Count distinct affected accounts when identified and report anonymous events separately. Compare operation errors with matching server outcomes where possible. Keep social refresh errors separate from user actions, token issuance separate from admission, and persistence separate from render or playback.
4. **Delivery quality.** Split by destination, deduplicate event IDs, inspect rate limiting, drops and clock skew. Compare raw counts alongside coverage. A decline in delivered errors alone cannot demonstrate improvement.

### Clock evidence

For the [clock implementation](clock-skew.md), filter raw Railway JSONL for
`source === "client"` and `context.appArea === "clock"` on the receiving
service. Check the web build and time window first. These messages describe
transitions in a page, so the same child can produce several.

| Message | Meaning |
| --- | --- |
| `Server clock skew` | Device time differs by at least one minute. `context.offsetMinutes` is rounded device time minus estimated server time. |
| `Server clock unavailable` | A health sample failed or was unusable. A previous sample may still exist. |
| `Server clock peer` | The tab switched to a peer estimate. Its own request can still succeed. |
| `Server clock peerFallback` | The health request failed or was unusable while a fresh peer estimate was available. |
| `Server clock direct` | A direct health or database sample replaced peer time. This may be a normal startup handoff. |
| `Server clock restored` | A usable sample followed unavailability, or skew dropped below one minute. This does not confirm a successful authentication refresh. |

At 30 seconds of skew the adapter can already translate expiry on reads and
other delivered events can include `context.estimatedServerMs`. The standalone
skew warning has a higher threshold. Keep `clientTimestamp` and server
`receivedAt` distinct. The report's clock-or-delivery gap includes delayed
uploads, so it cannot count corrected devices. Supabase Auth requests can
show refresh responses but cannot establish which tab used a corrected
expiry or whether the next protected operation succeeded.

#### Did a child recover from an expired token at startup?

Auth storage reads synchronously using the best available sample or device time.
On a health result, `clockDiscontinuous=true` means the previous clock diverged
from wall elapsed time and remains unsuitable for auth. Check subsequent
health results and Supabase calls for recovery. Event counts can include
multiple checks per device. The report retains wait counts for older bundles only. A pending health request
can overlap auth without delaying it. SDK token refresh can still hold the lock.

- `AUTH_CLOCK_GUARD` counts activations of the in-memory expiry estimate for
  one token after two successful refresh events for the same user within ten
  seconds with an apparently fast clock and no sample. Tabs can observe the
  same refresh. Compare refresh volume in Supabase logs.
- `AUTH_STARTUP_READ` covers profile, admin, invitation list and access reads rejected with
  PGRST303 JWT expired. Only these reads can wait for an existing sample outside
  auth. Outcomes are `noClock` (no sample), `noSession` (missing, changed or
  failed session), `failed` (exception or repeat failure), and `recovered`
  (one successful retry). Check `operation` and verify access and game readiness
  separately. A successful query can still return a closed recess.
- These events are technical diagnostics. They never create kid activity.

Filter delivered browser rows by `context.event`. Include both clock and auth
areas, including anonymous records. The local report summarizes these events
in its `clock` JSON section and the readable output.

1. Find `AUTH_LOOKUP_FAILED` with `reason=lockStolen`. Check `lookupMs`,
   `hasSession`, browser visibility and online status. The event covers the
   initial AuthProvider lookup. Other SDK operations can acquire the same lock.
2. Match `clockAttempt` to `CLOCK_HEALTH_RESULT.clockAttempt` when present.
   Inspect `trigger`, `elapsedMs`, `httpStatus`, `clockSource`
   and `sampleAgeMs`. Outcomes include ok, superseded by a newer direct sample,
   timeout, aborted, HTTP failure, network failure, invalid JSON and unusable
   timestamp. A peer can release a reader before HTTP completes. Network errors
   may include CORS failures. Use `requestId` for Railway HTTP logs only when
   the browser received a response exposing that header.
3. Match `lookupId` to `AUTH_SESSION_OBSERVED_AFTER_FAILURE`. Inspect `authEvent`
   and elapsed time. This could be a later manual login. Verify a separate game
   readiness event or successful protected request before claiming recovery.
   Missing events can reflect navigation or dropped telemetry.

The report counts delivered events across the supplied files, including
separate counts of failures and later observations. It cannot calculate an
automatic retry success rate. Filter by deployment before comparing windows.

The delivery section of the local report counts transitions into peer time,
health failures covered by peer time, and switches back to direct time per
destination. JSON keys under each service are `clockPeer`, `clockPeerFallback`
and `clockDirectAfterPeer`. These counters can overlap. A delayed peer after
a failed request may produce an unavailable event followed by peer adoption.
Do not infer affected children, authentication outcomes or ratios of successful
requests from these counts.
Revisit these limits using the [monitoring review](LOGGING.md#monitoring-review)
when changing the implementation.

### Running the local report

Run the [analysis script](../scripts/diagnostics-report.mjs) from the repository root with one or more Railway JSONL exports. Keep the raw exports outside the repository. The script reads local files in memory. In a terminal it shows a color summary sized to the window. Narrow windows use stacked rows. Use `--no-color` or set `NO_COLOR` for plain text. Piped or redirected output defaults to Markdown. Use `-H` to keep the readable layout when piping, `--json` for compact aggregates, or `-h` for help.

```sh
node scripts/diagnostics-report.mjs -H --width 80 /path/to/game-server.jsonl
node scripts/diagnostics-report.mjs --json /path/to/game-server.jsonl
node scripts/diagnostics-report.mjs /path/to/game-server.jsonl /path/to/classroom-server.jsonl > /tmp/diagnostics.md
node scripts/diagnostics-report.test.mjs
```

Check deployment revisions, date boundaries and export limits first. Split capped exports into shorter windows. Include retry follow-up time. The report counts all supplied starts, including starts during follow-up. It deduplicates client event IDs per service. Avoid overlapping exports for old clients without IDs. Timing uses browser milestones and, for linked backups, original and final client timestamps. Unknown builds remain separate. Delays exceeding 30 seconds in either direction warrant inspection for clock skew or late delivery.

Recovery rows only appear when the browser reported a recovery episode. A missing row cannot establish reliability. Inspect server logs separately to check admission and investigate anomalies. Defer extra success logging on high-volume social operations, durable client queues and a dashboard until the evidence warrants them.

Update the table when instrumentation changes. Verify fields through ingestion and record production observations separately from the code contract.


## Home update checks

Filter browser telemetry for `HOME_UPDATE`. The report's `updates` counts
current builds, failed checks, offers, dismissals and accepted reloads.
Acceptance records intent. Use the next app asset to verify a completed
update. Navigation, offline returns, prior dismissal and telemetry loss
can leave checks unobserved. These events never extend kid play time.

## Game voice

Filter browser events by `GAME_VOICE` and `mode` (room or spatial). The
diagnostics report groups these under `gameVoice`. Compare connected,
reconnecting, recovered, unavailable, blocked and micFailed per session.
A single outage can cause multiple transitions. Recovered means LiveKit
connected again. Test listening and speaking separately. These technical
events never count as game time. Classroom recovery has its own tracker.

Match voice transitions and mic restoration by `recoveryId`. Compare
`reconnectMs`, `backgroundAtStart` and `background` for each recovery.
`recoveryPath` separates SDK recovery (`sdk`), a new admission
(`freshToken`) and retries before the first successful join (`initialRetry`).
`admissionAttempts` counts application requests since interruption. LiveKit
handles its internal retries independently. The report shows recovery paths,
background recoveries, multiple admission attempts and maximum duration.

For `micRestore`, `retained` means the app still reports an active mic.
`background` and `listenOnly` indicate skipped capture. `off` means no
restore was requested. Match `pending` to a later `micRestore` outcome of
`restored`, `cancelled` or `failed`. A missing follow-up is unresolved.
`micFailed` may describe the same failed capture. Successful publication
cannot establish that another person heard the audio.

## Board and Rocket interruptions

- In game-server logs, pair `CHESS_CLOCK` transitions by session. The active
  side's `remainingMs` at `auto_pause` or `manual_pause` should match the
  next `resume`. Auto pause records the in-memory freeze before persistence.
  Check `SOCKET_DISCONNECT_LEAVE_FAILED` and pause/resume acknowledgements
  for write failures. A resume from an older save may lack a matching pause.
- `boardReconnects` counts `BOARD_RECONNECT` events after admission.
  Recovery requires a successful JOIN_ROOM acknowledgement. Automatic
  recovery gets six Socket.IO attempts. Initial entry gets two retries.
  Delays vary with network timeouts. Manual retries start separately.
  Match `attemptId` and `cycle` within the board session. `retryAttempt`
  comes from the Socket.IO manager. `afterTwoRetries` counts successful
  readmissions on attempts 3–6. A fresh transport retry sequence can reset
  the attempt number. Older logs with no number stay out of this count.
  For drawing, also check the server's canonical sync acknowledgement.
  Readmission alone cannot establish that editing was unlocked. The client
  blocks edits while disconnected and until the new document is bound.
- `drawingInteraction` counts `DRAWING_INTERACTION` events from shared
  drawing. For a previously editable canvas, match `locked` to `restored`
  or `exited` within its own `attemptId` and `cycle`. `lockedMs` includes
  waiting for permission and fresh binding. The report's `maxRestoredMs`
  excludes exits. Missing end events are unresolved. Unlocking does not
  prove that the next stroke reached the server.
- `rocketReconnects` follows the same event definitions as `wobbleReconnects`.
  Initial join gets 20 seconds. Once live, each Rocket outage gets 30 seconds
  and each Wobble outage gets 90 seconds. Compare `after20s` to recovered
  counts. Client deadlines and server seat reservations start independently.

### Timed multiplayer chess

In the game-server logs, match `CHESS_RETURN_PENDING` by session to
`CHESS_RETURNED`, a pause or a game result. The connected player can still
finish by a normal move or resignation. A clock can expire during the
90-second window. `CHESS_DEADLINE` distinguishes timeout from abandonment.
Check `CHESS_DEADLINE_COMMITTED` for successful persistence, including retries
after `CHESS_DEADLINE_SAVE_FAILED`. A superseded round or missing logs can
leave an unmatched event. The diagnostics report's `chess` counters count
events, including clock expirations with both players online. Server events
cannot confirm countdown visibility or result delivery to a disconnected tab.

Compare `playerTurn` and `remainingMs` at departure and return. These
describe the departing player's clock at each server observation.
`disconnectedMs` measures the reservation interval up to readmission or
the deciding deadline. `CHESS_DEPARTURE` covers timed departures without
a new reservation, including a second player leaving (`priorAbsenceMs`).
`departure` distinguishes an explicit leave or room switch, a client
disconnect, a transport interruption, a forced server disconnect and
unknown causes. Client disconnects can include navigation. Transport loss
can include closing a tab. Neither establishes intent. The report includes
departure counts, interruptions on turn and maximum observed return time.
