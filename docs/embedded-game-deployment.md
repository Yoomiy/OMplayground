# Rocket and Wobble on the web app origin

The Vercel project rooted at `apps/web` runs `npm --prefix ../.. run build:staging:web`.
For each configured HTTPS game service, the build installs that game's locked dependencies and runs its production build. Only the HTML, license, and browser assets go into the web output. The existing Railway services continue to own admission, APIs, sockets, game state and fallback frames.

- Keep `VITE_ROCKET_SERVICE_URL` and `VITE_WOBBLE_SERVICE_URL` pointing at their existing Railway origins. Keep the exact app origin in each service's `APP_ORIGINS`.
- When the configured service reports the bundled release, the frame loads from `/games/rocket/<release>/index.html` or `/games/wobble/<release>/index.html`. The release directory makes even Wobble's fixed asset filenames cacheable. Release IDs come from the game builds. Do not manually configure the frame release variables.
- The frame gets its API and socket origin from a build-time meta tag. Like the existing legacy games, these frames run as trusted code on the app origin and can access app storage. Keep frame code and dependencies under the same review as the main app. Keep checking the sender window, origin and bridge ID.
- If the app frame does not signal ready within 25 seconds, the parent retries once with a fresh bridge and config check on Railway. A failed backup shows the normal retry screen. Manual retry starts over. Join and connection failures never trigger a frame switch.
- During version skew, the app selects the matching Railway frame before mounting. Ordinary local development and unbundled web builds use the same fallback. To force Railway frames for both games, set `VITE_RAILWAY_GAME_FRAMES=1` and rebuild the web deployment. This switch cannot update tabs already open.

## Changing frame build inputs

When a frame starts importing, copying or hashing another file, follow the [web deployment dependency checklist](deployment-checks.md#when-adding-or-moving-a-build-dependency). The frame builds run separately from the web Vite graph. A backend-only edit can change a release ID and cause the app to fall back to Railway until the web build catches up.

## Verify a candidate

1. From a clean checkout with Node 24 and root dependencies installed, run `npm run build:staging:web` with both service URLs set. If all three game workspaces are already installed and the Voxel release is restored, `node apps/web/tools/buildWithGameFrames.mjs` skips reinstalling dependencies.
2. Run `node apps/web/tools/testGameFrames.mjs` with Playwright Chromium installed or set `CHROMIUM_PATH` to a local browser. This loads both built clients against mocked API and socket endpoints. It checks iframe readiness, Rocket's worker and socket addresses.
3. Before production rollout, compare regional downloads of the actual app assets and the existing Railway assets, including Rocket's prediction worker. Check backend configuration and WebSocket reachability separately.
4. Deploy the web app and both game services from the same revision. Verify the static frame URL, backend launch and an authenticated join and reconnect in each game. Check `frameOrigin`, `serviceOrigin`, `gameRelease` and `startupMs` in startup telemetry. A persistent Railway frame after rollout suggests release skew or disabled bundling.
