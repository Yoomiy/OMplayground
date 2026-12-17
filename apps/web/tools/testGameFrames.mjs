import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../dist", import.meta.url));
const { chromium } = createRequire(new URL("../../../games/wobble-rush/package.json", import.meta.url))("@playwright/test");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--enable-unsafe-swiftshader"],
});
const sessionId = "00000000-0000-4000-8000-000000000001";
const app = "https://app.example.test";

try {
  for (const game of ["rocket", "wobble"]) {
    const [release] = await readdir(join(root, "games", game));
    const prefix = `/games/${game}/${release}/`;
    const html = await readFile(join(root, prefix, "index.html"), "utf8");
    const backend = html.match(/<meta name="game-service" content="([^"]+)"/)?.[1];
    assert.ok(backend && backend !== app);
    const page = await browser.newPage({ serviceWorkers: "block" });
    const requested = [];
    const sockets = [];
    // Fulfil all HTTP requests locally. Never send a test ticket to a real backend.
    page.on("pageerror", error => console.error(error.message));
    await page.exposeFunction("recordSocket", url => sockets.push(new URL(url)));
    await page.addInitScript(() => {
      window.WebSocket = class extends EventTarget {
        constructor(url) {
          super();
          window.recordSocket(String(url));
        }
        close() {}
      };
    });
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      requested.push(url);
      if (url.origin === backend && url.pathname === `/api/${game}/config`) {
        return route.fulfill({
          headers: { "Access-Control-Allow-Origin": app },
          json: { protocol: 1, version: 1, release, appOrigins: [app] },
        });
      }
      if (url.origin !== app) return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<body></body>" });
      if (!url.pathname.startsWith(prefix)) return route.abort();
      await route.fulfill({ path: join(root, url.pathname) });
    });
    await page.goto(app);
    await page.evaluate(({ game, prefix, sessionId }) => {
      const frame = document.createElement("iframe");
      frame.sandbox = "allow-scripts allow-same-origin allow-pointer-lock";
      const bridgeId = crypto.randomUUID();
      const params = new URLSearchParams({ embed: "1", sessionId, bridgeId, parentOrigin: location.origin });
      window.addEventListener("message", event => {
        if (event.source !== frame.contentWindow || event.origin !== location.origin ||
            event.data.bridgeId !== bridgeId || event.data.source !== game + "-frame") return;
        if (event.data.kind === "error") throw new Error(event.data.code);
        if (event.data.kind !== "ready" || window.launched) return;
        window.launched = true;
        frame.contentWindow.postMessage({
          source: "playground-app", version: 1, bridgeId, sessionId, kind: "launch", ticket: "fixture",
          reservation: { room: { name: "fixture", roomId: "room", processId: "fixture" }, sessionId: "seat" },
        }, location.origin);
      });
      frame.src = prefix + "index.html?" + params;
      document.body.append(frame);
    }, { game, prefix, sessionId });
    await page.waitForFunction(() => window.launched, null, { timeout: 25000 });
    for (let i = 0; i < 100 && !sockets.length; i++) await page.waitForTimeout(50);
    assert.equal(sockets[0]?.origin, backend.replace(/^https:/, "wss:"));
    assert.ok(requested.some(url => url.origin === backend && url.pathname === `/api/${game}/config`));
    assert.ok(requested.some(url => url.origin === app && url.pathname.endsWith(".js")));
    if (game === "rocket") assert.ok(requested.some(url => url.pathname.includes("prediction-worker-")));
    if (game === "wobble") assert.equal(sockets[0].pathname, "/app-ws/" + sessionId);
    console.log(`${game}: loaded static frame, received ready, verified backend WebSocket target via fixture`);
    await page.close();
  }
} finally {
  await browser.close();
}
