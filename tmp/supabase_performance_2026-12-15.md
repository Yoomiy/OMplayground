# Supabase performance and background work after beta launch

15 December 2026 · OMplayground · Production investigation

**Isolate development workers and prioritize profile lookups in read policies.** Fix Rocket recovery and the open-games presence display separately. Wobble and the per-room database migration are now deployed. These changes address demonstrated waste. The cause of the two production latency spikes remains open.

Deployment observations below describe the investigation window. Recheck Railway revisions and applied Supabase migrations before rollout. Repository commits alone do not establish production state.

## Local implementation and rollout

The following work is local. The production observations in this report predate these changes. The operator will turn off the Railway dev workers separately. Before the next dev start, check that those workers have a separate Supabase target.

1. Apply [access and schedule reads](../supabase/migrations/20261215202403_optimize_access_snapshot_reads.sql), [room and chat reads](../supabase/migrations/20261215202404_optimize_room_and_chat_reads.sql) and the [completion sweep](../supabase/migrations/20261215202848_report_game_completion_sweep_activity.sql) in migration order. The read migrations retain existing eligibility conditions. The new service-only RPC reports whether work was present and delegates to the existing round-safe flush.
2. Release game-server and classroom-server. After a fast empty response, each skips two five-second ticks. Known failures, slow sweeps and local completion jobs keep the fast cadence. A classroom close wakes checks through the 60-second claim window. During schema propagation, a missing new RPC falls back to the old five-second game sweep and is probed again after one minute. Measure age of outstanding jobs and time to eviction. Rolling either worker back restores its previous polling cadence.
3. Release Rocket Arena. An expired, revisioned first allocation with an empty waiting room and no checkpoint can release its claim. The roster and invitation survive. A conditional write protects against concurrent changes. Look for `ROCKET_INITIAL_ALLOCATION_RELEASED` and verify a successful relaunch. The scanner still follows the ID cursor until an empty response because a server-side row cap could otherwise hide later candidates.
4. Release the web app. Open rooms now apply expiry-only renewals locally. Check that a stable roster stays visible and clears after genuine expiry. No Voxel runtime release or change to the ownership deadline is required.

The benchmark now compares the baseline with the actual read migrations. It runs [visibility checks](supabase_research/visibility.sql) before and after the changes and [completion checks](supabase_research/completions.sql) after the performance measurements. All 231 result pairs matched. One migrated run measured access at 24.36 → 3.71 ms and shared chat at 111.75 → 2.26 ms, both medians. A local browser fixture exercised the open-games hook over 36 simulated seconds with one initial read, renewals, an older event, missed renewals and closure.

Keep invitation cleanup, chat delivery, Voxel retention, lease timing and compute sizing unchanged until the measurements below justify a separate change.

## What we measured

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

A separate 165-second database sample recorded 33 closure claims, 33 completion flushes, 6 Voxel prune calls and 6 garbage claims. The counts support the observed cadence. Many of these calls are cheap individually.

## Clear fixes and rollout checks

### 1. Verify the Wobble stale-room fix in production

- **Finding.** One room completed December 14 with no connected players. It accounted for 766 of the last 1,000 production log entries, all reporting `WOBBLE_HIBERNATE_FAILED`. Production was running `bf93afaf81` when inspected.
- **Change.** Railway now reports production Wobble at `006f679`, which includes `7db27f6`. The new deployment logged readiness at 19:59 UTC. Only two startup entries were available, so normal play and hibernation still need verification. The fix retires rooms after external completion or ownership transfer and releases the lease with the hibernation save.
- **Protect.** A stale owner must never overwrite a newer checkpoint. Transient save failures still need retries. Monitor the next active game and its departure.
- **Verify.** All 34 local integration tests passed with Bun 1.4.3. Check that the repeated reads and errors disappear, then test a normal pause, reconnect, rematch and ownership transfer.

[Room lifecycle](../games/wobble-rush/src/platform/room.ts) · [Maintenance loop](../games/wobble-rush/src/platform/service.ts) · [Tests](../games/wobble-rush/tests/platform-integration.test.ts)

### 2. Separate Railway dev from production Supabase

- **Finding.** Dev and production instances of game-server, classroom-server, voxel-server, rocket-arena and wobble-rush all pointed at the production Supabase URL. Dev ran older builds. Rocket, classroom and Voxel timings match duplicate workers. The older dev builds do not run every current job.
- **Change.** Inventory active dev users, preview URLs and CI dependencies. Suspend unused dev services. Give any retained dev environment its own database, credentials, storage and test data. Add a startup or deployment check that rejects the production project reference in dev.
- **Protect.** Check auth redirects, frontend build variables, service credentials and media resources together. Avoid letting dev cleanup or attendance reconciliation modify production. Keep production recovery workers running.
- **Verify.** Compare project references without printing secrets. Exercise dev login and a test room. Confirm production sees one Rocket scan per 15 seconds, one Voxel cleanup pair per minute and one classroom reconciliation per 30 seconds per intended worker. Check that redeploying dev cannot silently restore the shared configuration.

### 3. Stop Rocket from rereading an unrecoverable allocation

- **Finding.** One waiting room had an expired lease, zero connected players and no checkpoint. Recovery skips it on every pass. The next page is empty each time. The interactive launch path already handles unavailable checkpoints. A second production count still found one expired Rocket allocation with no checkpoint after the rollout.
- **Change.** Define a terminal outcome for an abandoned initial allocation. Reuse the launch path's conditional update where appropriate. Stop pagination after a short page if the server honors the requested page size. Keep periodic recovery for crashes.
- **Protect.** Distinguish a missing first checkpoint from an expired, invalid or unverifiable signed save. Check for different signing keys across environments before treating verification failure as permanent. Preserve valid saves. Guard writes against a renewed lease, a new owner, roster changes and concurrent moderation.
- **Verify.** Test missing, valid, expired and invalid checkpoints, a heartbeat racing recovery, two workers and more than 100 candidates. A resolved row should disappear from the next scan. A valid save should remain resumable.

[Recovery and launch](../games/rocket-arena/server/src/platform/service.ts) · [Query and conditional writes](../games/rocket-arena/server/src/platform/gateway.ts) · [Checkpoint validation](../games/rocket-arena/server/src/platform/checkpoint.ts)

## Promising changes that need validation

### 4. Optimize profile lookups in read policies and the access snapshot

The query export covers cumulative statistics with a reset date of April 16. Individual statements may have appeared much later. The historical saved-games query with 50,565 calls uses an older filter. Use the current query shape when measuring improvements.

| Statement | Calls | Mean | Max |
|---|---:|---:|---:|
| playground_access_snapshot | 4,321 | 194 ms | 7.94 s |
| Chat messages | 842 | 97 ms | 2.22 s |
| Current saved-games query | 1,090 | 86 ms | 1.60 s |
| Open games | 981 | 83 ms | 843 ms |
| playground_invitation_snapshot | 3,416 | 77 ms | 6.98 s |
| voxel_commit_checkpoint | 4,807 | 37 ms | 2.85 s |

A read-only `EXPLAIN (ANALYZE, BUFFERS)` comparison of the access SQL body under the authenticated role used a synthetic UUID without a profile. The original scanned all 196 profiles twice and evaluated friendship checks repeatedly. Reusing the joined profile and evaluating the caller ID through `(select auth.uid())` produced one primary-key lookup. Execution fell from **38.3 ms to 0.93 ms** in that test. The missing profile skipped the active child's schedule branches. The speedup for active users remains unmeasured.

#### Follow-up benchmark with active users

**The access function alone leaves substantial work in row-level security (RLS).** An initial local trial on a child with a class override went from 46.7 to 28.7 ms after changing only the function. The schedule policies still looked up the current profile through the expensive profile visibility rules. This also affects room reads and chat history.

The [repeatable local benchmark](supabase_research/run.sh) compares the current schema at `006f679` with two combined changes, all inside a disposable database.

1. In the access snapshot, reuse the joined profile, preserve a null profile when absent and use a scalar subquery for the caller ID.
2. In the two own-class schedule read policies, participant and teacher room read policies, and staff chat read policy, replace direct `auth.uid()` calls with `(select auth.uid())`. This lets the planner evaluate a caller-only expression once per statement. Keep the original conditions, roles, grants and invoker rights. The candidate adds no indexes.

| Local SQL for an active child | Current median | Candidate median | Current p95 | Candidate p95 |
|---|---:|---:|---:|---:|
| Access snapshot | 22.69 ms | 3.63 ms | 32.07 ms | 3.69 ms |
| Shared game chat history | 103.67 ms | 2.17 ms | 106.91 ms | 2.34 ms |
| Open rooms | 13.49 ms | 1.23 ms | 14.33 ms | 1.29 ms |
| Saved rooms | 15.45 ms | 2.80 ms | 18.62 ms | 2.91 ms |
| Invitation snapshot | 1.48 ms | 1.42 ms | 1.68 ms | 1.46 ms |

A second run also matched all 231 comparisons. Median access time went from 38.43 to 4.46 ms and shared chat from 156.46 to 2.63 ms in that run. Absolute timings varied between runs, so compare both phases within the same run.

Run `bash tmp/supabase_research/run.sh` from the project root as a non-root user with PostgreSQL 17, Bash and Python 3. Set `PG_BIN` if PostgreSQL is installed outside the default Debian path. The runner starts a private socket with TCP disabled, loads repository migrations through `20261215184429` and [minimal service stubs](supabase_research/stubs.sql), runs [synthetic fixtures](supabase_research/benchmark.sql), then stops and removes its own temporary cluster. It supplies the catalog's `is_multiplayer` column early because April inserts reference it before its migration. This workaround is confined to the test database.

- The fixture uses 196 profiles, 427 rooms, 107 messages and 147 challenges. The mix includes 14 open rooms, nine playing or paused rooms and five accepted challenges. Counts approximate a quiet production snapshot. Distribution, histories and user relationships are synthetic.
- **231 paired result comparisons matched** across seven query types. Identities included three active children with different schedules, an inactive child, a teacher, an admin and a missing profile. Comparison normalizes row order after query limits. These comparisons include repeated measurements.
- The table shows 20 warm calls per phase for one child. In the runner output, phase 0 is the baseline and phase 1 is the candidate. The p95 is directional at that sample size. Both phases run locally in sequence with JIT off. The benchmark excludes HTTP, live concurrency and actual Realtime delivery. The permission checks apply to the authenticated database role. Synthetic identities and service stubs cannot establish hosted authorization behavior.
- **Before rollout.** Repeat the local visibility cases on staging with hosted authentication. Cover blocked users, opposite genders, teachers, observers, classroom access, removed participants, deleted messages, changing identities on reused connections, deadline transitions and admin-only profiles. Keep the existing reconciliation and revocation paths. Compare request latency under load before expanding scope. Revert the affected policy group on any visibility mismatch.

[Access SQL](../supabase/migrations/20261201162000_realtime_refresh_snapshots.sql) · [Access refresh](../apps/web/src/hooks/usePlaygroundAccess.ts) · [Saved games](../apps/web/src/hooks/useMyPausedGames.ts) · [Open games](../apps/web/src/hooks/useOpenGames.ts)

### 5. Reduce idle retries without delaying urgent work

A fresh production sample from 20:07:01 to 20:09:58 UTC showed 36 sequential scans of the classroom closure queue and 36 index scans of pending completions. Neither table had any inserts, updates or deletes. Both were empty when checked. Cumulative table counters showed 11 closure inserts and 10 pending completion inserts. Statement counters have different reset and deployment dates, so dividing those totals by the poll counts would give an unreliable success rate.

Closure claims and completion flushes averaged about 1 ms and 0.7 ms respectively. Lowering request counts alone may have little effect on database latency.

- Instrument empty, successful, failed and overlapping runs, oldest pending job age and time to completion. Check whether each RPC exposes a reliable empty result. [The completion RPC](../supabase/migrations/20261201163000_reliable_realtime_recovery.sql) returns void and visits up to 100 pending sessions. The original wrapper could not distinguish an empty sweep from applied work. The new RPC reports activity within the same request.
- Keep immediate close and game-finish attempts. Trial bounded backoff with jitter after consecutive empty sweeps. Reset on work, retain startup recovery and prevent overlapping runs. Keep in-memory pending completion retries independent of the database sweep.
- Classroom close already attempts immediate eviction, claims jobs for 60 seconds, drains up to ten jobs per sweep and schedules failures after 5, 10, 20 and then 30 seconds. The worker currently discards the outcome. Expose whether it claimed anything and when a failed job is next eligible. A 30-second idle sleep could miss the first retry or delay a job created by another process. Keep the short cadence while work is pending.
- At steady idle, two five-second loops make 34,560 calls per day. Two 15-second loops would make 11,520, saving 23,040 calls per day with up to ten extra seconds before discovering new work. The operator approved this idle delay. Verify actual savings during quiet periods.
- Choose separate maximum delays based on acceptable classroom eviction and game result delays. Test process crashes, expired claims and a job arriving immediately after an empty sweep. Restore the original cadence if recovery becomes too slow.
- Keep readiness, attendance, admission heartbeats, room leases and save retention intact while measuring. Review Voxel cleanup frequency separately against deletion backlog, active saves and object retention.

[Game timers](../apps/game-server/src/index.ts) · [Completion handling](../apps/game-server/src/lifecycle.ts) · [Classroom timers](../apps/classroom-server/src/service.ts) · [Close jobs](../apps/classroom-server/src/routes.ts) · [Voxel cleanup](../apps/voxel-server/src/service.ts)

## Open investigations

### Realtime and browser refresh

Two `realtime.list_changes` entries account for 77.56% of exported cumulative execution time. Over 165 quiet seconds, 325 calls accumulated 1.79 seconds of execution. Neither figure measures CPU utilization directly.

At two quiet checks, production had zero rows in `realtime.subscription`. Over 177 seconds, the sampled published tables for sessions, profiles, challenges and chat had no writes. This leaves peak fan-out unmeasured. A zero count here does not cover Broadcast channels or establish the number of signed-in users.

**Reproduced open-room roster flicker.** [useOpenGames](../apps/web/src/hooks/useOpenGames.ts) compares status, openness, player IDs and connected names. A renewal changing only the expiry is ignored. In an isolated simulation of the actual update handler and one-second timer, the initial expiry was 15 seconds and updates extended it every five seconds. The visible count went from one to zero at second 15, then back to one at second 20. This is a UI observation from a synthetic event sequence. It does not indicate a server disconnect. The [new regression tests](../apps/web/src/hooks/useOpenGames.test.ts) cover this sequence and explicit departure.

- Apply expiry-only changes locally without refetching. Reject delayed older renewals while still honoring explicit removal, room closure and real expiry. Repeat the browser check under real Realtime delivery after release. Keep the one-second local expiry check.
- [Shared chat](../apps/web/src/hooks/usePersistedSessionChat.ts) requests up to 200 visible messages on a matching change. The refresh helper coalesces overlapping work. One isolated insert with ten active subscribed tabs can still trigger ten reads. This applies to board games, Rocket and Wobble. [Voxel chat has a separate path](../apps/web/src/game/voxel/README.md). Optimize the read policies first. Consider incremental updates only after measuring reads per delivered message and testing moderation, outbox reconciliation, reconnection and ordering.
- [Invitation reads](../supabase/migrations/20261108160000_challenge_waiting_rendezvous.sql) invoke [global cleanup](../supabase/migrations/20261108100000_challenge_resolution.sql) in addition to the game server's minute sweep. The function can lock rooms with SKIP LOCKED, expire challenges and complete waiting sessions. Production had 147 challenges, five unfulfilled pending or accepted rows, no overdue pending rows and no waiting candidates at the sample. The benchmark barely changed invitation latency. Test a burst of simultaneous expirations before moving cleanup. A read-only replacement must hide overdue invites immediately, handle waiting-room cleanup and preserve acceptance and uniqueness checks. No pg_cron extension was installed at inspection.

Measure subscriptions per tab, session writes per minute, delivered changes and resulting refetches during a busy recess. Saved and open games both subscribe by gender. Check the cost of updates discarded by client filters and repeated subscriptions across tabs. Compare targeted invalidation with existing delivery before changing it. Preserve reconnect, visibility recovery, missed-event reconciliation and presence expiry. The one-second open-games timer updates local display state. Legacy five-second polling is behind rollback flags.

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

### Keep multi-room conflicts separate

We reproduced `PLAYER_IN_ANOTHER_GAME` during overlapping room projections. Commit `006f679` changes presence claims to one per user and session. Production now reports migration `20261215184429` and primary key `(user_id, session_id)`. A live overlapping-room play test is still outstanding. A successful fix should eliminate those conflicts while preserving explicit leave, consent and independent expiry. Track extra concurrent heartbeats and writes. Resolving these conflicts does not explain cross-service timeouts.

[Per-room migration](../supabase/migrations/20261215184429_allow_concurrent_game_sessions.sql) · [Database regression checks](../scripts/check-challenge-db.mjs)

## How to measure each rollout

- Capture a quiet 15-minute baseline and a busy recess with active users, rooms, deployed revisions and environment labels. Change one thing at a time and repeat under comparable load.
- Take before and after deltas from `pg_stat_statements` by database, role and query ID. Record calls, execution time, reads, temporary writes and WAL. Use request logs for latency percentiles. Avoid resetting shared counters.
- Export logs promptly given the observed 24-hour window and 1,000-row result limit. Aggregate by minute, route and status before exporting or split into smaller windows. Keep credentials, user identifiers and raw logs out of the repository.
- Check user outcomes alongside traffic. Watch failed joins, missing results, delayed classroom closure, stale rosters, authorization regressions, lost ownership and checkpoint age. Roll back the affected change if these worsen.

Evidence came from Railway logs and deployment metadata, Supabase dashboard screenshots, read-only SQL, and local exports including `query_performance.csv`, `slow-requests.csv`, `backend-logs.csv`, `postgres-errors.csv` and the 1,000-row edge log export. Raw exports were in the system temporary directory and may expire.
