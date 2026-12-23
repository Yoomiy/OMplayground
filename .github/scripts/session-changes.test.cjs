const assert = require('node:assert/strict');
const { test } = require('node:test');
const { selectChecks } = require('./session-changes.cjs');

test('shared access, session policy, and migrations trigger the small service checks', () => {
  for (const file of [
    'apps/web/src/components/Protected.tsx',
    'apps/web/src/hooks/usePlaygroundAccess.ts',
    'apps/web/src/lib/pausedSessionActions.ts',
    'apps/web/vite.config.ts',
    'packages/game-logic/src/recessSchedule.ts',
    'supabase/migrations/20261201162000_realtime_refresh_snapshots.sql',
  ]) {
    assert.deepEqual(selectChecks([file]), { voxel: false, platform: true, rocket: true, wobble: true }, file);
  }
});

test('runtime-only changes select the affected service and unrelated work selects none', () => {
  const none = { voxel: false, platform: false, rocket: false, wobble: false };
  for (const [file, check] of [
    ['apps/web/src/game/voxel/VoxelSessionContainer.tsx', 'voxel'],
    ['apps/web/tools/voxel-resilience-browser.ts', 'voxel'],
    ['apps/web/tools/voxel-controls-browser.ts', 'voxel'],
    ['apps/web/tools/game-logic-source.ts', 'voxel'],
    ['apps/game-server/src/lifecycle.ts', 'platform'],
    ['apps/web/src/hooks/useRocketSession.ts', 'rocket'],
    ['games/wobble-rush/src/platform/room.ts', 'wobble'],
  ]) {
    const producer = file.includes("Session");
    assert.deepEqual(selectChecks([file]), { ...none, platform: producer, [check]: true }, file);
  }
  assert.deepEqual(selectChecks(['docs/README.md']), none);
  for (const file of ['game/SoloGameContainer.tsx','game/voxel/VoxelSurface.tsx','game/lazyBoards.tsx',
    'game/GameSessionContainer.tsx','lib/soloStartup.ts','lib/activityQueue.ts','lib/playgroundReports.ts','components/AdminStatsSection.tsx'])
    assert.equal(selectChecks(['apps/web/src/'+file]).platform,true,file);
});

test('voxel browser imports are checked when the shared activity export changes', () => {
  for (const file of ['packages/game-logic/src/index.ts', 'packages/game-logic/src/playgroundActivity.ts']) {
    assert.equal(selectChecks([file]).voxel, true, file);
  }
});

test('clock-only changes run the platform contract tests', () => {
  for (const path of ['apps/web/src/lib/serverClock.ts',
    'apps/web/src/lib/authClock.test.ts', 'apps/web/src/lib/recessClock.test.ts']) {
    assert.deepEqual(selectChecks([path]), { platform: true, rocket: false, wobble: false, voxel: false });
  }
});
