# Solo game integration

Iframe solo games use a compact Home bar and fit the play area into the visible browser viewport. The iframe and its frame have the same visible bounds, with the Playground theme visible around them. The game keeps its own background inside the iframe. Native React solo games use the regular desktop shell.

## Register the game

1. Add the component to `SOLO_LOADERS` in `SoloGameContainer.tsx` under the key used by `/solo/:gameKey`. [Solo game routes and loaders](../apps/web/src/game/SoloGameContainer.tsx)
2. For an iframe game, include its route key and any route aliases in `IFRAME_SOLO_GAME_KEYS`. This selects the viewport layout when play starts. For a game using the existing Wasm teardown protocol, register the key in `LEGACY_WASM_GAME_KEYS`, which the iframe set already includes. Pass the matching `wasmGameKey` to `SoloGameFrame` to put the teardown marker on the iframe. [Wasm teardown](../apps/web/src/game/legacyWasmTeardown.ts)
3. Wrap `SoloGameFrame` in a `section` with `className="solo-game-embed"` and `dir="ltr"`. Keep any title, instructions, and fullscreen button in `solo-game-toolbar` above the frame. Request fullscreen on the section so the toolbar stays available and the same iframe resizes without reloading. Pass `iframeRef` when the save or readiness bridge needs to address the iframe. [Ball2Box wrapper](../apps/web/src/games-solo/Ball2BoxSolo.tsx)

## Choose the viewport

| Game behavior | `SoloGameFrame` props | Existing example |
| --- | --- | --- |
| The engine resizes its canvas and the game has a designed aspect ratio | Pass `viewport={[width, height]}` using the game's configured dimensions. The iframe resizes to the largest rectangle that fits at that ratio. | [Ball2Box](../apps/web/src/games-solo/Ball2BoxSolo.tsx) uses `720 × 1280`. |
| The game needs a fixed internal viewport for its canvas, layout, or input coordinates | Pass `viewport={[width, height]}` and `fixedViewport`. The iframe keeps those internal dimensions and scales proportionally on screen. Size it to include the game's controls and menus used during play. | [2048](../apps/web/src/games-solo/Game2048Solo.tsx) uses `540 × 740`. |
| The game adapts to the available width and height | Omit `viewport` and `fixedViewport`. The iframe fills the available play area. | [Octogone](../apps/web/src/games-solo/OctogoneSolo.tsx) |

Use the game's export settings or measure its usable layout to choose the dimensions. Let `SoloGameFrame` handle sizing in regular and fullscreen play. The shared styles use the visible browser height and keep the surrounding area transparent. If the iframe itself scrolls or clips gameplay, adjust the game document or its configured viewport so the full play area remains accessible. [Shared frame](../apps/web/src/games-solo/SoloGameFrame.tsx) · [Layout styles](../apps/web/src/game/soloGameViewport.css)

## Verify the layout

- Open the actual `/solo/:gameKey` route at desktop, narrow portrait, and short landscape sizes. Resize during play and check that the iframe edges follow the frame, the entire play area and controls are visible, and gameplay has no nested scrollbars.
- Check light and dark mode and enter and exit fullscreen when the game offers it. The surrounding area should follow the theme and the game should keep its current state.
- Use the game's supported inputs, especially pointer and touch on a scaled frame. Check Home navigation and, where supported, saved-game resume and restart.

For compiled exports, follow the [Wasm import skill](../.agents/skills/playground-import-wasm-game/SKILL.md) for export, bridge, and catalog wiring.

## Startup and saved progress

The container looks up the save before starting the game. With a saved row, separate time waiting for the player's resume decision from loading time. A failed save lookup offers retry before starting a blank game. Individual imports use [guarded refresh](error-recovery.md) and offer local retry after rejection. A module retry keeps the resume choice and skips another save lookup.

Search game-server client logs for `Solo game startup`. Group by `context.attemptId`. A manual retry points to the previous attempt via `retryOf`. The `startupMs` values are elapsed milliseconds from attempt creation. Measure module import from `moduleStart` to `module`. The gap after `save` can include user choice. `moduleRetry` marks the automatic import retry.

| Mode | Meaning of `SOLO_STARTUP_OBSERVED` |
| --- | --- |
| `native` | React mounted the game component. |
| `document` | Alge's Escapade or HexGL fired iframe load. An error document can also fire load. |
| `bridge` | The intended frame sent `solo-ready` for the expected game. |
| `godot` | The engine startup promise resolved. The restore bridge can signal earlier. |

Count one `SOLO_STARTUP_STARTED` per attempt, including module-only retries. Link manual retries with `retryOf`. Keep these outcomes separate when measuring playability. `SOLO_STARTUP_DELAYED` fires at most once after 25 seconds in a monitored stage and permits late completion. Resume choice has no timer. Match a subsequent observation, `SOLO_STARTUP_FAILED` or `SOLO_STARTUP_EXITED` to the same attempt. Missing outcomes remain unknown. For Godot imports preserve the engine signals in the HTML wrapper and verify them separately from the [restore bridge](../.agents/skills/playground-import-wasm-game/SKILL.md).

Run `node apps/web/tools/solo-startup-browser.mjs` with Playwright Chromium or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE`. The fixture uses real wrapper HTML and a stub engine. Verify actual Wasm startup on cold and warm caches during rollout.

Periodic and iframe saves share a [serialized queue](../apps/web/src/lib/soloSaveQueue.ts) per mounted account and game. On an expired JWT the queue checks for a replacement session and attempts refresh if needed. It pauses writes with the rejected token until a different token arrives. Newer snapshots of the same kind can supersede pending writes. The queue lives in memory. Leaving, reloading or changing accounts can discard pending work. Solo drawing has a separate local draft store.

For rollout validation, suspend a tab, resume with expired credentials and test refresh from another tab. Confirm the unsaved warning clears after persistence and reopen the game to verify the latest state. A successful token refresh alone cannot establish that the snapshot was saved.
