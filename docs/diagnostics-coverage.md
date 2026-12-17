# Diagnostics coverage

This inventory describes the code in this checkout. Confirm which builds are deployed before applying it to production. Use the [troubleshooting guide](production-troubleshooting.md) for incident triage and [logging guidelines](LOGGING.md) when adding events.

## Implemented evidence and limits

| Flow | What we can establish | What remains uncertain |
| --- | --- | --- |
| Rocket and Wobble | Parent attempt, config, frame origin, startup milestones, failure stage, launch response ID when present, first game state, observed exits and automatic backup link via `fallbackOf` | Cross-origin resource errors and exits that never reach telemetry |
| Solo launch | Save and module timing, manual retry lineage, delays, exits and [mode-specific milestones](solo-game-integration.md#startup-and-saved-progress) | Actual first interaction, early route failures and games that expose only document load |
| Solo saves | Rejected writes in Supabase, local unsaved warning and queued recovery | Whether the latest pending snapshot was durably restored after recovery |
| Web assets | Recognized React boundary and unhandled chunk errors carry available filenames. First visible same-origin frame resource error on selected file types can include HTTP status. | Caught errors can follow other paths. A changed entry alone cannot identify why a download failed. |
| Classroom | Admission, participant events, reconnect UI, presentation delivery result and publish failures | Whether each participant saw or heard the track after reconnect |
| Drawing | Delayed acknowledgement, subsequent completion or disconnect, revision checks | User-visible duration when the browser stops reporting |
| Feedback | Submission time, route, browser details and any attached logs | Reliable linkage to a particular launch, retry or preceding failure |
| Telemetry delivery | Bounded queues, retries, deduplication and page-exit beacon | Lost batches, exact client event time at ingestion and failures before the app starts |

## Pending production validation

Follow the [rollout checks](deployment-checks.md#manual-rollout-checks) during busy use. Check both successful and failed paths. Compare like releases and network conditions. Report missing outcomes separately. A timeout followed by a successful backup can describe one interrupted launch. Use `fallbackOf` for an automatic backup and `retryOf` for a manual solo retry. Without a link, label associations as inferred.

## Remaining diagnostics stages

2. **Feedback.** Attach a bounded, sanitized sequence of recent milestones to a report. Test that it remains useful when the telemetry endpoint is unavailable. Exclude payloads, credentials and user content.
3. **Delivery.** Preserve browser event time separately from ingestion time, test offline and exit behavior and quantify losses before deciding whether local persistence is justified.
4. **Monitoring.** Measure time to playable state, completion, unknown outcomes and backup recovery by game and build. Define denominators before reporting rates. Keep retries distinct from new launches.

Update the table when instrumentation changes. Move a planned item into implemented coverage only after checking the emitted fields through ingestion. Record production observations separately from the code contract.
