import { afterEach, expect, it, vi } from "vitest";
import { watchHomeUpdates } from "./HomeUpdateNotice";
import { findUpdatedBuild } from "@/lib/lazyImport";
import { reportTelemetry } from "@/utils/telemetry";

vi.mock("@/lib/lazyImport", () => ({ findUpdatedBuild: vi.fn() }));
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));

function setup() {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", { sessionStorage: { getItem: () => null } });
  const show = vi.fn();
  const stop = watchHomeUpdates(show);
  const visibility = (hidden: boolean) => {
    page.hidden = hidden;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  return { show, stop, visibility };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("only checks on a long return and offers an update without reloading", async () => {
  const { show, stop, visibility } = setup();
  vi.mocked(findUpdatedBuild).mockResolvedValue("index-new.js");
  visibility(true);
  vi.advanceTimersByTime(60000);
  visibility(false);
  visibility(true);
  vi.advanceTimersByTime(1800000);
  expect(findUpdatedBuild).not.toHaveBeenCalled();
  visibility(false);
  visibility(false);
  await Promise.resolve();
  expect(findUpdatedBuild).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledWith("index-new.js");
  stop();
});

it("ignores a late result after leaving home", async () => {
  const { show, stop, visibility } = setup();
  vi.mocked(findUpdatedBuild).mockResolvedValue("index-new.js");
  visibility(true);
  vi.advanceTimersByTime(1800000);
  visibility(false);
  stop();
  await Promise.resolve();
  expect(show).not.toHaveBeenCalled();
  expect(reportTelemetry).not.toHaveBeenCalled();
});

it("keeps failed checks silent and tries again on a later long return", async () => {
  const { show, stop, visibility } = setup();
  vi.mocked(findUpdatedBuild).mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
  for (const outcome of ["failed", "current"]) {
    visibility(true);
    vi.advanceTimersByTime(1800000);
    visibility(false);
    await Promise.resolve();
    expect(vi.mocked(reportTelemetry).mock.lastCall?.[0].context?.outcome).toBe(outcome);
  }
  expect(show).not.toHaveBeenCalled();
  stop();
});
