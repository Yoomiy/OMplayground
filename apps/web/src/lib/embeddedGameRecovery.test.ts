import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
import { reportTelemetry } from "@/utils/telemetry";
import { createEmbeddedRecovery } from "./embeddedGameRecovery";

function fixture(attemptId = "attempt-one", game: "rocket" | "wobble" = "rocket") {
  const onFailure = vi.fn(),
    onStage = vi.fn(),
    abort = new AbortController();
  const recovery = createEmbeddedRecovery({
    game,
    origin: "https://rocket.example",
    sessionId: "room",
    attemptId,
    signal: abort.signal,
    onFailure,
    onStage,
  });
  return { recovery, onFailure, onStage, abort };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("parent-owned embedded game recovery", () => {
  it("reports an unavailable service before permitting an iframe load", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const { recovery, onFailure, onStage } = fixture();
    expect(await recovery.prepare(() => true)).toBeUndefined();
    expect(onFailure).toHaveBeenCalledWith("SERVICE_UNAVAILABLE");
    expect(onStage).not.toHaveBeenCalledWith("frame");
  });
  it("times out an error document that never sends ready, even if its load event would fire", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response("{}", { headers: { "X-Correlation-ID": "service-id" } })),
    );
    const { recovery, onFailure } = fixture();
    await recovery.prepare(() => true);
    vi.advanceTimersByTime(25_001);
    expect(onFailure).toHaveBeenCalledWith("FRAME_READY_TIMEOUT");
    expect(reportTelemetry).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ stage: "frame", serviceRequestId: "service-id" }),
      }),
      "game-server",
    );
  });
  it("bounds a successful launch request that never produces a valid room state", () => {
    vi.useFakeTimers();
    const { recovery, onFailure } = fixture();
    recovery.joining();
    vi.advanceTimersByTime(20_001);
    expect(onFailure).toHaveBeenCalledWith("GAME_JOIN_TIMEOUT");
  });
  it("clears startup deadlines after joining and ignores abandoned attempts", () => {
    vi.useFakeTimers();
    const first = fixture();
    first.recovery.joining();
    first.recovery.live();
    const abandoned = fixture("abandoned");
    abandoned.recovery.joining();
    abandoned.abort.abort();
    vi.advanceTimersByTime(60_000);
    expect(first.onFailure).not.toHaveBeenCalled();
    expect(abandoned.onFailure).not.toHaveBeenCalled();
  });
  it("assigns a distinct telemetry dedupe key to each user retry", () => {
    fixture("one").recovery.fail(new Error("CONNECTION_FAILED"));
    fixture("two").recovery.fail(new Error("CONNECTION_FAILED"));
    const failures = vi
      .mocked(reportTelemetry)
      .mock.calls.map(([entry]) => entry)
      .filter((entry) => entry.level === "error");
    expect(new Set(failures.map((entry) => entry.dedupeKey)).size).toBe(2);
  });
});

it("keeps iframe load separate from bootstrap and ready, without extending the deadline", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"release":"invalid?ticket=secret"}')));
  const { recovery, onFailure } = fixture();
  await recovery.prepare(() => true);
  recovery.mark("mounted");
  vi.advanceTimersByTime(100);
  recovery.mark("loaded");
  vi.advanceTimersByTime(24900);
  expect(onFailure).toHaveBeenCalledWith("FRAME_READY_TIMEOUT");
  const context = vi.mocked(reportTelemetry).mock.calls.at(-1)?.[0].context;
  expect(context?.startupMs).toEqual({ config: 0, mounted: 0, loaded: 100 });
  expect(JSON.stringify(context)).not.toContain("secret");
});

it("emits a single timing summary on success with first observations only", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response('{"release":"app-abc"}'))
    .mockResolvedValueOnce(new Response("{}")));
  const { recovery } = fixture();
  await recovery.prepare(() => true);
  recovery.mark("mounted");
  recovery.mark("bootstrap");
  recovery.mark("ready");
  recovery.joining();
  vi.advanceTimersByTime(10);
  recovery.mark("ready");
  await recovery.request("/api/rocket/launch", { body: "private", method: "POST" });
  vi.advanceTimersByTime(10);
  recovery.live();
  recovery.live();
  expect(reportTelemetry).toHaveBeenCalledTimes(2);
  const context = vi.mocked(reportTelemetry).mock.calls.at(-1)?.[0].context;
  expect(context?.gameRelease).toBe("app-abc");
  expect(context?.startupMs).toEqual({ config: 0, mounted: 0, bootstrap: 0, ready: 0, launch: 10, response: 10, live: 20 });
  expect(JSON.stringify(context)).not.toContain("private");
});

it("ties a successful service fallback to the timed-out app frame", () => {
  const recovery = createEmbeddedRecovery({
    game: "wobble", sessionId: "room", origin: "https://game.example",
    attemptId: "second", fallbackOf: "first", signal: new AbortController().signal,
    onStage: vi.fn(), onFailure: vi.fn(),
  });
  recovery.frameOrigin("https://game.example");
  recovery.live();
  recovery.exit();
  const entries = vi.mocked(reportTelemetry).mock.calls;
  expect(entries).toHaveLength(2);
  for (const [entry] of entries) expect(entry.context).toMatchObject({ attemptId: "second", fallbackOf: "first" });
});

it("records an unfinished attempt once with its last milestones", () => {
  const { recovery, abort } = fixture();
  recovery.mark("mounted");
  recovery.exit();
  recovery.exit();
  abort.abort();
  expect(reportTelemetry).toHaveBeenCalledTimes(2);
  expect(vi.mocked(reportTelemetry).mock.calls.at(-1)?.[0].context).toMatchObject({
    code: "STARTUP_EXITED", startupMs: { mounted: expect.any(Number) },
  });
});

it("allows Wobble recovery after 35 seconds and cancels the old watchdog", () => {
  vi.useFakeTimers();
  const { recovery, onFailure } = fixture("race", "wobble");
  recovery.joining();
  recovery.live();
  recovery.joining();
  vi.advanceTimersByTime(35000);
  recovery.live();
  vi.advanceTimersByTime(90000);
  expect(onFailure).not.toHaveBeenCalled();
  expect(reportTelemetry).toHaveBeenCalledWith(expect.objectContaining({
    message: "Embedded game connection recovered",
    context: expect.objectContaining({ reconnectMs: 35000 }),
  }), "game-server");
});

it.each([
  ["rocket", false, 20000], ["rocket", true, 30000],
  ["wobble", false, 20000], ["wobble", true, 90000],
] as const)("bounds repeated %s disconnects after live=%s", (game, live, deadline) => {
  vi.useFakeTimers();
  const { recovery, onFailure } = fixture("race", game);
  if (live) recovery.live();
  recovery.joining();
  vi.advanceTimersByTime(deadline - 1000);
  recovery.joining();
  expect(onFailure).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(onFailure).toHaveBeenCalledWith("GAME_JOIN_TIMEOUT");
});
