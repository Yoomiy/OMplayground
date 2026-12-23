import { serverClock } from "@/lib/serverClock";
import { supabase } from "@/lib/supabase";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }) } }
}));
vi.mock("@/lib/classroomServerUrl", () => ({ getClassroomServerUrl: vi.fn(() => "https://classroom.example") }));
vi.mock("@/utils/correlation", () => ({ getCorrelationId: () => "c-test" }));

import { getClassroomServerUrl } from "@/lib/classroomServerUrl";
import { flushTelemetry, installGlobalTelemetry, reportTelemetry, setShellTelemetryTarget } from "./telemetry";

describe("client telemetry queue", () => {
  it("preserves device timestamps and adds a server estimate for skewed clients", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const estimate = Date.now() + 7200000;
    const clock = vi.spyOn(serverClock, "now").mockReturnValue(estimate);
    try {
      reportTelemetry({ level: "warn", message: "clock-check" });
      await flushTelemetry();
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).logs[0]).toMatchObject({
        timestamp: new Date().toISOString(),
        context: { estimatedServerMs: estimate },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("routes classroom and shell errors to the independent classroom service", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const restore = setShellTelemetryTarget("classroom-server");
    try {
      reportTelemetry({ level: "error", message: "classroom-shell" });
      reportTelemetry({ level: "error", message: "classroom-explicit" }, "classroom-server");
      await flushTelemetry();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe("https://classroom.example/api/telemetry");
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).logs.map((log: { message: string }) => log.message))
        .toEqual(["classroom-shell", "classroom-explicit"]);
    } finally {
      restore();
    }
  });

  it("retains the classroom queue after missing configuration and recovers", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(getClassroomServerUrl).mockImplementationOnce(() => { throw new Error("CLASSROOM_CONFIGURATION"); });
    reportTelemetry({ level: "error", message: "classroom-config-retry" }, "classroom-server");
    await flushTelemetry("classroom-server");
    expect(fetchMock).not.toHaveBeenCalled();
    await flushTelemetry("classroom-server");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).logs[0].message).toBe("classroom-config-retry");
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps a batch queued after a non-2xx response and retries it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    reportTelemetry({ level: "error", message: "retry-me" }, "game-server");
    await flushTelemetry("game-server");
    await flushTelemetry("game-server");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(fetchMock.mock.calls[0][1].body);
    const retry = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(first.logs).toEqual(retry.logs);
    expect(retry.delivery.failures).toBe(1);
  });

  it("beacons only the tail while a fetch owns the head", async () => {
    vi.useRealTimers();
    let resolveFetch: ((response: { ok: boolean; status: number }) => void) | undefined;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => new Promise<{ ok: boolean; status: number }>((resolve) => {
        resolveFetch = resolve;
      }))
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const listeners = new Map<string, () => void>();
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
      location: { pathname: "/test" }
    });
    vi.stubGlobal("navigator", { sendBeacon });
    installGlobalTelemetry();

    reportTelemetry({ level: "error", message: "in-flight" }, "game-server");
    const inFlight = flushTelemetry("game-server");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reportTelemetry({ level: "error", message: "queued-after-fetch" }, "game-server");
    listeners.get("pagehide")?.();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const body = sendBeacon.mock.calls[0] as unknown as [string, Blob];
    expect(JSON.parse(await body[1].text()).logs).toEqual([expect.objectContaining({ message: "queued-after-fetch" })]);

    resolveFetch?.({ ok: true, status: 200 });
    await inFlight;
    await flushTelemetry("game-server");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it("retains independent user retry failures within the normal deduplication window", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetchMock);
  try {
    reportTelemetry(
      {
        level: "error",
        message: "retry-scoped-failure",
        sessionId: "retry-room",
        dedupeKey: "attempt-one",
      },
      "game-server",
    );
    reportTelemetry(
      {
        level: "error",
        message: "retry-scoped-failure",
        sessionId: "retry-room",
        dedupeKey: "attempt-two",
      },
      "game-server",
    );
    await flushTelemetry("game-server");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).logs).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("bounded delivery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("protects the in-flight prefix during overflow and reports drops once", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 111; i++) reportTelemetry({ level: "info", message: "event-" + i });
    await vi.advanceTimersByTimeAsync(55_000);
    const batches = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(batches).toHaveLength(10);
    expect(batches[1].logs[0].message).toBe("event-21");
    expect(batches[9].logs[9].message).toBe("event-110");
    expect(batches.reduce((sum, batch) => sum + batch.delivery.dropped, 0)).toBe(11);
  });

  it("honors rate limits even on bursts and reconnect", async () => {
    vi.useFakeTimers();
    const events = new EventTarget();
    vi.stubGlobal("window", Object.assign(events, { location: { pathname: "/" } }));
    installGlobalTelemetry();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "20" } }))
      .mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    reportTelemetry({ level: "warn", message: "rate-limited" });
    await flushTelemetry();
    for (let i = 0; i < 12; i++) reportTelemetry({ level: "info", message: "burst-" + i });
    events.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).delivery).toMatchObject({ rateLimited: 1, failures: 1 });
  });

  it("uses anonymous delivery after stalled auth and retries an aborted fetch on reconnect", async () => {
    vi.useFakeTimers();
    const events = new EventTarget();
    vi.stubGlobal("window", Object.assign(events, { location: { pathname: "/" } }));
    installGlobalTelemetry();
    vi.mocked(supabase.auth.getSession).mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("expired"));
    const fetchMock = vi.fn().mockImplementationOnce((_, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("timeout")))))
      .mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    reportTelemetry({ level: "warn", message: "stalled" });
    const pending = flushTelemetry();
    await vi.advanceTimersByTimeAsync(11500);
    await pending;
    events.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) expect(init.headers.Authorization).toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).delivery.failures).toBe(1);
  });

  it("hands hidden work to pagehide during auth without a duplicate fetch", async () => {
    vi.useFakeTimers();
    const events = new EventTarget();
    vi.stubGlobal("window", Object.assign(events, { location: { pathname: "/" } }));
    vi.stubGlobal("document", Object.assign(new EventTarget(), {
      visibilityState: "hidden",
      querySelector: () => ({ src: "https://private.example/assets/index-abc.js?ticket=private" }),
    }));
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    installGlobalTelemetry();
    reportTelemetry({ level: "info", message: "tab-exit" });
    document.dispatchEvent(new Event("visibilitychange"));
    events.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(6000);
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [, body] = sendBeacon.mock.calls[0] as unknown as [string, Blob];
    const payload = await body.text();
    expect(JSON.parse(payload).logs[0].context.appAsset).toBe("index-abc.js");
    expect(payload).not.toContain("private");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("bounds UTF-8 bodies and skips unserializable data without losing later events", async () => {
  vi.useFakeTimers();
  try {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    reportTelemetry({ level: "info", message: "invalid", context: circular });
    for (let i = 0; i < 3; i++) {
      reportTelemetry({ level: "info", message: "entry-" + i, context: { value: "א".repeat(9000) } });
    }
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).delivery.dropped).toBe(1);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(30_000);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
