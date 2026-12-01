import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createRealtimeRefresh } from "./realtimeRefresh";

vi.mock("./supabase", () => ({
  supabase: { realtime: { onHeartbeat: vi.fn() }, removeChannel: async () => undefined },
}));
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));

describe("Realtime snapshot recovery", () => {
  let documentTarget: EventTarget & { hidden: boolean };
  let connection: { onLine: boolean };
  let stop: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    documentTarget = Object.assign(new EventTarget(), { hidden: false });
    connection = { onLine: true };
    vi.stubGlobal("document", documentTarget);
    vi.stubGlobal("navigator", connection);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("has zero recurring reads when healthy and polls only until the rejoin snapshot succeeds", async () => {
    const read = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const recovery = createRealtimeRefresh("test", read, 5000);
    stop = recovery.dispose;

    recovery.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(1);

    recovery.status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(4);

    read.mockResolvedValueOnce(false);
    recovery.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(9999);
    expect(read).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("retries an initial HTTP failure and leaves fallback running until data arrives on the stream", async () => {
    const read = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const recovery = createRealtimeRefresh("test", read, 5000);
    stop = recovery.dispose;

    recovery.snapshot();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(2);

    recovery.acceptSnapshot();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(2);

    recovery.status("CLOSED");
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("pauses while offline or hidden and takes a catch-up snapshot on return", async () => {
    const read = vi.fn<(catchUp: boolean) => Promise<boolean>>().mockResolvedValue(true);
    const recovery = createRealtimeRefresh("test", read);
    stop = recovery.dispose;
    documentTarget.hidden = true;
    recovery.status("TIMED_OUT");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();

    documentTarget.hidden = false;
    connection.onLine = false;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();

    connection.onLine = true;
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("recreates a closed Phoenix channel and stops polling when the new channel catches up", async () => {
    const callbacks: Array<(status: string) => void> = [];
    const create = vi.fn(() => ({
      subscribe: (callback: (status: string) => void) => callbacks.push(callback),
    } as unknown as RealtimeChannel));
    const read = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const recovery = createRealtimeRefresh("test", read, 5000);
    stop = recovery.dispose;
    recovery.subscribe(create);
    callbacks[0]!("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    callbacks[0]!("CLOSED");
    await vi.advanceTimersByTimeAsync(2000);
    expect(create).toHaveBeenCalledTimes(2);
    callbacks[1]!("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("coalesces invalidations during a fetch into one trailing read", async () => {
    let finish: (() => void) | undefined;
    const read = vi.fn<() => Promise<void>>().mockImplementationOnce(() =>
      new Promise<void>((resolve) => { finish = resolve; })
    ).mockResolvedValue(undefined);
    const recovery = createRealtimeRefresh("test", read);
    stop = recovery.dispose;
    recovery.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    recovery.refresh();
    recovery.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    finish?.();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("coalesces incoming message reads while hidden without starting a hidden retry timer", async () => {
    let finish: ((result: boolean) => void) | undefined;
    const read = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(false).mockResolvedValue(true);
    const recovery = createRealtimeRefresh("inbox", read, 5000);
    stop = recovery.dispose;
    recovery.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);

    documentTarget.hidden = true;
    recovery.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    recovery.refreshInBackground();
    recovery.refreshInBackground();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    recovery.refreshInBackground();
    recovery.refreshInBackground();
    finish?.(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(3);

    documentTarget.hidden = false;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(4);
  });
});
