# Supabase performance after beta launch

15 December 2026 · OMplayground · Production follow-up

**Next busy recess** — Check whether cross-service latency spikes and Voxel ownership losses recur. The rollout addressed repeated work and slow reads. The cause of the two original stalls remains unresolved.

**Before restarting Railway dev** — Give it separate Supabase credentials, database, storage and test data. Check frontend configuration and auth redirects, guard against the production project reference and verify login and room creation. Dev workers previously ran against production.

## Completed and deployed

| Change | What to verify in production |
|---|---|
| Railway dev workers turned off | Check for duplicate Rocket scans, classroom reconciliation and Voxel cleanup. |
| [Per-room presence](../supabase/migrations/20261215184429_allow_concurrent_game_sessions.sql) (`006f679`) | Join two rooms, leave one and let the other expire. Check for `PLAYER_IN_ANOTHER_GAME` and extra heartbeat traffic. |
| [Wobble stale-room recovery](../games/wobble-rush/src/platform/room.ts) (`7db27f6`) | Check pause, reconnect and ownership transfer. Watch for repeated `WOBBLE_HIBERNATE_FAILED` after completion. |
| [Access and schedule](../supabase/migrations/20261215202403_optimize_access_snapshot_reads.sql) and [room and chat policies](../supabase/migrations/20261215202404_optimize_room_and_chat_reads.sql) reuse the profile and evaluate caller identity once per statement | Measure latency under load and check visibility for children, teachers, blocked users and removed participants. |
| [Game completion](../supabase/migrations/20261215202848_report_game_completion_sweep_activity.sql) and [classroom closure](../apps/classroom-server/src/closureRecovery.ts) checks back off from 5 to 15 seconds after fast empty sweeps | Check pending job age, result delivery and eviction time. Crash recovery can take up to 10 extra seconds. At steady idle the two loops save an estimated 23,040 calls per day. |
| [Rocket recovery](../games/rocket-arena/server/src/platform/service.ts) releases expired initial claims without connected players or a checkpoint | Check for `ROCKET_INITIAL_ALLOCATION_RELEASED`, successful relaunch and preservation of saved games. |
| [Open games](../apps/web/src/hooks/useOpenGames.ts) applies Voxel expiry renewals locally | Confirm stable rosters stay visible through renewals and clear on departure, closure or real expiry. |

## Historical baseline before rollout

The local benchmark for `3c89843` matched all 231 result pairs. Median times for a synthetic active child fell from 24.36 to 3.71 ms for access and from 111.75 to 2.26 ms for shared chat. Invitation latency barely changed. These figures exclude network and production concurrency. The historical fixture is available with `git show 3c89843:tmp/supabase_research/run.sh` and its companion SQL files in the same revision.

The 1,000 latest edge requests in one quiet window on December 15, 17:35:09–17:50:13 UTC, included **981 requests attributable to background jobs**. This measures request count in one sample. It cannot tell us the share of CPU time, peak traffic or database cost.

| Work | Requests | Evidence and interpretation |
|---|---:|---|
| Rocket allocation recovery | 241 | 120 initial scans and 121 follow-up pages. Two workers scan every 15 seconds. |
| Classroom closure retries | 178 | Every 5 seconds. All 178 responses had metadata consistent with an empty list. |
| Durable game completion retries | 174 | Every 5 seconds. The export does not establish how many applied work. |
| Classroom readiness and attendance | 177 | 60 readiness checks, 59 active classroom reads and 58 meeting reads. |
| Wobble room maintenance | 118 | Repeated pairs of reads for one completed session. |
| Voxel garbage collection | 62 | 31 prune calls and 31 garbage claims. Each service runs once a minute. |
| Challenge and save cleanup | 31 | 16 challenge cleanups and 15 save cleanups. |

The query export covers cumulative statistics with a reset date of April 16. Individual statements may have appeared much later. The historical saved-games query with 50,565 calls uses an older filter. Use the current query shape when measuring improvements.

| Statement | Calls | Mean | Max |
|---|---:|---:|---:|
| playground_access_snapshot | 4,321 | 194 ms | 7.94 s |
| Chat messages | 842 | 97 ms | 2.22 s |
| Current saved-games query | 1,090 | 86 ms | 1.60 s |
| Open games | 981 | 83 ms | 843 ms |
| playground_invitation_snapshot | 3,416 | 77 ms | 6.98 s |
| voxel_commit_checkpoint | 4,807 | 37 ms | 2.85 s |

## Open investigations

### Voxel shutdowns and capacity

On December 15, two ownership losses coincided with upstream latency across multiple services. Times below are Israel local time (UTC+2). Counts come from the slow-request export.

| Window | Requests ≥2 s | Requests ≥10 s | Voxel ownership lost |
|---|---:|---:|---|
| 17:14–17:17 | 109 | 38 | 17:15:33 |
| 17:53–17:56 | 166 | 30 | 17:54:39 |

Of 68 requests taking at least ten seconds across both windows, 65 returned HTTP 2xx. Upstream time reached ten seconds on 48 and accounted for at least half the duration on 64. A low HTTP error rate can coexist with missed application deadlines. The affected routes included Auth, sessions, chat and both retry workers.

The second window shows renewal responses of 281 ms at 15:53:34 UTC, 363 ms at 15:53:44, 6,000 ms at 15:53:54 and 1,172 ms at 15:54:10. The [ownership timer](../games/voxel/src/server/room-durability.ts) subtracts a one-second margin from the 30-second lease, calculates the deadline from request start, schedules the next renewal about 9.7 seconds after success and retries transient failures after 500 ms. The [persistence client](../apps/voxel-server/src/supabase-persistence.ts) defaults to an eight-second request timeout. A long successful response consumes time available to the next attempt. The first window has no corresponding renewal sequence in the export.

The last observed renewal preceded the second shutdown by about 29 seconds against a 30-second lease. The last verified checkpoint was about 65 seconds before shutdown. Actual lost progress is unknown. Preserve ownership fencing. A longer lease delays failover and needs tests for competing owners and delayed writes.

The dashboard showed 30 of 60 peak database connections, 96–99% disk I/O balance, low average CPU, substantial swap use and a severe memory commitment warning. Memory pressure is plausible. The graphs cannot establish a cause at second-level resolution. The plan upgrade is deferred.

At the next peak, correlate renewal latency, checkpoint age, request timeouts, database waits, locks, swap activity, CPU I/O wait and connection pool pressure on the same UTC timeline. Check provider incidents too. Reconsider more RAM if pressure tracks stalls after removing duplicate work.

### Voxel retention and index size

The production checkpoint reference table had 3,250 rows, a 680 KiB heap and about 38.9 MiB of indexes. The primary key alone occupied 36.5 MiB. Table counters showed 142,444 inserts and 139,192 deletes. A later eligibility check found zero garbage-ready objects and zero superseded checkpoints over 24 hours old. The reference table is outside the Realtime publication.

Index size and churn warrant tracking, but these numbers do not prove harmful fragmentation or explain the outage. Track growth and checkpoint commit latency across another retention cycle. Inspect index page utilization and compare a freshly built index on a disposable copy before considering maintenance. Keep the unique key, reference rechecks and active-lease protections. Avoid a production rebuild on size evidence alone.

### Realtime and browser refresh

Two `realtime.list_changes` entries account for 77.56% of exported cumulative execution time. Over 165 quiet seconds, 325 calls accumulated 1.79 seconds of execution. Neither figure measures CPU utilization directly.

At two quiet checks, production had zero rows in `realtime.subscription`. Over 177 seconds, the sampled published tables for sessions, profiles, challenges and chat had no writes. This leaves peak fan-out unmeasured. A zero count here does not cover Broadcast channels or establish the number of signed-in users.

- [Shared chat](../apps/web/src/hooks/usePersistedSessionChat.ts) requests up to 200 visible messages on a matching change. The refresh helper coalesces overlapping work. One isolated insert with ten active subscribed tabs can still trigger ten reads. This applies to board games, Rocket and Wobble. [Voxel chat has a separate path](../apps/web/src/game/voxel/README.md). Consider incremental updates only after measuring reads per delivered message and testing moderation, outbox reconciliation, reconnection and ordering.
- [Invitation reads](../supabase/migrations/20261108160000_challenge_waiting_rendezvous.sql) invoke [global cleanup](../supabase/migrations/20261108100000_challenge_resolution.sql) in addition to the game server's minute sweep. The function can lock rooms with SKIP LOCKED, expire challenges and complete waiting sessions. Test a burst of simultaneous expirations before moving cleanup. A read-only replacement must hide overdue invites immediately, handle waiting-room cleanup and preserve acceptance and uniqueness checks.

Measure subscriptions per tab, session writes per minute, delivered changes and resulting refetches during a busy recess. Saved and open games both subscribe by gender. Check the cost of updates discarded by client filters and repeated subscriptions across tabs. Compare targeted invalidation with existing delivery before changing it. Preserve reconnect, visibility recovery, missed-event reconciliation and presence expiry. The one-second open-games timer updates local display state. Legacy five-second polling is behind rollback flags.

## How to measure the follow-up

- Capture a quiet 15-minute baseline and a busy recess with active users, rooms, deployed revisions and environment labels. Change one thing at a time and repeat under comparable load.
- Take before and after deltas from `pg_stat_statements` by database, role and query ID. Record calls, execution time, reads, temporary writes and WAL. Use request logs for latency percentiles. Avoid resetting shared counters.
- Export logs promptly given the observed 24-hour window and 1,000-row result limit. Aggregate by minute, route and status before exporting or split into smaller windows. Keep credentials, user identifiers and raw logs out of the repository.
- Check user outcomes alongside traffic. Watch failed joins, missing results, delayed classroom closure, stale rosters, authorization regressions, lost ownership and checkpoint age. Roll back the affected change if these worsen.
