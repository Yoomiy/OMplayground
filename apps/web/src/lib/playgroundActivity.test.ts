import { afterEach, describe, it, expect, vi } from "vitest";
import { playgroundStates, roomActivity } from "@playground/game-logic";
import { activityQueue, type Batch } from "./activityQueue";
import { trackPlayground } from "./playgroundActivity";
import { createSoloStartup } from "./soloStartup";
import { labels, refreshPeriod, today } from "./playgroundReports";
import migration from "../../../../supabase/migrations/20261219120000_playground_analytics.sql?raw";

const posted = vi.hoisted(() => vi.fn());
vi.mock("./supabase", () => ({ supabase: { rpc: posted } }));
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("analytics lifecycle", () => {
  it("keeps the SQL state vocabulary and dashboard labels aligned", () => {
    expect(new Set(Object.keys(labels))).toEqual(new Set(playgroundStates));
    const allowed = migration.match(
      /e.state is null or e.state not in\s*\(([^)]+)\)/,
    )?.[1];
    expect(allowed?.replaceAll("'", "").split(",")).toEqual(playgroundStates);
  });
  it("gives spectators and paused rooms their own states", () => {
    const view = {
      observer: false,
      paused: false,
      waiting: false,
      ended: false,
    };
    expect(roomActivity(view)).toBe("playing");
    expect(roomActivity({ ...view, observer: true })).toBe("watching");
    expect(roomActivity({ ...view, waiting: true })).toBe("waiting");
    expect(roomActivity({ ...view, paused: true })).toBe("paused");
    expect(roomActivity({ ...view, ended: true })).toBe("finished");
  });
  it("does not count a failed startup or continue across a classroom boundary", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", new EventTarget());
    posted.mockImplementation(() => ({
      abortSignal: async () => ({ error: null }),
    }));
    trackPlayground("kid", "/classroom/demo");
    trackPlayground("kid", "/classroom-ended");
    await vi.advanceTimersByTimeAsync(600000);
    expect(posted).not.toHaveBeenCalled();
    const stop = trackPlayground("kid", "/solo/snake");
    const failed = createSoloStartup("snake", "native");
    failed.loading();
    failed.importFailed(new Error("failed"));
    const retry = createSoloStartup("snake", "native");
    retry.loading();
    retry.mounted(null);
    stop?.();
    trackPlayground("kid", "/classroom/demo");
    await vi.advanceTimersByTimeAsync(600000);
    expect(posted).toHaveBeenCalledTimes(1);
    const samples: Batch = posted.mock.calls[0][1].p_batch;
    expect(samples.map((s) => s.state)).toEqual([
      "loading",
      "failed",
      "loading",
      "playing",
      "exit",
    ]);
    expect(samples.at(-1)?.boundary).toBe(true);
  });
  it("bounds traffic for 100 kids in a 20 minute recess", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (_: Batch) => {});
    const kids = Array.from({ length: 100 }, () =>
      activityQueue(send, vi.fn()),
    );
    for (const push of kids) {
      push({ state: "home" });
      push({ state: "loading", game: "snake" });
      for (let i = 0; i < 100; i++) push({ state: "playing", game: "snake" });
    }
    await vi.advanceTimersByTimeAsync(1200000);
    expect(send).toHaveBeenCalledTimes(400);
    expect(send.mock.calls[0][0]).toHaveLength(3);
    for (const push of kids) push({ state: "exit" }, true);
    await vi.advanceTimersByTimeAsync(600000);
    expect(send).toHaveBeenCalledTimes(500);
  });
  it("renews before the six-minute deadline after delayed acknowledgement", async () => {
    vi.useFakeTimers();
    const send = vi
      .fn(async (_: Batch) => {})
      .mockRejectedValueOnce(new Error("offline"));
    const push = activityQueue(send, vi.fn());
    push({ state: "home" });
    await vi.advanceTimersByTimeAsync(90000);
    expect(send.mock.calls[1][0][0].age).toBe(90000);
    await vi.advanceTimersByTimeAsync(220000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0][0]).toMatchObject({ seq: 2, age: 0 });
  });
  it("reports loss on the next ordinary batch without an extra request", async () => {
    vi.useFakeTimers();
    const send = vi.fn(
      async (_: Batch, _delivery: { failures: number; dropped: number }) => {},
    );
    const push = activityQueue(send, vi.fn());
    for (let i = 0; i < 34; i++) push({ state: i % 2 ? "home" : "inbox" });
    await vi.advanceTimersByTimeAsync(30000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toHaveLength(32);
    expect(send.mock.calls[0][1]).toEqual({ failures: 0, dropped: 2 });
  });
  it("batches visibility changes and stops when access ends", async () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", new EventTarget());
    posted.mockImplementation(() => ({
      abortSignal: async () => ({ error: null }),
    }));
    const end = trackPlayground("kid", "/home");
    for (const hidden of [true, false, true, false]) {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange"));
    }
    expect(posted).not.toHaveBeenCalled();
    end?.();
    await vi.advanceTimersByTimeAsync(660000);
    expect(posted).toHaveBeenCalledTimes(1);
    const samples: Batch = posted.mock.calls[0][1].p_batch;
    expect(samples.map((s) => s.state)).toEqual([
      "home",
      "away",
      "home",
      "away",
      "home",
      "exit",
    ]);
  });
  it("retries the same sequences and backs off", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (_: Batch) => {
      throw new Error("offline");
    });
    const warn = vi.fn();
    const push = activityQueue(send, warn);
    push({ state: "home" });
    await vi.advanceTimersByTimeAsync(89999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls[1][0][0].seq).toBe(send.mock.calls[0][0][0].seq);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it("only auto-refreshes live and current overview", () => {
    expect(refreshPeriod("live", today())).toBe(60000);
    expect(refreshPeriod("overview", today())).toBe(300000);
    expect(refreshPeriod("overview", "2025-01-01")).toBe(0);
    for (const view of ["kids", "kid", "games", "health"] as const)
      expect(refreshPeriod(view, today())).toBe(0);
  });
});

// All keys under a common loader inherit its startup contract. Any dedicated
// runtime must supply its own adapter before PlayPage routes children to it.
describe("game registration", () => {
  it("keeps the route adapters and common loaders covered", () => {
    const sources = import.meta.glob(
      [
        "../game/*Container.tsx",
        "../game/voxel/VoxelSurface.tsx",
        "../game/lazyBoards.tsx",
        "../pages/PlayPage.tsx",
      ],
      { query: "?raw", import: "default", eager: true },
    ) as Record<string, string>;
    const route = sources["../pages/PlayPage.tsx"];
    const containers = [...route.matchAll(/<(\w+SessionContainer)\b/g)].map(
      (match) => match[1],
    );
    expect(containers).toContain("GameSessionContainer");
    for (const container of containers) {
      const producer =
        container === "VoxelSessionContainer"
          ? "voxel/VoxelSurface"
          : container;
      expect(sources["../game/" + producer + ".tsx"], container).toContain(
        "useRoomActivity(",
      );
    }
    expect(sources["../game/SoloGameContainer.tsx"]).toContain(
      "startup.mounted(",
    );
    expect(sources["../game/lazyBoards.tsx"]).toContain("onStartup?.(");
  });
});
