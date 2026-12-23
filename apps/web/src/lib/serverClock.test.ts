import { afterEach, expect, it, vi } from "vitest";
import { createServerClock } from "./serverClock";

const epoch = 1_800_000_000_000;
const sample = (serverNowMs: number) => Response.json({ serverNowMs });

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(epoch - 7200000);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const report = vi.fn();
  const clock = createServerClock();
  const install = () => clock.install("/health", report);
  return { clock, fetch, report, install };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("estimates transit, ignores wall jumps and rejects old or invalid samples", () => {
  const { clock } = setup();
  expect(clock.now()).toBeUndefined();
  vi.advanceTimersByTime(200);
  expect(clock.observe(epoch, 100)).toBe(true);
  vi.setSystemTime(epoch + 86400000);
  vi.advanceTimersByTime(300);
  expect(clock.observe(epoch - 500, 0)).toBe(false);
  expect(clock.observe("bad", 300)).toBe(false);
  expect(clock.observe(epoch, 600)).toBe(false);
  expect(clock.now()).toBe(epoch + 350);
});

it("bootstraps without credentials and prefers a concurrent RPC over a late health response", async () => {
  const { clock, fetch, report, install } = setup();
  fetch.mockResolvedValue(sample(epoch - 10000));
  install();
  clock.observe(epoch, performance.now());
  await clock.sync();
  expect(clock.now()).toBe(epoch);
  expect(fetch).toHaveBeenCalledWith("/health", expect.objectContaining({
    credentials: "omit", cache: "no-store",
  }));
  expect(report).toHaveBeenCalledWith("skew", -120);
});

it("coalesces wake events, reports skew once and does not poll", async () => {
  const { clock, fetch, report, install } = setup();
  fetch.mockResolvedValueOnce(sample(epoch)).mockResolvedValueOnce(sample(epoch + 3600000));
  const stop = install();
  await clock.sync();
  vi.advanceTimersByTime(15000);
  window.dispatchEvent(new Event("focus"));
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 3585000);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  await clock.sync();
  expect(clock.now()).toBe(epoch + 3600000);
  expect(report).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(86400000);
  stop();
  window.dispatchEvent(new Event("online"));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("recovers from a legacy endpoint on reconnect and keeps time through a failed jump check", async () => {
  const { clock, fetch, report, install } = setup();
  fetch.mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(sample(epoch + 15000)).mockRejectedValue(new Error("offline"));
  install();
  await clock.sync();
  expect(clock.now()).toBeUndefined();
  expect(report).toHaveBeenCalledWith("unavailable");
  vi.advanceTimersByTime(15000);
  window.dispatchEvent(new Event("online"));
  await clock.sync();
  expect(report).toHaveBeenCalledWith("restored");
  vi.advanceTimersByTime(15000);
  vi.setSystemTime(epoch + 30000);
  expect(clock.now()).toBe(epoch + 30000);
  await clock.sync();
  vi.advanceTimersByTime(60000);
  expect(clock.now()).toBe(epoch + 90000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("checks once after sleep even when monotonic time barely advanced", async () => {
  const { clock, fetch, install } = setup();
  fetch.mockResolvedValueOnce(sample(epoch)).mockResolvedValueOnce(sample(epoch + 7200000));
  install();
  await clock.sync();
  vi.setSystemTime(Date.now() + 7200000);
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("focus"));
  await clock.sync();
  expect(clock.now()).toBe(epoch + 7200000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("retries on immediate reconnect after an offline startup", async () => {
  const { clock, fetch, install } = setup();
  fetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(sample(epoch));
  install();
  await clock.sync();
  window.dispatchEvent(new Event("online"));
  await clock.sync();
  expect(clock.now()).toBe(epoch);
  expect(fetch).toHaveBeenCalledTimes(2);
});
