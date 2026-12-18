import { afterEach, expect, it, vi } from "vitest";
import { createBoardStartup, createRecoveryTracker } from "./flowDiagnostics";
import { reportTelemetry } from "./telemetry";
import { createSoloSaveQueue } from "@/lib/soloSaveQueue";

vi.mock("./telemetry", () => ({ reportTelemetry: vi.fn() }));
const logs = () => vi.mocked(reportTelemetry).mock.calls.map(([entry]) => entry.context!);
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([true, false])("requires admission and React commit in either order (board first %s)", boardFirst => {
  vi.useFakeTimers();
  const flow = createBoardStartup("room");
  flow.start();
  flow.start();
  vi.advanceTimersByTime(100);
  if (boardFirst) flow.board("chess", true);
  else flow.admitted();
  expect(logs()).toHaveLength(1);
  vi.advanceTimersByTime(10);
  if (boardFirst) flow.admitted();
  else flow.board("chess", true);
  flow.admitted();
  flow.exit();
  expect(logs()).toHaveLength(2);
  expect(logs()[1]).toMatchObject({
    event: "BOARD_STARTUP_RENDERED", game: "chess", attemptId: logs()[0].attemptId,
    admittedMs: boardFirst ? 110 : 100, renderedMs: boardFirst ? 100 : 110,
  });
});

it.each(["load_failed","exited"])("does not convert %s into a rendered board", status => {
  const flow = createBoardStartup("room");
  flow.start();
  if (status === "load_failed") flow.board("chess", false);
  flow.exit();
  flow.admitted();
  flow.board("chess", true);
  expect(logs().map(l => l.status)).toEqual(["started", status]);
});

it("coalesces signaling and media interruptions and distinguishes a terminal disconnect", () => {
  vi.useFakeTimers();
  const flow = createRecoveryTracker("classroom_reconnect", { sessionId: "room" });
  flow.finish("recovered");
  flow.begin();
  vi.advanceTimersByTime(123);
  flow.begin();
  flow.finish("recovered");
  flow.begin();
  flow.finish("failed");
  expect(logs().map(l => l.status)).toEqual(["started", "recovered", "started", "failed"]);
  expect(logs()[1]).toMatchObject({ elapsedMs: 123, failures: 1 });
  expect(logs()[2].attemptId).not.toBe(logs()[0].attemptId);
  expect(vi.mocked(reportTelemetry).mock.calls.every(([, to]) => to === "classroom-server")).toBe(true);
});

it.each(["challenge_entry", "inbox_thread", "inbox_send"] as const)("only matches a retry of the same %s operation", operation => {
  const flow = createRecoveryTracker(operation);
  flow.finish("recovered", "routine");
  flow.begin("sensitive", true);
  flow.begin("sensitive");
  flow.finish("recovered", "unrelated");
  expect(logs()).toHaveLength(1);
  flow.finish("recovered", "sensitive");
  expect(logs()[1]).toMatchObject({ status: "recovered", authExpired: true, failures: 2, attemptId: logs()[0].attemptId });
  expect(JSON.stringify(logs())).not.toContain("sensitive");
  flow.begin("old");
  flow.clear();
  flow.finish("recovered", "old");
  expect(logs()).toHaveLength(3);
});

const input = { kidId: "sensitive", gameKey: "snake", state: "sensitive" };
const expired = { code: "PGRST303", message: "JWT expired" };
function queueFixture() {
  const write = vi.fn();
  const queue = createSoloSaveQueue({
    write, remove: vi.fn(), recover: async () => "sensitive-next", warning: vi.fn(), saved: vi.fn(),
    diagnostics: {
      persistence: (operation, reason) => createRecoveryTracker(operation, { reason }),
      auth: createRecoveryTracker("session_refresh"),
    },
  });
  queue.updateToken("sensitive-old");
  return { queue, write };
}

it("separates replacement credentials from a confirmed retry of the write", async () => {
  const { queue, write } = queueFixture();
  write.mockRejectedValueOnce(expired).mockResolvedValueOnce({ state: "sensitive" });
  await queue.save(input);
  expect(logs().map(l => [l.operation, l.status])).toEqual([
    ["solo_write", "started"], ["session_refresh", "started"], ["session_refresh", "replacement"],
    ["solo_write", "recovered"], ["session_refresh", "recovered"],
  ]);
  expect(JSON.stringify(logs())).not.toContain("sensitive");
});

it("never credits an unrelated save or a missing row with recovery", async () => {
  const { queue, write } = queueFixture();
  write.mockRejectedValueOnce(expired).mockResolvedValueOnce(null)
    .mockRejectedValueOnce({ status: 403 }).mockResolvedValueOnce({});
  await queue.save(input);
  await expect(queue.save(input)).rejects.toMatchObject({ status: 403 });
  await queue.save(input);
  expect(logs().filter(l => l.operation === "solo_write").map(l => l.status))
    .toEqual(["started", "unconfirmed", "started", "failed"]);
});

it("records a cancelled offline write when clearing, without counting deletion as a retry", async () => {
  vi.useFakeTimers();
  const { queue, write } = queueFixture();
  write.mockRejectedValueOnce({ status: 0 });
  const first = queue.save(input);
  await vi.advanceTimersByTimeAsync(1);
  await queue.clear();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(logs().map(l => l.status)).toEqual(["started", "cancelled"]);
});
