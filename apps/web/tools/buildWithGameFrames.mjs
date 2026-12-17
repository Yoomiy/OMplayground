import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";

const web = fileURLToPath(new URL("../", import.meta.url));
const env = loadEnv("production", web, "VITE_");
const frames = [];
const releases = {};
const npm = (cwd, args, extra = {}) => execFileSync("npm", args, {
  cwd, stdio: "inherit", env: { ...process.env, ...extra },
});

// Use the same lockfiles, release calculations and production builds as Railway.
// Leave plain web builds and local dev independent of both game toolchains.
for (const [game, directory, client, manifest] of [
  ["rocket", "rocket-arena", "client/dist", "server/dist/platform/build.json"],
  ["wobble", "wobble-rush", "dist/client", "dist/build.json"],
]) {
  const key = game.toUpperCase();
  const configured = env[`VITE_${key}_SERVICE_URL`]?.trim();
  releases[`VITE_${key}_FRAME_RELEASE`] = "";
  if (!configured || env.VITE_RAILWAY_GAME_FRAMES === "1") continue;
  const backend = new URL(configured);
  if (backend.protocol !== "https:" || backend.href !== backend.origin + "/")
    throw new Error(`Expected an HTTPS origin for ${game}`);
  const cwd = join(web, "../../games", directory);
  if (process.argv.includes("--install")) npm(cwd, ["ci", "--include=dev", "--no-audit", "--no-fund"]);
  npm(cwd, ["run", "build"], { ROCKET_TEST_HOOKS: "0" });
  const { release, testHooks } = JSON.parse(await readFile(join(cwd, manifest), "utf8"));
  if (testHooks || typeof release !== "string" || !/^(wobble-)?app-[a-f0-9]{16}$/.test(release))
    throw new Error(`Invalid ${game} build manifest`);
  releases[`VITE_${key}_FRAME_RELEASE`] = release;
  frames.push({ game, release, origin: backend.origin, source: join(cwd, client) });
}

npm(web, ["run", "build"], releases);
for (const { game, release, origin, source } of frames) {
  const target = join(web, "dist/games", game, release);
  await mkdir(join(target, "assets"), { recursive: true });
  const html = await readFile(join(source, "index.html"), "utf8");
  if (!html.includes("<head>") || !html.includes('src="./assets/'))
    throw new Error(`Expected relative frame assets for ${game}`);
  // The service origin is deployment configuration, never an iframe query parameter.
  await writeFile(join(target, "index.html"), html.replace("<head>",
    `<head>\n    <meta name="game-service" content="${origin}">`));
  await copyFile(join(source, "LICENSE"), join(target, "LICENSE"));
  for (const name of await readdir(join(source, "assets"))) {
    if (/\.(js|css|png)$/.test(name))
      await copyFile(join(source, "assets", name), join(target, "assets", name));
  }
  console.log(`Published local frame /games/${game}/${release}/index.html`);
}
