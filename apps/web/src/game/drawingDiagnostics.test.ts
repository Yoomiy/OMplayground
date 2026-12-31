import { afterEach, expect, it, vi } from "vitest";
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
import { reportTelemetry } from "@/utils/telemetry";
import { drawingDiagnostics } from "./drawingDiagnostics";

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it("times loss of editing through fresh binding and distinguishes exit from restoration", () => {
  vi.useFakeTimers();
  const trace = drawingDiagnostics("room", "attempt");
  trace.interaction(false, true);
  trace.interaction(true, false);
  trace.interaction(false, false);
  trace.interaction(true, false);
  expect(reportTelemetry).not.toHaveBeenCalled();
  trace.interaction(false, true);
  vi.advanceTimersByTime(4000);
  trace.interaction(false, true);
  trace.interaction(false, false);
  vi.advanceTimersByTime(250);
  trace.interaction(true, false);
  trace.interaction(false, true);
  vi.advanceTimersByTime(500);
  trace.exit();
  trace.exit();
  expect(vi.mocked(reportTelemetry).mock.calls.map(([{ context: c }]) =>
    [c?.cycle, c?.outcome, c?.lockedMs])).toEqual([
    [1, "locked", 0], [1, "restored", 4250], [2, "locked", 0], [2, "exited", 500],
  ]);
});
