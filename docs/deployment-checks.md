# Frontend deployment checks

The `Deployment checks` workflow publishes one commit status:
`Vercel - o-mplayground-game-server: checks`.
It stays pending until both push workflows, `Voxel runtime` and `Classroom service`,
finish successfully for the same commit and branch. A failed or canceled workflow
fails the gate. This covers runtime, resilience, image and classroom checks.
Required runtime checks retain engine/domain/Wasm, source/packaged integration,
SQL, school access/lifecycle, React desktop UI, inventory, combat, network recovery
and resource cleanup coverage. The three longer natural-world survival, TNT and
equipment journeys are deferred manual qualification in
[`voxel-qualification.yml`](../.github/workflows/voxel-qualification.yml).
Their script maintenance remains open; they do not gate this release.
The source workflows run on every push so a required status cannot be left waiting
for a workflow skipped by path filters. Voxel first checks changed paths and skips
its expensive jobs unless `games/voxel/`, `apps/voxel-server/`,
`apps/web/src/game/voxel/`, or the Voxel workflow/filter changes. Shared code and
other web integration changes do not trigger
those jobs; dispatch the workflow manually when those changes need Voxel coverage.
A failed or unavailable comparison runs the jobs conservatively. Manual Voxel
runs always execute the jobs.
The classroom pull-request workflow retains its path filter.

In the Vercel project, open **Settings → Build and Deployment → Deployment Checks**,
choose **Add Checks**, and require the status above. It will appear after the first
push containing this workflow. Keep automatic production-domain assignment enabled.
The workflow alone does not enable the Vercel setting.
After retrying failed CI on the same commit, rerun `Deployment checks` as well.

Vercel may build while CI runs. Deployment Checks hold production promotion and
domain assignment until the selected checks pass; they do not delay the build.
This does not add a production or preview deployment command, change branch
protection, or configure Railway services.

See [Vercel Deployment Checks](https://vercel.com/docs/deployment-checks).

## Manual rollout checks

These complement CI. Record the revision, deployment, test network and observed outcome for each check. Production behavior remains pending until verified on the deployed builds.

1. **Before deployment**, follow [embedded game deployment](embedded-game-deployment.md). Compare actual release files on Vercel and Railway from several regions and providers, including affected Russian networks where available. Test cold and warm loads, the prediction worker, config and sockets separately. A successful remote probe still needs a browser join check.
2. In a controlled candidate build, test matching releases, version skew and a blocked app frame. Check that only a readiness timeout triggers one automatic switch, the failed backup offers manual retry and admission happens once. Test a stale tab against a new build, including declining refresh and the reload guard.
3. **After deployment**, verify both games reach live state and reconnect. Compare frame and service origins with the expected release. Check [solo save recovery](solo-game-integration.md) and [classroom recovery](virtual_classrooms.md) including a delayed drawing acknowledgement.
4. **During busy use**, compare successful, failed and unresolved attempts with a comparable earlier window. Check Supabase latency, rejected saves and Voxel ownership losses. Separate repeated retries from distinct affected users. Record evidence and uncertainty before closing follow-ups or expanding asset fallback.
