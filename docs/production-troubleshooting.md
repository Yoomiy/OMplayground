# Production troubleshooting

Start with the user's last visible action and the first missing outcome. For a slow game, distinguish time spent opening the page, loading a save, fetching game files, joining a room and waiting for the first playable state. Record the eventual outcome as **unknown** until there is evidence of success or failure.

## Build a timeline

1. Record the report time in UTC, route, game, browser and any available session or attempt ID. A feedback timestamp marks submission. Start several minutes earlier and include time after submission for retries. Convert local times using the date and time zone.
2. Identify the web revision and each service deployment active during that window. Old tabs can run earlier builds. Record the actual coverage of each log source, including gaps at deploy boundaries.
3. Match exact attempt, service request and session IDs first. Use account or guest identity plus time to narrow candidates. One account can have multiple tabs and one room can have multiple players.
4. For each attempt record the source, event time, last confirmed stage, elapsed time and outcome. Separate observations from hypotheses. Count distinct players, launches and retries separately.

## Start with an attached timeline

Expand the technical timeline in the feedback viewer. Events are ordered oldest first. The time shown is relative to the browser snapshot at `capturedAt`, which can differ from database insertion time. For raw JSON, subtract `historyDurationMs` from each `elapsedMs` to obtain that offset. A device reporting online can still have a blocked or slow route.

Match `attemptId` to game-server telemetry and `serviceRequestId` to dedicated service logs. Use `retryOf` and `fallbackOf` to follow recovery. A report can include several launches. Check the reported game and route before attributing an event to the complaint. See [retention and privacy limits](diagnostics-coverage.md#feedback-timeline).

## Where to look

| Source | What to inspect |
| --- | --- |
| Railway, main game server | Deployment logs for browser telemetry. Search for `Embedded game startup`, filter by session and group by `context.attemptId`. Check drawing events here too. |
| Railway, Rocket or Wobble | Compare HTTP logs for config, frame, launch and socket upgrade with application logs for admission and reconnect. Match `context.serviceRequestId` to the service correlation ID when available. Include the previous deployment if the window crosses a rollout. |
| Vercel and browser | Identify the exact release path and hashed file. Check browser Network status, timing, cache and response type. An HTML fallback with status 200 cannot run as a JS module. App-hosted frames normally leave no Railway frame request. |
| Supabase | Check Auth, API and database logs for save reads, writes and token failures. For saved exports under `~/OMplayground-logs/`, read the adjacent README for time coverage and sources first. A local export is a snapshot. |
| Classroom server and LiveKit | Compare admission, participant events, signaling, media and drawing separately. For the self-hosted LiveKit host, **ask for fresh permission before every SSH connection**. Limit approved investigation to reading the requested logs, including Redis only if authorized. |

Railway logs can expire or be scoped to one deployment. For Supabase exports, check the result limit. If a query reaches the 1,000-row cap seen in prior exports, split the time window and deduplicate overlaps by source and ID. Back off on rate limits. Capture the oldest and newest available times before interpreting an empty result.

For browser events, compare `clientTimestamp` with `receivedAt` on updated services. The signed difference `deliveryDelayMs` includes queueing, network delay and clock skew. Negative or implausible differences suggest the clocks disagree. Prefer same-attempt elapsed times for duration. Older records may have only server log time. A missing user ID can indicate an anonymous beacon or unavailable auth.

Deduplicate by `eventId` when present. Check [delivery counters](LOGGING.md#interpreting-browser-delivery) before treating a missing event as evidence of a failed launch. If many requests are rate limited, inspect whether affected clients share an exit and compare both destinations separately.

## Did the game load?

- **Solo** — Check the route chunk, save lookup, resume choice, individual game import and engine startup in that order. Waiting for a resume choice is user time. A launch statistic or a successful save lookup cannot establish playability. See [solo integration](solo-game-integration.md).
- **Rocket and Wobble** — Follow the [startup milestones](embedded-game-recovery.md). A config response confirms contact with the service. A launch ticket permits a connection. An HTTP 101 confirms a transport upgrade. For Wobble, look beyond `WOBBLE_LAUNCH_COMPLETED` for `WOBBLE_PLAYER_JOINED` or `WOBBLE_PLAYER_RECONNECTED`. The parent's `live` milestone confirms it received game state. None of these proves how long the person played.
- **Missing files** — Compare the requesting app entry and failed filename with the deployed release. An old filename returning 404 today supports a stale-tab hypothesis but cannot establish what the browser received earlier. Cache hits can explain absent requests. A blank feedback console cannot rule out an iframe error.
- **No terminal event** — The tab may have closed, the player may have navigated away, or telemetry may have failed. Report the last confirmed step and the missing evidence. See [coverage limits](diagnostics-coverage.md).

## Regional connectivity

Compare the app, exact game assets, API config and socket separately from the same network and time window. Include a working control and compare multiple regions and providers. A remote probe describes one path at one time. Confirm with a real browser when possible. For classrooms, successful HTTPS signaling alone says little about media transport.

Railway ingress, classroom admission and Supabase can observe different exits. Separate browser requests from backend calls to Supabase. VPNs, split routing, shared NAT and mobile handoffs make IP-only joins unreliable. Do not infer a user's original address, residence or nationwide availability from an exit IP. Keep raw addresses, tokens, request bodies, private identifiers and unsanitized network captures out of shared reports.
