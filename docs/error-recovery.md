# Frontend error recovery

Expected request failures stay in the feature that made the request. They must not throw during render, navigate away, clear drafts, or require a document reload. Keep the last successful data visible with an error and explicit retry. A failed lookup is different from a successful lookup that found nothing.

## Recovery scopes

| Scope | Behavior |
| --- | --- |
| Challenges | Validate list/entry responses before using them. Keep accepted invitations and cached rows on a failed refresh. The dock remains accessible even if the first load fails. Its panel offers Retry. |
| Direct messages | Validate threads, participants, messages and counts before updating state. Keep messages/drafts in the shared provider; retrying a failed panel does not discard the draft. Older-page failures have a local retry and preserve the reading position. Both the floating view and full inbox use the panel boundary. |
| Online players | Request errors and retries stay in the list on home and teacher pages. A rendering failure replaces the list only. |
| Room chat / voice | Independent rendering boundaries keep a chat or voice failure from unmounting the game connection. Room chat drafts live above its boundary. Board voice starts after successful room admission and stops on disconnect. Voice retry reconnects voice only. |
| Embedded games | Rocket and Wobble try Railway once on app-frame readiness timeout before offering manual retry. Other startup failures go straight to manual retry. Keep the canvas covered until a validated handshake and game state arrive. See [embedded game recovery](embedded-game-recovery.md). |
| Catalog / open rooms / saved sessions | Local errors with retry. Background request failures retain existing rows. Account changes clear account-scoped rows; stale responses cannot replace another account's session list. |
| Profile loading | Rejected requests settle the loading state. A failed refresh preserves the previous profile. An initial failure has a retry on protected routes instead of leaving home beneath a permanent loading overlay. |
| Room / invitation lookup | Failed requests have a retry. A transport failure is not labeled an invalid invitation. Successful empty lookups retain their normal unavailable/not-found behavior. |
| Any page | A route rendering error replaces that page, while shared widgets remain mounted. Retry recreates rejected React.lazy wrappers. Changing location or account clears the route boundary, so navigation is usable after an error. |
| App shell | The outer boundary remains a last resort for errors in the essential app/providers. It offers Retry; Home remains available even if the router itself failed. |

Request failures do not use rendering boundaries as normal control flow. Boundaries handle unexpected rendering and React lifecycle errors; async handlers still need their own catch/finally blocks. Retrying a page that owns a game connection can reconnect that game. Retrying a social widget or room-chat/voice panel leaves the game mounted.

An iframe navigation failure can display a browser error document without a
React exception. Its `load` event does not prove startup succeeded. Embedded
games need their own bounded readiness protocol, parent-owned fallback and
diagnostics; a React boundary alone cannot provide that recovery.

Challenge, inbox, and session-list polling use a retry gate: transient failures back off, and missing RPC/table/column responses pause automatic requests until an explicit retry. A schema mismatch cannot be repaired by retrying before the server migration is deployed. Malformed inbox/challenge responses are reported without logging payloads or message contents.

Boundary telemetry records `context.scope` plus the current route and component stack, using the current shell telemetry target. This distinguishes a page crash from a feature crash. The exact original exception behind a user's full-page error still requires its stack; a failed RPC alone does not establish that exception.

## Outdated assets and pending work

[Wrapped lazy imports](../apps/web/src/lib/lazyImport.ts) retry once after 150 ms. For recognized module fetch or CSS preload errors, the client then requests fresh root HTML without cache, with a four-second deadline. A different app entry under `/assets/` on the same route allows a refresh prompt. The user decides whether to risk losing unsaved progress. A session-storage marker limits accepted reloads to once per target entry per tab.

A failed check, unchanged entry, declined prompt or unavailable storage leaves the original error with the caller. The check covers [solo module imports](solo-game-integration.md) but does not recover arbitrary iframe or engine files. Keep pending saves in the mounted session during authentication recovery. Reloading can discard queued work.

The kid home page also checks the same HTML when it becomes visible after
at least 30 minutes hidden, provided the browser is online on return. There is no timer or startup check. If a
different entry is available, a dismissible banner offers a manual reload.
Leaving home discards pending results. Dismissal suppresses the same release
for the lifetime of this document and leaves import failure recovery available.

Wobble allows 20 seconds for initial room state and a single 90-second
deadline per disconnection after first state. Repeated socket closes do not
reset the deadline. Per-request timeouts and terminal errors still apply.
The server continues the race during a disconnection.

## Focused verification

Choose checks for the behavior changed. Documentation, labels and minor layout
edits do not require the browser recovery suites. Changes to request recovery,
iframe startup or draft preservation justify the corresponding focused fault
checks; full game suites are for changes that affect those games.

Unit checks: `npm test -w @playground/web -- src/lib/featureRecovery.test.ts src/lib/directMessages.test.ts`.

`node apps/web/tools/error-recovery-browser.mjs` injects failures into real app routes/widgets, with a stateful game stand-in. It checks missing migrations stop polling, malformed message responses stay local, feature retries preserve the game and DM draft, failed room/join/profile lookups recover, and navigation / rejected lazy-wrapper retries work in the same document. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` when using an existing Chromium installation. This is a recovery check, not a gameplay regression suite.
