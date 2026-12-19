import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { affectsWeb, decision } from "./ignore-vercel-build.mjs";

test("operational, backend, docs and standalone test changes skip", () => {
  for (const path of [
    "docs/diagnostics-coverage.md",
    "scripts/diagnostics-report.mjs",
    "scripts/diagnostics-report.test.mjs",
    "scripts/dev-app.mjs",
    "TODO.txt",
    "tmp/notes.md",
    ".github/workflows/session-checks.yml",
    "apps/web/tools/dm-browser.mjs",
    "apps/web/tools/ignore-vercel-build.test.mjs",
    "apps/web/test-results/output.json",
    "apps/web/src/game/voxel/README.md",
    "apps/classroom-server/src/index.ts",
    "apps/document-converter/Dockerfile",
    "apps/game-server/src/index.ts",
    "apps/voxel-server/src/index.ts",
    "packages/game-logic/src/chess.test.ts",
    "packages/observability/src/telemetryIngest.ts",
    "supabase/migrations/example.sql",
    "supabase/functions/import-bulk-kids/index.ts",
    "games/rocket-arena/client/tests/arena.test.ts",
    "games/wobble-rush/scripts/check-graphics.ts",
    "games/voxel/docs/architecture.md",
    "games/voxel/tools/browser-combat.ts",
  ])
    assert.equal(affectsWeb(path), false, path);
});

test("web, install, shared, hashed and unknown inputs build", () => {
  for (const path of [
    "apps/web/src/App.tsx",
    "apps/web/src/lib/importCsv.test.ts",
    "apps/web/public/docs/file.md",
    "apps/web/tools/buildWithGameFrames.mjs",
    "apps/web/tools/dev-proxy.ts",
    "apps/web/vercel.json",
    "apps/web/tools/ignore-vercel-build.mjs",
    "apps/web/vite.config.ts",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "patches/a.patch",
    "apps/voxel-server/package.json",
    "packages/observability/package.json",
    "packages/game-logic/src/registry.ts",
    "supabase/functions/_shared/grades.ts",
    "apps/game-server/src/gameVoiceToken.ts",
    "packages/observability/src/logger.ts",
    "packages/observability/src/error.ts",
    "packages/observability/src/processLifecycle.ts",
    "games/voxel/UPSTREAM.md",
    "games/voxel/release/input",
    "games/voxel/tools/verify-release.mjs",
    "games/rocket-arena/server/src/example.test.ts",
    "games/wobble-rush/src/docs/file.md",
    "games/wobble-rush/scripts/build.ts",
    "games/new-game/client.ts",
    "unrecognized/path",
  ])
    assert.equal(affectsWeb(path), true, path);
});

test("compare the entire deployment range and build on uncertain history", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "web-ignore-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: cwd },
      },
    ).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const write = (file) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), file);
  };
  git("init", "-q");
  write("apps/web/src/Main.tsx");
  const first = commit();
  write("docs/notes.md");
  const docs = commit();
  assert.equal(decision(first, cwd).skip, true);
  renameSync(join(cwd, "apps/web/src/Main.tsx"), join(cwd, "docs/moved.md"));
  const moved = commit();
  write("tmp/notes.md");
  const notes = commit();
  write("apps/web/public/deleted.js");
  const asset = commit();
  rmSync(join(cwd, "apps/web/public/deleted.js"));
  const head = commit();
  assert.equal(decision(asset, cwd).skip, false);
  assert.equal(decision(notes, cwd).skip, true);
  assert.equal(decision(docs, cwd).skip, false);
  assert.equal(decision(moved, cwd).skip, true);
  for (const sha of [undefined, "", "HEAD^", "0".repeat(40), head])
    assert.equal(decision(sha, cwd).skip, false);
});

test("Vite rejects a new lazy dependency hidden by the skip rules", async (t) => {
  const { build } = await import("vite");
  const { vercelInputs } = await import("./vercel-inputs.mjs");
  const root = mkdtempSync(join(tmpdir(), "web-import-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "main.js");
  const server = join(root, "apps/game-server/src");
  mkdirSync(server, { recursive: true });
  const bundle = () =>
    build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vercelInputs(root)],
      build: { write: false, rollupOptions: { input: entry } },
    });
  writeFileSync(entry, 'import("./apps/game-server/src/gameVoiceToken.ts")');
  writeFileSync(
    join(server, "gameVoiceToken.ts"),
    "export const voice = true;",
  );
  await bundle();
  writeFileSync(join(server, "gameVoiceToken.ts"), 'import "./newUtility.ts";');
  writeFileSync(join(server, "newUtility.ts"), "export const value = 1;");
  await assert.rejects(
    bundle(),
    /apps\/game-server\/src\/newUtility.ts, but Vercel skips/,
  );
});
