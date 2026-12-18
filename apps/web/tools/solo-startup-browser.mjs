// Local-only startup checks. The wrapper and Godot HTML are real, the engine and APIs are fixtures.
import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "../../../games/wobble-rush/node_modules/@playwright/test/index.mjs";

const root = new URL("../", import.meta.url).pathname;
process.chdir(root);
const fixture = `
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import SoloGameContainer from "/src/game/SoloGameContainer";
window.logs = [];
window.reads = 0;
const root = createRoot(document.getElementById("root"));
window.leave = () => root.unmount();
root.render(<StrictMode><MemoryRouter initialEntries={["/solo/ball2box"]}><Routes>
  <Route path="/solo/:gameKey" element={<SoloGameContainer />} />
</Routes></MemoryRouter></StrictMode>);
`;
const mocks = new Map([
  ["/fixture.tsx", fixture],
  ["@/hooks/useAuth", "export const useAuth = () => ({ user: { id: 'fixture' } });"],
  ["@/components/KidDesktopShell", "export const KidDesktopShell = () => null, desktopPanelClass = () => '';"],
  ["@/utils/telemetry", "export const reportTelemetry = entry => window.logs.push(entry.context), reportCaughtError = () => {};"],
  ["@/lib/supabase", "export const supabase = { rpc: async () => ({}) };"],
  ["@/lib/soloGameSaves", `
    export async function getSoloGameSave() {
      window.reads++;
      if (location.search === "?save" && !window.recovered) throw new Error("private");
      return null;
    }
    export const upsertSoloGameSave = () => {}, deleteSoloGameSave = () => {}, mergeBestScores = () => {};
  `],
]);
const server = await createServer({
  root, configFile: false, resolve: { alias: [{ find: /^@\/(?!hooks\/useAuth|components\/KidDesktopShell|utils\/telemetry|lib\/(supabase|soloGameSaves))/, replacement: root + "src/" }] },
  esbuild: { jsx: "automatic" },
  cacheDir: "node_modules/.vite-solo",
  optimizeDeps: { noDiscovery: true, include: ["react", "react-dom/client", "react-router-dom", "react/jsx-dev-runtime"] },
  server: { host: "127.0.0.1", port: 19036, strictPort: true },
  plugins: [{
    name: "solo-fixture",
    resolveId(id) { if (mocks.has(id)) return id; },
    load(id) { return mocks.get(id); },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url.startsWith("/fixture.html")) return next();
        res.setHeader("Content-Type", "text/html");
        res.end('<div id="root"></div><script type="module" src="/fixture.tsx"></script>');
      });
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const url = "http://127.0.0.1:19036/fixture.html";
  let mode = "success";
  await page.route("**/legacy/ball2box/index.js", route => route.fulfill({
    contentType: "application/javascript",
    body: `class Engine {
      static isWebGLAvailable() { return true }
      startGame() {
        return new Promise((resolve, reject) => setTimeout(() => {
          if ("${mode}" === "fail") reject(new Error("private"));
          if ("${mode}" === "success") resolve();
        }, 200));
      }
    }`,
  }));
  const retry = page.getByRole("button", { name: "נסו שוב" });
  const logs = () => page.evaluate(() => window.logs.filter(l => l.event !== "SOLO_STARTUP_STARTED"));
  const waitForOutcomes = count => page.waitForFunction(n =>
    window.logs?.filter(l => l.event !== "SOLO_STARTUP_STARTED").length === n, count);
  await page.goto(url + "?save");
  await retry.waitFor();
  assert.equal((await logs())[0].code, "SAVE_LOOKUP_FAILED");
  await page.evaluate(() => { window.recovered = true; });
  await retry.click();
  await waitForOutcomes(2);
  const [first, recovered] = await logs();
  assert.equal(recovered.retryOf, first.attemptId);
  const starts = () => page.evaluate(() => window.logs.filter(l => l.event === "SOLO_STARTUP_STARTED").map(l => l.attemptId));
  assert.deepEqual(await starts(), [first.attemptId, recovered.attemptId]);
  assert.equal(recovered.stage, "engine");
  assert.ok(recovered.startupMs.engine >= recovered.startupMs.bridge);
  mode = "fail";
  await page.goto(url);
  await waitForOutcomes(1);
  assert.equal((await logs())[0].code, "ENGINE_START_FAILED");
  assert.ok(!JSON.stringify(await logs()).includes("private"));

  mode = "pending";
  await page.goto(url);
  await page.locator("iframe").waitFor({state: "attached"});
  await page.evaluate(() => window.leave());
  assert.equal((await logs())[0].event, "SOLO_STARTUP_EXITED");
  await page.route("**/games-solo/Ball2BoxSolo.tsx*", route => route.abort());
  await page.goto(url);
  await retry.waitFor();
  assert.equal((await logs())[0].code, "MODULE_IMPORT_FAILED");
  const reads = await page.evaluate(() => window.reads);
  await retry.click();
  await waitForOutcomes(2);
  const [blocked, again] = await logs();
  assert.equal(again.retryOf, blocked.attemptId);
  assert.deepEqual(await starts(), [blocked.attemptId, again.attemptId]);
  assert.equal(await page.evaluate(() => window.reads), reads);
  assert.deepEqual(errors, []);
  console.log("Solo startup browser checks passed");
} finally {
  await browser?.close();
  await server.close();
}
