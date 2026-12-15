import type { SupabaseClient } from "@supabase/supabase-js";
import { getGameModule } from "@playground/game-logic";
import {
  cleanupGameSaves,
  createCompletionSweep,
  persistAdmissionHeartbeat,
  persistGameEnded,
  persistTerminalGame,
  persistGameRematch,
  persistGameResumed,
  persistGameStopped,
  persistRecessPause
} from "./lifecycle";
import { assignPlayer, deleteRoom, getOrCreateRoom, type DrawingRoomContext } from "./room";

/**
 * Layer 2 — persistence boundaries for game lifecycle. Uses a chained
 * mock Supabase builder so we can assert the column payload and session ID.
 */
function makeMockSupabase() {
  // PostgREST-style thenable: each filter method returns the same builder so
  // callers can keep chaining, and the builder resolves on await.
  const builder: {
    eq: jest.Mock;
    in: jest.Mock;
    select: jest.Mock;
    maybeSingle: jest.Mock;
    then: (
      resolve: (v: { data: null; error: null }) => void
    ) => void;
  } = {
    eq: jest.fn(),
    in: jest.fn(),
    select: jest.fn(),
    maybeSingle: jest.fn().mockResolvedValue({ data: { id: "saved-session" }, error: null }),
    then: (resolve) => resolve({ data: null, error: null })
  };
  builder.eq.mockReturnValue(builder);
  builder.in.mockReturnValue(builder);
  builder.select.mockReturnValue(builder);
  const update = jest.fn().mockReturnValue(builder);
  const from = jest.fn().mockReturnValue({ update });
  const rpc = jest.fn().mockResolvedValue({ error: null });
  return {
    supabase: { from, rpc } as unknown as Parameters<
      typeof persistGameEnded
    >[0]["supabase"],
    from,
    update,
    eq: builder.eq,
    in: builder.in,
    maybeSingle: builder.maybeSingle,
    rpc
  };
}

describe("persistAdmissionHeartbeat", () => {
  const sessionId = "drawing-session";

  function drawingRoom(drawingContext: DrawingRoomContext) {
    return getOrCreateRoom(sessionId, {
      gameId: "drawing-game",
      gameKey: "drawing",
      module: getGameModule("drawing")!,
      drawingContext,
      gender: "all",
      hostId: null
    });
  }

  afterEach(() => deleteRoom(sessionId));

  it("keeps classroom guest and delegate identities out of game presence writes", async () => {
    const m = makeMockSupabase();
    const room = drawingRoom({ boardMode: "classroom", classroomId: "classroom", roomCode: "ROOM" });
    assignPlayer(room, "guest-example", "Guest");
    assignPlayer(room, "delegate:7f6bf31a-c984-4ce9-973d-45296fdacb9e", "Cohost");
    expect(room.players.size).toBe(2);

    await persistAdmissionHeartbeat(m.supabase, room);

    expect(m.from).not.toHaveBeenCalled();
  });

  it("renews presence for an ordinary drawing game with the IDs and names in the same order", async () => {
    const m = makeMockSupabase();
    const room = drawingRoom({ boardMode: "game" });
    const firstUserId = "12ce6b29-a7a4-48d7-8dee-c817c61e97dd";
    const secondUserId = "9b1f8d89-166b-4297-a452-a318c41b8ca1";
    assignPlayer(room, firstUserId, "First player");
    assignPlayer(room, secondUserId, "Second player");

    await persistAdmissionHeartbeat(m.supabase, room);

    expect(m.from).toHaveBeenCalledWith("game_sessions");
    expect(m.update).toHaveBeenCalledWith({
      connected_player_ids: [firstUserId, secondUserId],
      connected_player_names: ["First player", "Second player"]
    });
    expect(m.eq).toHaveBeenCalledWith("id", sessionId);
    expect(m.in).toHaveBeenCalledWith("status", ["waiting", "playing"]);
  });
});

describe("persistGameEnded", () => {
  it("writes status='completed' with the final game_state and ended_at", async () => {
    const m = makeMockSupabase();
    await persistGameEnded({
      supabase: m.supabase,
      sessionId: "sess-end",
      gameState: { status: "won", winner: "X" },
      endedAt: "2026-04-21T10:00:00.000Z"
    });

    expect(m.from).toHaveBeenCalledWith("game_sessions");
    const payload = m.update.mock.calls[0][0] as {
      status: string;
      game_state: { status: string };
      ended_at: string;
      last_activity: string;
    };
    expect(payload.status).toBe("completed");
    expect(payload.game_state.status).toBe("won");
    expect(payload.ended_at).toBe("2026-04-21T10:00:00.000Z");
    expect(payload.last_activity).toBe("2026-04-21T10:00:00.000Z");
    expect(m.eq).toHaveBeenCalledWith("id", "sess-end");
  });
});

describe("persistTerminalGame", () => {
  it("stages the round and reports a superseded write without confirming it", async () => {
    const rpc = jest.fn()
      .mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ data: "superseded", error: null });
    const supabase = { rpc } as unknown as SupabaseClient;

    await expect(persistTerminalGame({
      supabase, sessionId: "session", round: "old-round", completionId: "completion",
      gameState: { winner: "X" }, endedAt: "2026-04-21T10:00:00.000Z"
    })).resolves.toBe("superseded");

    expect(rpc).toHaveBeenNthCalledWith(1, "queue_game_round_completion", expect.objectContaining({
      p_session_id: "session", p_round_id: "old-round", p_completion_id: "completion",
      p_game_state: { winner: "X" }
    }));
    expect(rpc).toHaveBeenNthCalledWith(2, "flush_game_round_completion", {
      p_session_id: "session", p_round_id: "old-round", p_completion_id: "completion"
    });
  });
});

describe("persistGameRematch", () => {
  it("sets status='playing', clears ended_at and stopped_by, writes fresh game_state", async () => {
    const m = makeMockSupabase();
    const fresh = {
      board: Array(9).fill(null),
      next: "X",
      status: "playing",
      winner: null,
      winningLine: null,
      seats: {}
    };
    await persistGameRematch({
      supabase: m.supabase,
      sessionId: "sess-rematch",
      gameState: fresh,
      now: "2026-04-21T14:00:00.000Z"
    });

    const payload = m.update.mock.calls[0][0] as {
      status: string;
      game_state: typeof fresh;
      ended_at: null;
      stopped_by: null;
      last_activity: string;
    };
    expect(payload.status).toBe("playing");
    expect(payload.ended_at).toBeNull();
    expect(payload.stopped_by).toBeNull();
    expect(payload.game_state).toEqual(fresh);
    expect(payload.last_activity).toBe("2026-04-21T14:00:00.000Z");
    expect(m.eq).toHaveBeenCalledWith("id", "sess-rematch");
  });
});

describe("persistGameStopped", () => {
  it("records stopped_by alongside status='completed'", async () => {
    const m = makeMockSupabase();
    await persistGameStopped({
      supabase: m.supabase,
      sessionId: "sess-stop",
      stoppedBy: "host-user",
      gameState: { status: "playing" },
      endedAt: "2026-04-21T10:05:00.000Z"
    });

    const payload = m.update.mock.calls[0][0] as {
      status: string;
      stopped_by: string;
      ended_at: string;
    };
    expect(payload.status).toBe("completed");
    expect(payload.stopped_by).toBe("host-user");
    expect(payload.ended_at).toBe("2026-04-21T10:05:00.000Z");
    expect(m.eq).toHaveBeenCalledWith("id", "sess-stop");
  });
});

describe("persistRecessPause", () => {
  it("snapshots game_state with status='paused' on the recess boundary", async () => {
    const m = makeMockSupabase();
    const snapshot = { board: ["X", null, null], next: "O" };
    await persistRecessPause({
      supabase: m.supabase,
      sessionId: "sess-recess",
      gameState: snapshot,
      now: "2026-04-21T10:30:00.000Z"
    });

    const payload = m.update.mock.calls[0][0] as {
      status: string;
      game_state: typeof snapshot;
      last_activity: string;
    };
    expect(payload.status).toBe("paused");
    expect(payload.game_state).toEqual(snapshot);
    expect(payload.last_activity).toBe("2026-04-21T10:30:00.000Z");
    expect(m.eq).toHaveBeenCalledWith("id", "sess-recess");
    expect(m.in).toHaveBeenCalledWith("status", ["waiting", "playing", "paused"]);
  });

  it("fails a stale pause after the session has completed", async () => {
    const m = makeMockSupabase();
    m.maybeSingle.mockResolvedValue({ data: null, error: null });
    await expect(persistRecessPause({
      supabase: m.supabase,
      sessionId: "expired",
      gameState: { board: ["X"] }
    })).rejects.toThrow("SESSION_COMPLETED");
  });
});

describe("persistGameResumed", () => {
  it.each([true, false])("reports whether the paused row was resumed (%s)", async (updated) => {
    const m = makeMockSupabase();
    m.maybeSingle.mockResolvedValue({ data: updated ? { id: "room" } : null, error: null });
    await expect(persistGameResumed({
      supabase: m.supabase,
      sessionId: "room",
      connectedPlayerIds: ["host"],
      connectedPlayerNames: ["Host"]
    })).resolves.toBe(updated);

    expect(m.eq).toHaveBeenCalledWith("id", "room");
    expect(m.eq).toHaveBeenCalledWith("status", "paused");
  });
});

describe("cleanupGameSaves", () => {
  it("calls the database save-retention policy", async () => {
    const m = makeMockSupabase();
    await cleanupGameSaves(m.supabase);
    expect(m.rpc).toHaveBeenCalledWith("cleanup_game_saves");
  });

  it("surfaces cleanup failures to the scheduler", async () => {
    const m = makeMockSupabase();
    const error = new Error("cleanup unavailable");
    m.rpc.mockResolvedValue({ error });
    await expect(cleanupGameSaves(m.supabase)).rejects.toBe(error);
  });
});

describe("durable completion sweep", () => {
  it("skips only two five-second ticks after an empty sweep and wakes for local jobs", async () => {
    const { supabase, rpc } = makeMockSupabase();
    rpc.mockResolvedValue({ data: false, error: null });
    const sweep = createCompletionSweep(supabase);
    await sweep(false);
    await sweep(false);
    await sweep(false);
    expect(rpc).toHaveBeenCalledTimes(1);
    await sweep(false);
    await sweep(true);
    expect(rpc).toHaveBeenCalledTimes(3);
    rpc.mockResolvedValue({ data: true, error: null });
    await sweep(false);
    await sweep(false);
    expect(rpc).toHaveBeenCalledTimes(5);
    expect(rpc).toHaveBeenLastCalledWith("sweep_game_completions");
  });

  it("prevents overlapping sweeps and retries on the next tick after errors", async () => {
    const { supabase, rpc } = makeMockSupabase();
    const sweep = createCompletionSweep(supabase);
    rpc.mockResolvedValueOnce({ error: new Error("offline") });
    const flight = sweep(false);
    const second = sweep(true);
    await expect(flight).rejects.toThrow("offline");
    await second;
    expect(rpc).toHaveBeenCalledTimes(1);
    await sweep(false);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("does not add idle delay after a slow empty response", async () => {
    const { supabase, rpc } = makeMockSupabase();
    const sweep = createCompletionSweep(supabase);
    const clock = jest.spyOn(Date, "now").mockReturnValue(1);
    try {
      rpc.mockResolvedValue({ data: false, error: null });
      const flight = sweep(false);
      clock.mockReturnValue(7001);
      await flight;
      await sweep(false);
      expect(rpc).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });

  it("uses the old worker until the new RPC is available", async () => {
    const { supabase, rpc } = makeMockSupabase();
    const sweep = createCompletionSweep(supabase);
    const clock = jest.spyOn(Date, "now").mockReturnValue(1);
    try {
      rpc.mockResolvedValueOnce({ error: { code: "PGRST202" } });
      await sweep(false);
      await sweep(false);
      clock.mockReturnValue(60_001);
      await sweep(false);
      expect(rpc.mock.calls.map(([name]) => name)).toEqual([
        "sweep_game_completions", "flush_game_completions", "flush_game_completions", "sweep_game_completions",
      ]);
    } finally { clock.mockRestore(); }
  });
});
