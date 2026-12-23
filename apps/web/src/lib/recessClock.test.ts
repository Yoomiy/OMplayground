import { afterEach, expect, it, vi } from "vitest";
import { accessAfterCheck } from "./recessAccess";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase", () => ({ supabase: { rpc } }));

const windows = [{ day_of_week: 2, start_time: "10:00", end_time: "10:20", is_active: true }];
async function check(instant: string, skewHours: number, serverTime = true) {
  const ms = Date.parse(instant);
  vi.useFakeTimers();
  vi.setSystemTime(ms + skewHours * 3600000);
  rpc.mockReturnValue({
    abortSignal: async () => ({ data: {
      profile: { is_active: true, role: "kid", grade: "1", gender: "boy" },
      defaultWindows: windows, classSchedule: null,
      ...(serverTime ? { serverNowMs: ms } : {})
    } })
  });
  return (await import("./recessAccess")).getPlaygroundAccessSnapshot("kid");
}
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); vi.resetModules(); });

it.each([-2, 0, 3])("opens at 10:00 Jerusalem with %i hours of clock skew", async skew => {
  const { result } = await check("2026-12-22T08:00:00Z", skew);
  expect(result).toMatchObject({ allowed: true, expiresAt: Date.parse("2026-12-22T08:19:00Z") });
  expect(accessAfterCheck(null, result).allowed).toBe(true);
  vi.advanceTimersByTime(19 * 60000);
  expect(accessAfterCheck(result, { allowed: false, reason: "profile_error", message: "" }).allowed).toBe(false);
});

it("does not reopen after recess when the device is two hours slow", async () => {
  const { result } = await check("2026-12-22T10:05:00Z", -2);
  expect(result).toMatchObject({ allowed: false, reason: "outside_recess" });
});

it("uses Jerusalem daylight time for opening and the one-minute cutoff", async () => {
  const { result } = await check("2026-06-23T06:59:59Z", 2);
  expect(result).toMatchObject({ allowed: false, opensAt: Date.parse("2026-06-23T07:00:00Z") });
  expect((await check("2026-06-23T07:18:59Z", -2)).result.allowed).toBe(true);
  expect((await check("2026-06-23T07:19:00Z", -2)).result.allowed).toBe(false);
});

it("handles a previous deployment without a server timestamp", async () => {
  expect((await check("2026-12-22T08:05:00Z", 0, false)).result.allowed).toBe(true);
});

it("ignores a wall-clock adjustment while a game is open", async () => {
  const { result } = await check("2026-12-22T08:05:00Z", 0);
  vi.setSystemTime(Date.now() + 3 * 3600000);
  expect(accessAfterCheck(null, result).allowed).toBe(true);
  vi.advanceTimersByTime(14 * 60000);
  expect(accessAfterCheck(null, result).allowed).toBe(false);
});

it("uses an existing server sample when the RPC omits its clock", async () => {
  vi.useFakeTimers();
  const { serverClock } = await import("./serverClock");
  serverClock.observe(Date.parse("2026-12-22T08:05:00Z"), performance.now());
  expect((await check("2026-12-22T08:05:00Z", -2, false)).result.allowed).toBe(true);
});
