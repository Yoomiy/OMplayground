import { authClockStorage } from "./authClock";
import { createClient } from "@supabase/supabase-js";
import { createServerClock } from "./serverClock";
import { afterEach, expect, it, vi } from "vitest";

function jwt(exp: number) {
  return "fixture." + btoa(JSON.stringify({ exp })) + ".fixture";
}

function memoryStore() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

// Keep stock behavior as a control for the web-only SDK opt-in.
// The server advances independently of the device. Only HTTP is simulated.
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  { corrected: false, offsetHours: 0, elapsedMinutes: 61, refreshes: 1, status: 200 },
  { corrected: false, offsetHours: -2, elapsedMinutes: 61, refreshes: 0, status: 401 },
  { corrected: false, offsetHours: 2, elapsedMinutes: 1, refreshes: 2, status: 200 },
  ...[-24, -2, 0, 2, 24].flatMap(offsetHours => [
    { corrected: true, offsetHours, elapsedMinutes: 1, refreshes: 0, status: 200 },
    { corrected: true, offsetHours, elapsedMinutes: 61, refreshes: 1, status: 200 },
  ]),
])("device $offsetHours h at minute $elapsedMinutes (server clock: $corrected)", async ({
  offsetHours, elapsedMinutes, refreshes, status, corrected,
}) => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  let serverSeconds = 1_800_000_000;
  const syncDevice = () => vi.setSystemTime((serverSeconds + offsetHours * 3600) * 1000);
  syncDevice();
  let refreshCount = 0;
  const clock = createServerClock();
  clock.observe(serverSeconds * 1000, performance.now());
  const tokens = new Map<string, number>();
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: { storage: corrected ? authClockStorage(memoryStore(), clock) : memoryStore(), autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/v1/token") {
          if (url.searchParams.get("grant_type") === "refresh_token") refreshCount++;
          const expires = serverSeconds + 3600;
          const token = jwt(expires);
          tokens.set("Bearer " + token, expires);
          return Response.json({
            access_token: token, refresh_token: "refresh-" + token,
            expires_in: 3600, expires_at: expires, token_type: "bearer",
            user: { id: "fixture" },
          });
        }
        if (url.pathname !== "/rest/v1/rpc/playground_access_snapshot") {
          throw new Error("Unexpected request " + url.pathname);
        }
        const bearer = new Headers(init?.headers).get("authorization") ?? "";
        return (tokens.get(bearer) ?? 0) > serverSeconds
          ? Response.json({})
          : Response.json({ message: "JWT expired" }, { status: 401 });
      },
    },
  });
  const login = await client.auth.signInWithPassword({ email: "test@example.org", password: "fixture" });
  expect(login.error).toBeNull();
  serverSeconds += elapsedMinutes * 60;
  vi.advanceTimersByTime(elapsedMinutes * 60000);
  syncDevice();
  for (let i = 0; i < 2; i++) {
    const result = await client.rpc("playground_access_snapshot");
    expect(result.status).toBe(status);
  }
  expect(refreshCount).toBe(refreshes);
});

it.each([-2, 2])("restores persisted expiry and runs the SDK timer at offset %i h", async offset => {
  vi.useFakeTimers();
  const now = 1_800_000_000;
  vi.setSystemTime((now + offset * 3600) * 1000);
  const clock = createServerClock();
  clock.observe(now * 1000, performance.now());
  const session = {
    access_token: jwt(now + 140), refresh_token: "previous", token_type: "bearer",
    expires_at: now + 140, expires_in: 3600, user: { id: "fixture" },
  };
  const storage = memoryStore();
  storage.setItem("clock-session", JSON.stringify(session));
  const refresh = vi.fn(async () => Response.json({
    ...session, access_token: jwt(now + 3630), refresh_token: "rotated", expires_at: now + 3630,
  }));
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: {
      storageKey: "clock-session",
      storage: authClockStorage(storage, clock),
    },
    global: { fetch: refresh },
  });
  try {
    expect((await client.auth.getSession()).data.session?.expires_at).toBe(now + 140 + offset * 3600);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).not.toHaveBeenCalled();
    // At 110 seconds left only the periodic refresh threshold has been met.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((await client.auth.getSession()).data.session?.access_token).toBe(jwt(now + 3630));
    expect(JSON.parse(storage.getItem("clock-session")!).expires_at).toBe(now + 3630);
  } finally {
    await client.auth.stopAutoRefresh();
  }
});

it("restores true expiry on writeback and skips unrelated storage", async () => {
  vi.useFakeTimers();
  const clock = createServerClock();
  const now = 1800000000;
  vi.setSystemTime(now * 1000 - 7200000);
  clock.observe(now * 1000, performance.now());
  const store = memoryStore();
  const adapter = authClockStorage(store, clock);
  const session = { access_token: jwt(now + 3600), expires_at: now + 3600, refresh_token: "a" };
  const raw = JSON.stringify(session);
  adapter.setItem("s", raw);
  const copy = JSON.parse((await adapter.getItem("s"))!);
  expect(copy.expires_at).toBe(now - 3600);
  adapter.setItem("s", JSON.stringify({ ...copy, user: { id: "updated" } }));
  expect(JSON.parse(store.getItem("s")!)).toEqual({ ...session, user: { id: "updated" } });
  for (const value of ["bad-json", '"verifier"', "null", '{"expires_at":10}']) {
    adapter.setItem("other", value);
    expect(await adapter.getItem("other")).toBe(value);
  }
  vi.setSystemTime(now * 1000 + 10000);
  expect(await adapter.getItem("s")).toBe(store.getItem("s"));
  adapter.removeItem("s");
  expect(await adapter.getItem("s")).toBeNull();
});

it("reads current storage synchronously even before the first clock sample", () => {
  const store = memoryStore();
  const raw = JSON.stringify({ access_token: jwt(1800000000), refresh_token: "a", expires_at: 1800000000 });
  store.setItem("s", raw);
  const adapter = authClockStorage(store, createServerClock());
  expect(adapter.getItem("s")).toBe(raw);
  store.removeItem("s");
  expect(adapter.getItem("s")).toBeNull();
});

it("bounds successful fast-clock refreshes without suppressing real expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const now = 1800000000;
  vi.setSystemTime((now + 7200) * 1000);
  const clock = createServerClock();
  const storage = authClockStorage(memoryStore(), clock);
  let count = 0;
  const session = () => ({
    access_token: jwt(now + 3600 + count), refresh_token: "rotation-" + count,
    expires_at: now + 3600 + count, expires_in: 3600, user: { id: "kid" }, token_type: "bearer",
  });
  storage.setItem("s", JSON.stringify(session()));
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: { storageKey: "s", storage, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async () => { count++; return Response.json(session()); } },
  });
  client.auth.onAuthStateChange((event, next) => { storage.observeAuth(event, next); });
  for (let i = 0; i < 12; i++) expect((await client.auth.getSession()).data.session).toBeTruthy();
  expect(count).toBe(2);
  vi.advanceTimersByTime(3600000);
  await client.auth.getSession();
  expect(count).toBe(3);
});

it("limits protection to rapid same-user refreshes, the exact token and the current login", () => {
  vi.useFakeTimers();
  const now = 1800000000;
  vi.setSystemTime((now + 7200) * 1000);
  const clock = createServerClock();
  const store = memoryStore();
  const adapter = authClockStorage(store, clock);
  const session = {
    access_token: jwt(now + 3600), refresh_token: "test", expires_at: now + 3600,
    expires_in: 3600, user: { id: "kid" }, token_type: "bearer",
  } as import("@supabase/supabase-js").Session;
  const refresh = () => adapter.observeAuth("TOKEN_REFRESHED", session);
  expect(refresh()).toBe(false);
  vi.advanceTimersByTime(10001);
  expect(refresh()).toBe(false);
  adapter.observeAuth("SIGNED_OUT", null);
  expect(refresh()).toBe(false);
  expect(refresh()).toBe(true);
  const raw = JSON.stringify(session);
  store.setItem("s", raw);
  expect(adapter.getItem("s")).not.toBe(raw);
  const other = JSON.stringify({ ...session, access_token: jwt(now + 3599), expires_at: now + 3599 });
  store.setItem("s", other);
  expect(adapter.getItem("s")).toBe(other);
  store.setItem("s", raw);
  clock.observe(Date.now(), performance.now());
  expect(adapter.getItem("s")).toBe(raw);
  expect(refresh()).toBe(false);
});

it("refreshes an expired saved session after sleep even if the server clock stopped", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const now = 1800000000;
  vi.setSystemTime(now * 1000);
  const clock = createServerClock();
  clock.observe(now * 1000, performance.now());
  const storage = authClockStorage(memoryStore(), clock);
  const session = (exp: number) => ({
    access_token: jwt(exp), expires_at: exp, expires_in: 3600,
    refresh_token: "refresh-" + exp, user: { id: "kid" }, token_type: "bearer",
  });
  storage.setItem("s", JSON.stringify(session(now + 3600)));
  const refreshed = session(now + 52 * 3600);
  const refresh = vi.fn(async () => Response.json(refreshed));
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: { storageKey: "s", storage, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: refresh },
  });
  await client.auth.getSession();
  expect(refresh).not.toHaveBeenCalled();
  vi.setSystemTime((now + 51 * 3600) * 1000);
  expect((await client.auth.getSession()).data.session?.access_token).toBe(refreshed.access_token);
  await client.auth.getSession();
  expect(refresh).toHaveBeenCalledOnce();
});
