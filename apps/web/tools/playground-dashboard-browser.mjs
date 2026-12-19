// Run from the repository root. No network service or user data required.
import { createServer } from "vite";
import { chromium } from "../../../games/wobble-rush/node_modules/@playwright/test/index.mjs";
import assert from "node:assert/strict";
process.chdir(new URL("../", import.meta.url).pathname);
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:19035";
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "fixture";
const fixture = `
import {createRoot} from 'react-dom/client';
import {AdminStatsSection} from '/src/components/AdminStatsSection';
import {supabase} from '/src/lib/supabase';
import '/src/index.css';
const time=new Date().toISOString();
const kid={id:'k',kid:'k',username:'dana',name:'דנה',grade:'ב',state:'playing',game:'snake',a:time,b:time,seen:time,entered:time,duration:600,visits:2};
window.calls=[];
const interval=window.setInterval.bind(window);
window.setInterval=(callback,ms,...args)=>{
 if(ms===60000)window.liveRefresh=callback;
 return interval(callback,ms,...args);
};
supabase.rpc=(name,p)=>({abortSignal:async()=>{
 window.calls.push(p);
 return {data:{since:time,checked:time,online:4,kids:24,registered:80,returning:15,visits:30,duration:9100,peak:14,
 batches:40,samples:80,failures:2,dropped:1,count:1,rows:[kid],profile:kid,grades:[{grade:'א',kids:11},{grade:'ב',kids:13}],days:[{day:time.slice(0,10),kids:1}],
 curve:[1,3,14,8,2].map((n,i)=>({bucket:new Date(Date.now()+900000*i).toISOString(),n})),
 games:[{game:'snake',name:'נחש',players:9,plays:12,repeats:3,duration:2550,waiting:0,watchers:0,failures:1}]}};
}});
createRoot(document.getElementById("root")).render(<main className="mx-auto max-w-6xl p-5"><AdminStatsSection /></main>);
`;
const server = await createServer({
  server: { host: "127.0.0.1", port: 19035, strictPort: true },
  plugins: [
    {
      name: "dashboard-fixture",
      enforce: "pre",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url !== "/fixture.html") return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              req.url,
              '<!doctype html><html dir="rtl"><body><div id="root"></div><script type="module" src="/fixture.tsx"></script></body></html>',
            ),
          );
        });
      },
      resolveId(id) {
        if (id === "/fixture.tsx") return id;
      },
      load(id) {
        if (id === "/fixture.tsx") return fixture;
      },
    },
  ],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    headless: true,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://127.0.0.1:19035/fixture.html");
  await page.getByText("משחקים מובילים").waitFor();
  if (process.env.DASHBOARD_SCREENSHOT)
    await page.screenshot({
      path: process.env.DASHBOARD_SCREENSHOT,
      fullPage: true,
    });
  await page
    .getByRole("button", { name: "מחוברים עכשיו", exact: true })
    .click();
  await page.getByText("מחוברים · 4").waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    window.liveRefresh();
    delete document.hidden;
  });
  await page.getByRole("button", { name: "דנה" }).click();
  await page.getByText("ציר זמן").waitFor();
  await page.getByText("חזרה לרשימת הילדים").click();
  await page.getByText("משחק מוביל", { exact: true }).waitFor();
  await page.getByText("משחקים", { exact: true }).click();
  await page.getByText("פעילות במשחקים").waitFor();
  await page.getByText("סקירה", { exact: true }).click();
  await page.getByText("משחקים מובילים").waitFor();
  assert.deepEqual(
    await page.evaluate(() => window.calls.map((p) => p.p_view)),
    ["overview", "live", "kid", "kids", "games"],
  );
  await page.getByText("תקינות המערכת", { exact: true }).click();
  await page.getByText("שרת משחקים", { exact: true }).waitFor();
  await page.getByText("2 ניסיונות שנכשלו").waitFor();
  assert.deepEqual(errors, []);
  console.log("Dashboard navigation and cache passed");
} finally {
  await browser?.close();
  await server.close();
}
