import { chessModule, initialChessState, applyChessIntent } from "@playground/game-logic";
import {
  applyIntent,
  assignPlayer,
  freezeChessClock, restartChessClock,
  getOrCreateRoom,
  type Room
} from "./room";

function chessRoom(hostId = "host-user"): Room<unknown> {
  return getOrCreateRoom("sess-chess", {
    gameId: "g1",
    gameKey: "chess",
    module: chessModule,
    gender: "boy",
    hostId,
    roster: [
      { userId: hostId, displayName: "Host" },
      { userId: "guest-user", displayName: "Guest" }
    ]
  });
}

describe("chess room intents", () => {
  it("rejects set_time_control from non-host", () => {
    const room = chessRoom();
    assignPlayer(room, "host-user", "Host");
    assignPlayer(room, "guest-user", "Guest");
    room.state = chessModule.initialState([
      { userId: "host-user", displayName: "Host" },
      { userId: "guest-user", displayName: "Guest" }
    ]);

    const res = applyIntent(room, "guest-user", {
      type: "set_time_control",
      timeControl: { mode: "timed", initialMs: 60000 }
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("NOT_HOST");
    }
  });

  it("allows host to set time control before first move", () => {
    const room = chessRoom();
    assignPlayer(room, "host-user", "Host");
    assignPlayer(room, "guest-user", "Guest");
    room.state = chessModule.initialState([
      { userId: "host-user", displayName: "Host" },
      { userId: "guest-user", displayName: "Guest" }
    ]);

    const res = applyIntent(room, "host-user", {
      type: "set_time_control",
      timeControl: { mode: "timed", initialMs: 180000, incrementMs: 5000 }
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.state as ReturnType<typeof initialChessState>).timeControl).toEqual({
        mode: "timed",
        initialMs: 180000,
        incrementMs: 5000
      });
    }
  });

  it("auto-expires clock on intent when time is up", () => {
    const room = chessRoom();
    assignPlayer(room, "host-user", "Host");
    assignPlayer(room, "guest-user", "Guest");
    let state = initialChessState({ mode: "timed", initialMs: 60000 });
    state.lastTickAt = Date.now() - 70000;
    state.seats = { "host-user": "w", "guest-user": "b" };
    room.state = state;

    const res = applyIntent(room, "guest-user", { type: "offer_draw" });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.state as ReturnType<typeof initialChessState>).status).toBe("won");
      expect((res.state as ReturnType<typeof initialChessState>).timeoutWinner).toBe("b");
    }
  });

  it("swaps seat colors when player order is reversed on rematch", () => {
    const players = [
      { userId: "host-user", displayName: "Host" },
      { userId: "guest-user", displayName: "Guest" }
    ];
    const first = chessModule.initialState(players);
    const rematch = chessModule.initialState([...players].reverse());

    expect(first.seats?.["host-user"]).toBe("w");
    expect(first.seats?.["guest-user"]).toBe("b");
    expect(rematch.seats?.["host-user"]).toBe("b");
    expect(rematch.seats?.["guest-user"]).toBe("w");
  });
});

describe("timed chess interruptions", () => {
  afterEach(() => jest.restoreAllMocks());
  it.each([0, 35000, 65000])("excludes a %i ms pause even after reload", pause => {
    const now = jest.spyOn(Date, "now").mockReturnValue(100000);
    const meta = { gameId: "c", gameKey: "chess", module: chessModule, gender: "boy" as const, hostId: "host" };
    const room = getOrCreateRoom("clock-" + pause, meta);
    assignPlayer(room, "host", "Host");
    assignPlayer(room, "guest", "Guest");
    room.state = { ...initialChessState({ mode: "timed", initialMs: 60000 }), next: "b", lastTickAt: 95000 };
    freezeChessClock(room);
    expect(room.state).toMatchObject({ clocks: { b: 55000, w: 60000 }, lastTickAt: null });
    now.mockReturnValue(100000 + pause);
    const loaded = getOrCreateRoom("loaded-" + pause, {
      ...meta, paused: true, resumedState: JSON.parse(JSON.stringify(room.state))
    });
    for (const target of [room, loaded]) {
      restartChessClock(target);
      const tick = applyChessIntent(target.state, "b", { type: "check_timeout" });
      expect(tick.state).toMatchObject({ status: "playing", clocks: { b: 55000 } });
    }
    now.mockReturnValue(102000 + pause);
    expect(applyChessIntent(loaded.state, "b", { type: "check_timeout" }).state.clocks?.b).toBe(53000);
  });

  it.each([null, 1000])("restores legacy timestamp %s without charging offline time", lastTickAt => {
    jest.spyOn(Date, "now").mockReturnValue(100000);
    const room = getOrCreateRoom("legacy-" + lastTickAt, {
      gameId: "c", gameKey: "chess", module: chessModule, gender: "boy", hostId: "host", paused: true,
      resumedState: { ...initialChessState({ mode: "timed", initialMs: 60000 }), lastTickAt }
    });
    expect(room.state.lastTickAt).toBeNull();
    restartChessClock(room);
    expect(room.state.lastTickAt).toBe(lastTickAt ? 100000 : null);
    expect(room.state.clocks?.w).toBe(60000);
  });
});
