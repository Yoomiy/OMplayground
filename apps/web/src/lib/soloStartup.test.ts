import { afterEach, expect, it, vi } from "vitest";
import { reportTelemetry } from "@/utils/telemetry";
import { createSoloStartup } from "./soloStartup";
import { failedFrameAsset } from "./startupAssets";

vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
const logs = () => vi.mocked(reportTelemetry).mock.calls.map(([entry]) => entry.context);
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("separates resume choice and import retry from native mount time", () => {
  vi.useFakeTimers();
  const attempt = createSoloStartup("snake", "native");
  attempt.lookup();
  vi.advanceTimersByTime(200);
  attempt.saved(true);
  vi.advanceTimersByTime(60_000);
  attempt.loading();
  vi.advanceTimersByTime(150);
  attempt.retried();
  attempt.imported();
  attempt.mounted(null);
  attempt.exit();
  expect(logs()).toEqual([expect.objectContaining({ event: "SOLO_STARTUP_STARTED" }), expect.objectContaining({
    event: "SOLO_STARTUP_OBSERVED", mode: "native", delayed: false,
    startupMs: { save: 200, moduleStart: 60200, moduleRetry: 60350, module: 60350, mounted: 60350 },
  })]);
});

it("reports a single delay, accepts late completion, and ignores messages from other frames", () => {
  vi.useFakeTimers();
  const origin = "https://app.example";
  const target = Object.assign(new EventTarget(), { location: { origin } });
  vi.stubGlobal("window", target);
  const frame = Object.assign(new EventTarget(), { contentWindow: {} }) as HTMLIFrameElement;
  const attempt = createSoloStartup("breakout-solo", "bridge");
  const cleanup = attempt.mounted(frame);
  frame.dispatchEvent(new Event("load"));
  const send = (source: unknown, gameKey: string, from = origin) => {
    target.dispatchEvent(Object.assign(new Event("message"), {
      source, origin: from, data: { source: "playground-legacy-game", gameKey, type: "solo-ready" },
    }));
  };
  send({}, "breakout");
  send(frame.contentWindow, "other");
  send(frame.contentWindow, "breakout", "https://other.example");
  vi.advanceTimersByTime(60_000);
  send(frame.contentWindow, "breakout");
  send(frame.contentWindow, "breakout");
  cleanup?.();
  expect(logs().map(entry => entry?.event)).toEqual(["SOLO_STARTUP_DELAYED", "SOLO_STARTUP_OBSERVED"]);
  expect(logs()[1]?.delayed).toBe(true);
  expect(logs()[1]?.startupMs).toEqual({ mounted: 0, loaded: 0, bridge: 60000 });
});

it("keeps just the module filename on rejection and cancels the deadline", () => {
  vi.useFakeTimers();
  const attempt = createSoloStartup("snake", "native");
  attempt.loading();
  attempt.importFailed(new TypeError("Failed to fetch dynamically imported module: https://private.example/assets/snake-a.js?ticket=secret"));
  vi.advanceTimersByTime(60_000);
  expect(logs()).toHaveLength(2);
  expect(logs()[1]?.failedAsset).toBe("snake-a.js");
  expect(JSON.stringify(logs())).not.toMatch(/private|secret/);
});

it("does not guess HTTP errors or expose foreign resource paths", () => {
  const origin = "https://app.example";
  vi.stubGlobal("window", { location: { origin } });
  const frame = { contentWindow: { performance: { getEntriesByType: () => [
    { responseStatus: 0, name: origin + "/unknown.js" },
    { responseStatus: 404, name: "https://other.example/private.js" },
    { responseStatus: 500, name: origin + "/user.png" },
    { responseStatus: 503, name: origin + "/legacy/game/index.wasm?ticket=secret" },
  ] } } } as unknown as HTMLIFrameElement;
  expect(failedFrameAsset(frame)).toEqual({ failedAsset: "index.wasm", assetStatus: 503 });
  expect(failedFrameAsset({ get contentWindow() { throw new Error(); } } as unknown as HTMLIFrameElement)).toBeUndefined();
});

it("keeps loading independent of telemetry failures", () => {
  vi.mocked(reportTelemetry).mockImplementationOnce(() => { throw new Error("storage blocked"); });
  const attempt = createSoloStartup("snake", "native");
  expect(() => attempt.mounted(null)).not.toThrow();
});
