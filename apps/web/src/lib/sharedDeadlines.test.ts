import { afterEach, expect, it, vi } from "vitest";
import { chessTimeRemaining } from "../games/chessClock";
import { challengeCountdown } from "./challengePresentation";
import { freshSessionPresence } from "./sessionPresence";
import { serverClock, sharedNow } from "./serverClock";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([-24, -2, 2, 24])("keeps shared deadlines consistent at %i h skew", hours => {
  vi.useFakeTimers();
  const start = 1_800_000_000_000;
  vi.setSystemTime(start + hours * 3600000);
  vi.spyOn(serverClock, "now").mockImplementation(() => start + performance.now());
  const deadline = new Date(start + 15_000).toISOString();
  const row = { connected_player_names: ["Host"], voxel_presence_expires_at: deadline };
  expect(freshSessionPresence(row)).toBe(row);
  expect(challengeCountdown(deadline, sharedNow())).toBe("0:15");
  expect(chessTimeRemaining(15_000, start, 0)).toBe(15_000);
  vi.advanceTimersByTime(5000);
  vi.setSystemTime(start);
  expect(chessTimeRemaining(15_000, start, 0)).toBe(10_000);
  vi.advanceTimersByTime(10000);
  expect(freshSessionPresence(row).connected_player_names).toEqual([]);
  expect(challengeCountdown(deadline, sharedNow())).toBe("0:00");
  expect(chessTimeRemaining(15_000, start, 0)).toBe(0);
});

it("does not award extra chess time or send an instant timeout before synchronization", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  vi.advanceTimersByTime(3000);
  expect(chessTimeRemaining(15000, Date.now() - 7200000, 0)).toBe(12000);
  vi.spyOn(serverClock, "now").mockReturnValue(Date.now() - 200);
  expect(chessTimeRemaining(15000, Date.now(), 0)).toBe(15000);
});
