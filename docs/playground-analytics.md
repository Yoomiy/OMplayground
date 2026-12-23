# Playground dashboard

The Hebrew admin section **נתוני המגרש** reports authenticated kid activity. Classroom attendance belongs in the separate classroom explorer. Anonymous guests, staff, closed recess screens and classroom whiteboards are excluded. An independently open Playground tab still counts while the same kid attends a classroom.

## Deployment and operations

Apply the analytics migration first, then deploy the game server and the web app. Start with empty history. The displayed start date is the installation time. Lifetime launch counters and old FPS records are no longer used. To pause browser collection, build the web app with `VITE_PLAYGROUND_ANALYTICS=off`. This does not disable gameplay or reports.

The existing game-server cleanup timer invokes the service-role-only `maintain_playground_analytics` RPC on startup and daily after 02:00 UTC. It retries after an hour if a run fails. Look for `PLAYGROUND_ANALYTICS_MAINTENANCE_FAILED` and check the latest daily summary under system health. If the game server is offline, retention cleanup resumes when it restarts. Database operators can run `select public.maintain_playground_analytics()` manually. Identifiable data covers the last 90 Jerusalem calendar dates, anonymous daily totals the last 365. Deleting a profile cascades to its analytics records.

## Meaning of the numbers

- A connection is a reporting document. A kid is online if any document reported within six minutes. The roster prefers visible tabs. The default dashboard refreshes every five minutes, the live view every minute while visible. Historical views load on demand. Refresh manually for a new snapshot.
- Visits combine overlapping connections and gaps of up to two minutes. Leaving the protected area explicitly ends the visit. Background time counts toward connection history. Estimated usage unions visible intervals across tabs and devices. Active kids have visible activity in the window. Returning kids were seen earlier within retained history.
- Play counts combine overlapping play and interruptions of up to two minutes per kid and game. Spectators, waiting and failed launches have separate reporting. Total time across games can exceed usage time if two games are visible at once. The activity log groups intervals by visit within the selected window. A hard exit only splits a visit when it ends the last overlapping connection. Intervals ending at the start of the window are excluded. Selecting a game lists kids who played, excluding spectator-only visits. Board messages and invitations count retained source records only.
- The day filter uses Jerusalem time. A single date can be narrowed using the current schedule, including class exceptions when both grade and gender are selected. Historical schedules are not reconstructed.
- Browser delivery is best effort. Events use relative ages against database time, 30-second batching, bounded retries and roughly five-minute checkpoints timed from sampling, including time spent on retries. A crash can leave a connection visible for six minutes, then usage ends at the last report. The health view totals samples, batches, failed requests and dropped samples from tabs that reported within the last 24 hours. The counters span each tab’s lifetime and arrive with the next successful batch. A tab that never recovers cannot report its final losses. Inspect game-server telemetry for delivery failures. Treat the dashboard as an estimate, unsuitable for attendance enforcement or auditing.

## Background operations

Clock synchronization, token refresh, retry timers and passive network recovery
do not constitute kid activity. A child can be playing during a refresh. Keep
the current activity unless their visible state changes. Diagnose the refresh
through [operational evidence](LOGGING.md#monitoring-review). Pre-login failures
cannot be counted from this dashboard.

## Keeping integration in sync

The allowed kid branch of Protected owns the collection lifecycle. Navigation classification uses gameActivityForPath. No analytics code subscribes to classroom channels, requests attendance, or broadcasts what a kid is doing. SQL resolves room ownership and game identity. Only rooms with null classroom_id qualify. System health scopes room and connection counts to the Playground. Event rates, errors and latency describe the shared server process.

Solo games inherit createSoloStartup, including its readiness mode. Boards inherit the committed LazyGameBoard callback and the authoritative room snapshot. Dedicated runtimes must call useRoomActivity from accepted lifecycle state and clear it on disconnect. Add new states to the shared Playground contract, Hebrew labels, migration and tests together. Keep reporting outside game ticks. Avoid extra fetches in producers.

Run the web tests, session-checks CI PostgreSQL fixture, and `node apps/web/tools/playground-dashboard-browser.mjs` with the repository Playwright dependencies. The browser fixture uses synthetic data and supports PLAYWRIGHT_CHROMIUM_EXECUTABLE. SQL tests require a disposable, empty PostgreSQL database and are wrapped in a rolled-back transaction by CI.
