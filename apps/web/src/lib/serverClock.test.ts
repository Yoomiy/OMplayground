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

it("holds an expired read for the shared startup sample and falls back if unavailable", async () => {
  const { clock, fetch, install } = setup();
  expect(await clock.afterExpiredRead()).toBeUndefined();
  fetch.mockResolvedValueOnce(sample(epoch));
  install();
  expect(await Promise.all([clock.afterExpiredRead(), clock.afterExpiredRead()])).toEqual([epoch, epoch]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("re-arms deadline listeners on first sync and wake, skipping minor timing noise", () => {
  const { clock } = setup();
  const listener = vi.fn();
  const stop = clock.subscribe(listener);
  clock.observe(epoch, 0);
  clock.observe(epoch + 10, 0);
  clock.observe(epoch + 3600000, 0);
  stop();
  clock.observe(epoch + 7200000, 0);
  expect(listener).toHaveBeenCalledTimes(2);
});

function peerSetup() {
  const fixture = setup();
  class TestChannel {
    static current: TestChannel;
    constructor() { TestChannel.current = this; }
    onmessage?: (event: { data: unknown }) => void;
    postMessage = vi.fn();
    close = vi.fn();
  }
  Object.assign(window, { BroadcastChannel: TestChannel });
  function receive(age = 0, time = epoch, wall = Date.now() - age) {
    TestChannel.current.onmessage?.({ data: {
      kind: "sample", at: performance.timeOrigin + performance.now() - age,
      time, wall,
    } });
  }
  return { ...fixture, receive, channel: () => TestChannel.current };
}

it("releases an expired read on a peer response and always prefers the direct sample", async () => {
  const { clock, install, fetch, report, receive, channel } = peerSetup();
  let finish!: (value: Response) => void;
  fetch.mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
  const stop = install();
  const waiting = clock.afterExpiredRead();
  receive(12000, epoch - 12000);
  expect(await waiting).toBe(epoch);
  channel().onmessage?.({ data: { kind: "request" } });
  expect(channel().postMessage.mock.calls).toEqual([[{ kind: "request" }]]);
  finish(sample(epoch + 5000));
  await clock.sync();
  expect(report).toHaveBeenCalledWith("direct");
  receive();
  expect(clock.now()).toBe(epoch + 5000);
  channel().onmessage?.({ data: { kind: "request" } });
  expect(channel().postMessage).toHaveBeenLastCalledWith({
    kind: "sample", time: epoch + 5000, wall: Date.now(), at: performance.timeOrigin,
  });
  stop();
  expect(channel().close).toHaveBeenCalledOnce();
});

it("accepts a peer after fast failure and hands off to a concurrent database sample", async () => {
  const { clock, install, fetch, report, receive } = peerSetup();
  fetch.mockRejectedValue(new Error("offline"));
  const stop = install();
  const waiting = clock.afterExpiredRead();
  await vi.advanceTimersByTimeAsync(50);
  receive(0, epoch + 50);
  expect(await waiting).toBe(epoch + 50);
  await clock.sync();
  expect(report).toHaveBeenCalledWith("peerFallback");
  expect(clock.observe(epoch + 1000, 0)).toBe(true);
  expect(clock.now()).toBe(epoch + 1025);
  expect(report).toHaveBeenCalledWith("direct");
  stop();
});

it("ignores expired, future, non-finite and wall-discontinuous peer samples", async () => {
  const { clock, install, fetch, report, receive } = peerSetup();
  fetch.mockRejectedValue(new Error("offline"));
  const stop = install();
  const waiting = clock.afterExpiredRead();
  receive(300001);
  receive(-1000);
  receive(0, NaN);
  receive(0, epoch, Date.now() - 10000);
  receive(0, epoch + 30 * 86400000);
  expect(clock.now()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(150);
  expect(await waiting).toBeUndefined();
  expect(report).toHaveBeenCalledWith("unavailable");
  stop();
});

it("continues independent sync when the browser disallows messaging", async () => {
  const { clock, install, fetch } = setup();
  Object.assign(window, { BroadcastChannel: class { constructor() { throw new Error("denied"); } } });
  fetch.mockResolvedValue(sample(epoch));
  const stop = install();
  expect(await clock.afterExpiredRead()).toBe(epoch);
  stop();
});

it.each([
  ["timeout", () => Promise.reject(new DOMException("sensitive", "TimeoutError"))],
  ["network", () => Promise.reject(new TypeError("sensitive"))],
  ["http", () => new Response("sensitive", { status: 503 })],
  ["invalidJson", () => new Response("sensitive")],
  ["invalidSample", () => Response.json({ serverNowMs: "sensitive" })],
  ["aborted", () => Promise.reject(new DOMException("sensitive", "AbortError"))],
] as const)("traces %s without including raw responses or errors", async (outcome, respond) => {
  const { clock, fetch, report } = setup();
  const trace = vi.fn();
  fetch.mockImplementation(respond);
  const stop = clock.install("/health", report, trace);
  await clock.sync();
  expect(trace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    outcome, trigger: "startup", clockSource: "device", elapsedMs: 0,
    ...(outcome === "http" ? { httpStatus: 503 } : {}),
  }));
  expect(JSON.stringify(trace.mock.calls)).not.toContain("sensitive");
  stop();
});

it("traces pending and completed health requests", async () => {
  const { clock, fetch, report } = setup();
  const trace = vi.fn();
  let finish!: (value: Response) => void;
  fetch.mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
  const stop = clock.install("/health", report, trace);
  vi.advanceTimersByTime(10);
  vi.advanceTimersByTime(175);
  expect(clock.diagnostics()).toMatchObject({
    healthOutcome: "pending",
  });
  finish(Response.json({serverNowMs: epoch}, {headers: {"x-railway-request-id": "test-42"}}));
  await clock.sync();
  expect(trace).toHaveBeenCalledWith(expect.objectContaining({
    requestId: "test-42", outcome: "ok", elapsedMs: 185, clockSource: "health",
  }));
  vi.advanceTimersByTime(500);
  expect(clock.diagnostics()).toMatchObject({
    healthOutcome: "ok",
  });
  stop();
});

it("keeps an early peer wait separate from the slow health result", async () => {
  const { clock, fetch, report, receive } = peerSetup();
  const trace = vi.fn();
  let finish!: (response: Response) => void;
  fetch.mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
  const stop = clock.install("/health", report, trace);
  const waiting = clock.afterExpiredRead();
  vi.advanceTimersByTime(15);
  receive();
  await waiting;
  expect(clock.diagnostics().clockSource).toBe("peer");
  vi.advanceTimersByTime(700);
  finish(sample(epoch));
  await clock.sync();
  expect(trace).toHaveBeenCalledWith(expect.objectContaining({
    elapsedMs: 715, clockSource: "health",
  }));
  stop();
});

it("discards suspended auth time and checks each distinct wake once without polling", async () => {
  const { clock, fetch, install } = setup();
  fetch.mockResolvedValueOnce(sample(epoch)).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(sample(epoch + 51 * 3600000));
  const stop = install();
  await clock.sync();
  expect(clock.authNow()).toBe(epoch);
  vi.setSystemTime(Date.now() + 48 * 3600000);
  expect(clock.authNow()).toBeUndefined();
  expect(await clock.afterExpiredRead()).toBeUndefined();
  await clock.sync();
  expect(clock.authNow()).toBeUndefined();
  expect(clock.diagnostics().clockDiscontinuous).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 3 * 3600000);
  expect(clock.authNow()).toBeUndefined();
  await clock.sync();
  expect(clock.authNow()).toBe(epoch + 51 * 3600000);
  expect(fetch).toHaveBeenCalledTimes(3);
  stop();
});
