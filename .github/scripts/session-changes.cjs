const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');

const sharedPaths = [
  /^(packages\/(game-logic|observability)\/|supabase\/migrations\/|supabase\/config\.toml$)/,
  /^(package(-lock)?\.json$|apps\/game-server\/src\/gameVoiceToken\.ts$)/,
  /^apps\/web\/(package\.json|vite\.config\.ts)$/,
  /^apps\/web\/src\/(App\.tsx$|components\/(Protected|RecessEndingNotice)\.tsx$|pages\/(HomePage|PlayPage)\.tsx$)/,
  /^apps\/web\/src\/hooks\/(useAuth|usePlaygroundAccess|usePlaygroundUser|useMyPausedGames|useOpenGames|useGameNavigation|useChallengeDeparture)\./,
  /^apps\/web\/src\/lib\/(recessAccess|pausedSessionActions|embeddedGameRecovery|roomSessionSnapshot|realtimeRefresh|pollingRollback|supabase)\./,
  /^\.github\/(workflows\/session-checks\.yml$|scripts\/session-changes\.)/,
];

// Changes on either side of the Playground producer/report boundary need the
// PostgreSQL and web contracts, even if they do not affect the other runtimes.
const analyticsPaths = [
  /^apps\/web\/src\/lib\/(activityQueue|playgroundActivity|playgroundReports|adminStats|soloStartup|gameNavigation)\./,
  /^apps\/web\/src\/(components\/AdminStatsSection|pages\/AdminPage|game\/(lazyBoards|SoloGameContainer|.*SessionContainer|voxel\/(VoxelSurface|session-projection))|hooks\/use(Rocket|Wobble)Session)\./,
  /^supabase\/tests\/playground-analytics\.sql$/,
];

function selectChecks(files) {
  const shared = files.some(file => sharedPaths.some(pattern => pattern.test(file)));
  return {
    voxel: files.some(file =>
      /^(games\/voxel\/|apps\/voxel-server\/|apps\/web\/src\/game\/voxel\/|\.github\/workflows\/voxel\.yml$)/.test(file) ||
      /^apps\/web\/tools\/(game-logic-source|voxel-.*-browser)\.ts$/.test(file) ||
      /^packages\/game-logic\/src\/(index|playgroundActivity)\.ts$/.test(file)
    ),
    platform: shared || files.some(file =>
      file.startsWith('apps/game-server/') || analyticsPaths.some(pattern => pattern.test(file)) ||
      /^apps\/web\/src\/lib\/(authClock|serverClock|recessClock|sharedDeadlines)\./.test(file)
    ),
    rocket: shared || files.some(file => /^(games\/rocket-arena\/|apps\/web\/src\/(game\/Rocket|hooks\/useRocket|lib\/rocketProtocol))/.test(file)),
    wobble: shared || files.some(file => /^(games\/wobble-rush\/|apps\/web\/src\/(game\/Wobble|hooks\/useWobble|lib\/wobbleProtocol))/.test(file)),
  };
}

function changedFiles() {
  const { EVENT_NAME, BASE_SHA } = process.env;
  // Run all checks if there is no reliable base to compare with.
  if (EVENT_NAME === 'workflow_dispatch' || !/^[0-9a-f]{40}$/.test(BASE_SHA || '') || /^0+$/.test(BASE_SHA)) {
    return null;
  }
  try {
    const range = EVENT_NAME === 'pull_request' ? `${BASE_SHA}...HEAD` : `${BASE_SHA}..HEAD`;
    return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range], { encoding: 'utf8' }).split('\0');
  } catch (error) {
    console.warn('Could not compare changes; running all checks:', error.message);
    return null;
  }
}

if (require.main === module) {
  const files = changedFiles();
  const checks = files ? selectChecks(files) : { voxel: true, platform: true, rocket: true, wobble: true };
  const outputs = Object.entries(checks).map(([name, required]) => `${name}=${required}`);
  console.log(outputs.join('\n'));
  appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join('\n')}\n`);
}

module.exports = { selectChecks };
