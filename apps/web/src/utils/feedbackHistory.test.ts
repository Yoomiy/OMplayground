import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { feedbackRecorder, feedbackSnapshot, readFeedbackHistory, recordFeedback, recordPage, setFeedbackOwner } from "./feedbackHistory";
import { createEmbeddedRecovery, EmbeddedGameError } from "@/lib/embeddedGameRecovery";
import { createSoloStartup } from "@/lib/soloStartup";
import { createSoloSaveQueue } from "@/lib/soloSaveQueue";

vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
const id = "f84e8274-c071-4ca9-bf67-beff2513f20e";
const events = () => feedbackSnapshot("owner")!.events;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { onLine: false });
  setFeedbackOwner("owner");
});
afterEach(() => {
  setFeedbackOwner(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("limits events by time, count and byte size and keeps a stable snapshot", () => {
  recordFeedback("offline");
  vi.advanceTimersByTime(600001);
  expect(events()).toEqual([]);
  for (let n = 0; n < 60; n++) {
    recordFeedback("game_response", { status: 200 + n });
    vi.advanceTimersByTime(2);
  }
  const snapshot = feedbackSnapshot("owner")!;
  expect(snapshot.events).toHaveLength(50);
  expect(snapshot.events[0]).toMatchObject({ status: 210, elapsedMs: 0 });
  expect(snapshot.historyDurationMs).toBe(100);
  for (let n = 0; n < 50; n++) recordFeedback("game_failed", {
    attemptId: id, fallbackOf: id, retryOf: id, serviceRequestId: id,
    status: 500 + n, asset: "a".repeat(120) + ".wasm",
  });
  expect(JSON.stringify(feedbackSnapshot("owner")).length).toBeLessThanOrEqual(15 * 1024);
  expect(events().at(-1)?.status).toBe(549);
  expect(snapshot.events.at(-1)?.status).toBe(259);
});

it("isolates logins including late work and keeps token refresh history", () => {
  const late = feedbackRecorder();
  late("offline");
  setFeedbackOwner("owner");
  expect(events()).toHaveLength(1);
  expect(feedbackSnapshot("other")).toBeUndefined();
  setFeedbackOwner("other");
  expect(feedbackSnapshot("other")?.events).toEqual([]);
  setFeedbackOwner(null);
  recordFeedback("online");
  setFeedbackOwner("owner");
  late("game_failed");
  expect(events()).toEqual([]);
});

it("drops URLs, free text, arbitrary identifiers, and untrusted report fields", () => {
  recordPage("/classroom/private?token=secret");
  const privateFields = { asset: "index.js?ticket=secret", code: "SECRET", serviceRequestId: "secret",
    stage: "private", payload: "secret", game: "https://private.test", page: "private", message: "secret" };
  recordFeedback("game_failed", privateFields);
  expect(events()).toEqual([
    { event: "navigation", page: "classroom", elapsedMs: 0 }, { event: "game_failed", elapsedMs: 0 },
  ]);
  const snapshot = feedbackSnapshot("owner")!;
  expect(readFeedbackHistory({ ...snapshot, events: [null, { ...events()[1], ...privateFields }, { event: "secret" }] })?.events)
    .toEqual([events()[1]]);
  expect(readFeedbackHistory(null)).toBeNull();
  expect(readFeedbackHistory({ ...snapshot, events: 123 })).toBeNull();
});

it("preserves a fallback sequence without sending a telemetry batch", () => {
  const options = { game: "rocket" as const, sessionId: "private", origin: "https://private.example",
    signal: new AbortController().signal, onStage: vi.fn(), onFailure: vi.fn() };
  const primary = createEmbeddedRecovery({ ...options, attemptId: id });
  primary.frameOrigin("https://app.example");
  primary.mark("mounted");
  vi.advanceTimersByTime(25000);
  primary.fail(new EmbeddedGameError("FRAME_READY_TIMEOUT"));
  const backup = createEmbeddedRecovery({ ...options, attemptId: crypto.randomUUID(), fallbackOf: id });
  backup.frameOrigin(options.origin);
  backup.mark("mounted");
  backup.live();
  expect(events().map(e => e.event)).toEqual(["game_start","game_mounted","game_failed","game_start","game_mounted","game_live"]);
  expect(events()[2]).toMatchObject({ code: "FRAME_READY_TIMEOUT", elapsedMs: 25000 });
  expect(events()[3].fallbackOf).toBe(id);
  expect(events()[4].origin).toBe("service");
  expect(JSON.stringify(events())).not.toContain("private");
});

it("retains partial solo launches and failed asset names without the exception", () => {
  const start = createSoloStartup("snake", "native");
  start.lookup();
  start.saved(false);
  start.loading();
  expect(events().at(-1)?.event).toBe("solo_moduleStart");
  start.importFailed(new Error("Failed to fetch dynamically imported module: /assets/Snake-a.js?ticket=private"));
  expect(events().at(-1)).toMatchObject({ asset: "Snake-a.js", event: "solo_failed" });
  expect(JSON.stringify(events())).not.toContain("private");
});

it("records recovery without the save or credentials", async () => {
  const queue = createSoloSaveQueue({
    write: vi.fn().mockRejectedValueOnce({ code: "PGRST303", message: "JWT expired" }).mockResolvedValue({ game_key: "snake" }),
    remove: vi.fn(), recover: async () => "private-new", saved: vi.fn(), warning: vi.fn(),
  });
  queue.updateToken("private-old");
  await queue.save({ kidId: "private", gameKey: "snake", state: "private" });
  expect(events().map(e => e.event)).toEqual(["save_failed", "auth_recovery", "auth_refreshed", "save_recovered"]);
  expect(JSON.stringify(events())).not.toContain("private");
});
