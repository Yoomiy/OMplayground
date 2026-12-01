import { afterEach, describe, expect, it, vi } from "vitest";
import { invitationRefreshDelay } from "./challengePayload";

describe("invitation refresh schedule", () => {
  const refreshAt = "2026-12-01T08:15:00Z";

  afterEach(() => vi.restoreAllMocks());

  it("uses the remaining time from the server with either direction of client clock skew", () => {
    const snapshot = { refreshAt, refreshInMs: 2500 };
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(refreshAt) + 60_000);
    expect(invitationRefreshDelay(snapshot, true, 0)).toEqual({ delay: 2550, deadline: refreshAt });
    vi.mocked(Date.now).mockReturnValue(Date.parse(refreshAt) - 60_000);
    expect(invitationRefreshDelay(snapshot, true, 0)).toEqual({ delay: 2550, deadline: refreshAt });
  });

  it("backs off when the same deadline remains after a check", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const snapshot = { refreshAt, refreshInMs: 0 };
    expect(invitationRefreshDelay(snapshot, true, 1)?.delay).toBe(1000);
    expect(invitationRefreshDelay(snapshot, true, 2)?.delay).toBe(2000);
    expect(invitationRefreshDelay(snapshot, true, 10)?.delay).toBe(45_000);
  });

  it("reconciles active invitations and older snapshots and stops when none remain", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(invitationRefreshDelay({ refreshAt }, true, 0)).toEqual({ delay: 52_500 });
    expect(invitationRefreshDelay({ refreshAt: null }, true, 0)).toEqual({ delay: 52_500 });
    expect(invitationRefreshDelay({ refreshAt: null }, false, 0)).toBeNull();
    expect(invitationRefreshDelay({ refreshAt, refreshInMs: 1000 }, false, 0))
      .toEqual({ deadline: refreshAt, delay: 1050 });
  });
});
