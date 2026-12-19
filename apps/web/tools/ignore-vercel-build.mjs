// Vercel runs this before npm ci. Use only Git and Node built-ins.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// Skip known non-inputs only. See docs/deployment-checks.md for the dependency map.
export function affectsWeb(path) {
  // npm ci installs every workspace. The game frame hashes include shared server code.
  if (/^(apps|packages)\/[^/]+\/package\.json$/.test(path)) return true;
  if (path === "apps/game-server/src/gameVoiceToken.ts") return true;
  if (
    /^packages\/observability\/src\/(logger|error|processLifecycle)\.ts$/.test(
      path,
    )
  )
    return true;
  if (path.startsWith("supabase/functions/_shared/")) return true;

  if (
    /^(docs|tmp|\.github|\.agents|\.antigravitycli|\.codex|\.cursor|\.vscode)\//.test(
      path,
    )
  )
    return false;
  if (
    /^([^/]+\.md|TODO\.txt|\.env\.example|\.codexignore|\.cursorignore)$/.test(
      path,
    )
  )
    return false;
  if (/^scripts\/(dev-|check-|diagnostics-report\.|[^/]+\.test\.)/.test(path))
    return false;
  if (
    /^apps\/(classroom-server|document-converter|game-server|voxel-server)\//.test(
      path,
    )
  )
    return false;
  if (/^(packages\/observability|supabase)\//.test(path)) return false;

  // Tailwind scans even test files in web/src. Public files are copied as-is.
  if (/^apps\/web\/(test-results\/|\.env\.example$|src\/.*\.md$)/.test(path))
    return false;
  if (
    /^apps\/web\/tools\/(.*-browser\.(mjs|ts)|testGameFrames\.mjs|voxel-livekit-probe\.ts|ignore-vercel-build\.test\.mjs)$/.test(
      path,
    )
  )
    return false;
  if (
    /^packages\/game-logic\/(src\/__tests__\/|src\/.*\.test\.ts$|jest\.config\.cjs$)/.test(
      path,
    )
  )
    return false;

  // Do not exclude files inside hashed source directories or Voxel's UPSTREAM.md.
  const game = /^games\/(rocket-arena|wobble-rush|voxel)\/(.*)$/.exec(path);
  if (game) {
    const relative = game[2];
    if (/^(docs|tests)\//.test(relative)) return false;
    if (
      [
        "README.md",
        "DEPLOYMENT.md",
        "Dockerfile",
        "Dockerfile.dockerignore",
        "railway.toml",
        ".dockerignore",
        ".env.example",
        ".env.app.example",
      ].includes(relative)
    )
      return false;
  }
  if (
    /^games\/rocket-arena\/(client|server|shared|simulation)\/tests\//.test(
      path,
    )
  )
    return false;
  if (/^games\/(rocket-arena|wobble-rush)\/scripts\/check-/.test(path))
    return false;
  if (/^games\/voxel\/tools\/(benchmark|browser|check)-/.test(path))
    return false;
  return true;
}

export function decision(
  previous,
  cwd = new URL("../../../", import.meta.url),
) {
  const build = (reason) => ({ skip: false, reason });
  if (!/^[0-9a-f]{40}$/i.test(previous ?? ""))
    return build("Missing previous deployment SHA");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    // Allow deliberate same-commit redeploys, e.g. after changing environment settings.
    if (git("rev-parse", "HEAD").trim() === previous.toLowerCase())
      return build("Same revision redeploy");
    // --no-renames checks both sides of moves, including moves out of build inputs.
    const paths = git(
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      previous,
      "HEAD",
      "--",
    )
      .split("\0")
      .filter(Boolean);
    const input = paths.find(affectsWeb);
    return input
      ? build("Web input changed: " + JSON.stringify(input))
      : {
          skip: true,
          reason: "No web inputs changed since the last successful deployment",
        };
  } catch {
    return build("Git comparison unavailable");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { skip, reason } = decision(process.env.VERCEL_GIT_PREVIOUS_SHA);
  console.log(`${skip ? "Skip" : "Build"}: ${reason}`);
  process.exitCode = skip ? 0 : 1;
}
