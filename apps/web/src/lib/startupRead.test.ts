import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { authClockStorage } from "./authClock";

const { getSession, report } = vi.hoisted(() => ({ getSession: vi.fn(), report: vi.fn() }));
vi.mock("./supabase", () => ({ supabase: { auth: { getSession } } }));
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: report }));
const expired = { error: { code: "PGRST303", message: "JWT expired" } };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

it("recovers concurrent startup reads after a late sample with one SDK refresh", async () => {
  const { serverClock } = await import("./serverClock");
  const { startupRead } = await import("./startupRead");
  const now = 1800000000;
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.setSystemTime((now - 7200) * 1000);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const stop = serverClock.install("/health", vi.fn());
  const token = (exp: number) => "fixture." + btoa(JSON.stringify({ exp })) + ".jwt";
  const session = (exp: number) => ({
    access_token: token(exp), refresh_token: "test", user: { id: "kid" },
    expires_at: exp, expires_in: 3600, token_type: "bearer",
  });
  const values = new Map<string, string>([["s", JSON.stringify(session(now - 60))]]);
  const storage = authClockStorage({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
  }, serverClock);
  let refreshes = 0;
  let failures = 0;
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: { storageKey: "s", storage, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async (url, init) => {
      if (String(url).includes("/auth/v1/token")) {
        refreshes++;
        return Response.json(session(now + 3600));
      }
      if (new Headers(init?.headers).get("authorization") === "Bearer " + token(now + 3600))
        return Response.json({});
      failures++;
      return Response.json(expired.error, { status: 401 });
    } },
  });
  getSession.mockImplementation(() => client.auth.getSession());
  const reads = (["access", "profile", "admin", "invitations"] as const).map(op =>
    startupRead("kid", op, () => client.rpc("fixture")));
  await vi.waitFor(() => expect(failures).toBe(4));
  expect(refreshes).toBe(0);
  serverClock.observe(now * 1000, performance.now());
  expect((await Promise.all(reads)).map(r => r.status)).toEqual([200, 200, 200, 200]);
  expect(refreshes).toBe(1);
  expect(report).toHaveBeenCalledTimes(4);
  stop();
});

it.each([null, { user: { id: "other" } }])("skips retry after logout or account switch %j", async session => {
  const { serverClock } = await import("./serverClock");
  const { startupRead } = await import("./startupRead");
  serverClock.observe(Date.now(), performance.now());
  getSession.mockResolvedValue({ data: { session } });
  const read = vi.fn().mockResolvedValue(expired);
  expect(await startupRead("kid", "profile", read)).toBe(expired);
  expect(read).toHaveBeenCalledOnce();
  expect(report.mock.calls[0][0].context.outcome).toBe("noSession");
});

it("never loops or retries unrelated failures", async () => {
  const { serverClock } = await import("./serverClock");
  const { startupRead } = await import("./startupRead");
  const read = vi.fn().mockResolvedValue(expired);
  await startupRead("kid", "access", read);
  expect(report.mock.calls[0][0].context.outcome).toBe("noClock");
  serverClock.observe(Date.now(), performance.now());
  getSession.mockResolvedValue({ data: { session: { user: { id: "kid" } } } });
  await startupRead("kid", "access", read);
  expect(report.mock.calls[1][0].context.outcome).toBe("failed");
  read.mockResolvedValue({ error: { code: "PGRST303", message: "Invalid token" } });
  await startupRead("kid", "access", read);
  expect(read).toHaveBeenCalledTimes(4);
  expect(getSession).toHaveBeenCalledOnce();
});
