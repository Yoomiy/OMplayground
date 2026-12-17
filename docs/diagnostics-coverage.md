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
| Feedback | Optional [local timeline](#feedback-timeline) including launch attempts, retries, classroom state and network changes | Activity before sign-in, a reload, a different tab or the retained window |
| Telemetry delivery | Bounded queues, retries, deduplication and page-exit beacon | Lost batches, exact client event time at ingestion and failures before the app starts |

## Feedback timeline

The [feedback history](../apps/web/src/utils/feedbackHistory.ts) retains the latest 50 selected events from the last ten minutes of the signed-in tab. It lives in memory and resets on sign-out, account change or reload. Refreshing credentials for the same account keeps the history. A browser can record events even if Railway is unreachable. Feedback submission still needs Supabase.

The existing logs checkbox controls both console logs and the timeline. When enabled, the report insert can include a versioned `diagnostics` object capped at 15 KiB of compact JSON. The timeline uses fixed event names, coarse pages, registered game keys, safe asset basenames, status codes and attempt or service request IDs. Do not pass raw messages, URLs, tokens, account IDs, save data, room codes or telemetry payloads. Existing browser details, screenshots and console logs are separate from this allowlist.

Apply the [nullable column migration](../supabase/migrations/20261217204600_feedback_diagnostics.sql) before deploying the web app. No new grants or changes to the list RPC are required. Existing feedback readers (admins and teachers) can inspect the timeline. The viewer queries the column for one report on expansion. Unchecked and older reports have no timeline. If the API explicitly rejects the missing column, submission retries once without it. An ambiguous network failure does not trigger another insert.

## Pending production validation

Submit a test report with logs enabled and another with logs disabled. Check both in the viewer, including switching accounts in a shared tab. Follow the [rollout checks](deployment-checks.md#manual-rollout-checks) during busy use. Check both successful and failed paths. Compare like releases and network conditions. Report missing outcomes separately. A timeout followed by a successful backup can describe one interrupted launch. Use `fallbackOf` for an automatic backup and `retryOf` for a manual solo retry. Without a link, label associations as inferred.

## Remaining diagnostics stages

3. **Delivery.** Preserve browser event time separately from ingestion time, test offline and exit behavior and quantify losses before deciding whether local persistence is justified.
4. **Monitoring.** Measure time to playable state, completion, unknown outcomes and backup recovery by game and build. Define denominators before reporting rates. Keep retries distinct from new launches.

Update the table when instrumentation changes. Move a planned item into implemented coverage only after checking the emitted fields through ingestion. Record production observations separately from the code contract.
