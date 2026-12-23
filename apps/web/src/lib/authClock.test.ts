import { createClient } from "@supabase/supabase-js";
import { afterEach, expect, it, vi } from "vitest";

// Characterize the stock client separately from any app-level clock correction.
// The server advances independently of the device. Only HTTP is simulated.
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  { offsetHours: 0, elapsedMinutes: 61, refreshes: 1, status: 200 },
  { offsetHours: -2, elapsedMinutes: 61, refreshes: 0, status: 401 },
  { offsetHours: 2, elapsedMinutes: 1, refreshes: 2, status: 200 },
])("stock client with device offset $offsetHours h", async ({
  offsetHours, elapsedMinutes, refreshes, status,
}) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let serverSeconds = 1_800_000_000;
  const syncDevice = () => vi.setSystemTime((serverSeconds + offsetHours * 3600) * 1000);
  syncDevice();
  let refreshCount = 0;
  const tokens = new Map<string, number>();
  const client = createClient("https://fixture.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/v1/token") {
          if (url.searchParams.get("grant_type") === "refresh_token") refreshCount++;
          const expires = serverSeconds + 3600;
          const token = "fixture-" + tokens.size;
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
  syncDevice();
  for (let i = 0; i < 2; i++) {
    const result = await client.rpc("playground_access_snapshot");
    expect(result.status).toBe(status);
  }
  expect(refreshCount).toBe(refreshes);
});
