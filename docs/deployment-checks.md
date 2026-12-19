# Frontend deployment checks

The `Deployment checks` workflow publishes one commit status:
`Vercel - o-mplayground-game-server: checks`.
It stays pending until `voxel.yml`, `classroom.yml` and `session-checks.yml`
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

## Which changes need a web deployment?

[Web configuration](../apps/web/vercel.json) runs the [path check](../apps/web/tools/ignore-vercel-build.mjs) from `apps/web` before dependency installation. It compares the last successful deployment on the branch (`VERCEL_GIT_PREVIOUS_SHA`) with the current Git tree. One relevant change anywhere in the range triggers a build. Moves check both paths. First deployments, same-revision redeploys, unavailable history and unclassified paths build conservatively.

| Area | Can skip when changed alone | Keep building for |
| --- | --- | --- |
| Repository | Docs, root Markdown, TODO, tmp, GitHub workflows, editor and agent settings, diagnostics, dev and check scripts | Root dependency files, patches, workspace package manifests, TypeScript config and new tooling outside known exclusions |
| Web | Standalone browser harnesses, test results, source Markdown and the selector test | Vite, entry HTML, public assets, build tools, Vercel configuration and the selector itself. Tailwind scans all source TS and TSX, including tests. |
| Other apps | Classroom, document converter, Voxel server and board server implementation | Workspace manifests and `apps/game-server/src/gameVoiceToken.ts`, which both game frame builds read |
| Packages | Game logic tests, unrelated observability code | Game logic source, observability's `logger.ts`, `error.ts` and `processLifecycle.ts`, and workspace manifests |
| Supabase | SQL, migrations, config and standalone functions | `functions/_shared/` because AdminPage imports grades |
| Games | Standalone test folders, docs, container settings and selected check tools | Game sources including hashed server files, frame build inputs, Voxel snapshot, inventory and verification tools. Even Voxel's `UPSTREAM.md` is verified. |

### When adding or moving a build dependency

Before merging a new import, copy step, release hash input or build script, check whether **a later change to that file alone** would trigger a deployment. The commit adding the import may build successfully just because the importer changed.

1. Check the dependency and any files it reads against `affectsWeb`. If a rule skips them, add a narrow exception before that rule. Update the table above and add a regression case for the dependency changing alone.
2. Run `node apps/web/tools/ignore-vercel-build.test.mjs` from the repository root. The Git tests cover multiple commits, moves and deletions. The Vite test introduces a transitive dependency through a lazy import.
3. Verify the relevant production build. The [Vite guard](../apps/web/tools/vercel-inputs.mjs) runs during web and worker builds. It fails the build with the path of any repository module Vite parses that the selector would skip. It cannot run when Vercel already skipped a build. Check inputs outside that graph manually, including configuration, files read directly from disk, CSS scans, and the separate Rocket, Wobble and Voxel build scripts.

To simulate Vercel locally from `apps/web`, run `VERCEL_GIT_PREVIOUS_SHA=$(git rev-parse HEAD^) node tools/ignore-vercel-build.mjs`. This checks the last committed change only. Exit 0 skips and 1 builds.

The [ignored build step](https://vercel.com/docs/project-configuration/project-settings#ignored-build-step) can leave a canceled deployment in Vercel and consume deployment quota. It does not disable GitHub Actions or Railway. The first push adding the selector changes build inputs and should build. Check the next docs-only push for a skip and verify a subsequent web change still builds.

## Manual rollout checks

These complement CI. Record the revision, deployment, test network and observed outcome for each check. Production behavior remains pending until verified on the deployed builds.

1. **Before deployment**, follow [embedded game deployment](embedded-game-deployment.md). Compare actual release files on Vercel and Railway from several regions and providers, including affected Russian networks where available. Test cold and warm loads, the prediction worker, config and sockets separately. A successful remote probe still needs a browser join check.
2. In a controlled candidate build, test matching releases, version skew and a blocked app frame. Check that only a readiness timeout triggers one automatic switch, the failed backup offers manual retry and admission happens once. Test a stale tab against a new build, including declining refresh and the reload guard.
3. **After deployment**, verify both games reach live state and reconnect. Compare frame and service origins with the expected release. Check [solo save recovery](solo-game-integration.md) and [classroom recovery](virtual_classrooms.md) including a delayed drawing acknowledgement.
4. **During busy use**, compare successful, failed and unresolved attempts with a comparable earlier window. Check Supabase latency, rejected saves and Voxel ownership losses. Separate repeated retries from distinct affected users. Record evidence and uncertainty before closing follow-ups or expanding asset fallback.
