import { drawingModule, tictactoeModule } from "@playground/game-logic";
import { persistPlayerLeave } from "./sessionPersistence";
import {
  assignPlayer,
  getOrCreateRoom,
  hasOtherRoomSocket,
  preservesHostOnDisconnect,
  removePlayerFromRoom
} from "./room";

/**
 * Layer 2 — LEAVE_ROOM intent must trigger the same persistence + host
 * transfer as a raw disconnect. We cover both legs:
 *   - host leaves with another player still connected -> write host_id
 *   - last player leaves -> write status='paused'
 */
describe("LEAVE_ROOM persistence (mirrors disconnect)", () => {
  function makeMockSupabase() {
    const inGs = jest.fn().mockResolvedValue({ data: null, error: null });
    const eqGs = jest.fn().mockReturnValue({ in: inGs });
    const updateGs = jest.fn().mockReturnValue({ eq: eqGs });
    const maybeSingleKp = jest
      .fn()
      .mockResolvedValue({ data: { grade: "ד", full_name: "Guest" }, error: null });
    const eqKp = jest.fn().mockReturnValue({ maybeSingle: maybeSingleKp });
    const selectKp = jest.fn().mockReturnValue({ eq: eqKp });
    const from = jest.fn((table: string) => {
      if (table === "kid_profiles") {
        return { select: selectKp };
      }
      return { update: updateGs };
    });
    return {
      supabase: { from } as unknown as Parameters<
        typeof persistPlayerLeave
      >[0]["supabase"],
      from,
      updateGs,
      eqGs,
      inGs,
      selectKp,
      eqKp,
      maybeSingleKp
    };
  }

  it("writes the new host_id when the host leaves with others remaining", async () => {
    const sessionId = "sess-leave-1";
    const room = getOrCreateRoom(sessionId, {
      gameId: "g1",
      gameKey: tictactoeModule.key,
      module: tictactoeModule,
      gender: "boy",
      hostId: "host-user"
    });
    assignPlayer(room, "host-user", "Host");
    assignPlayer(room, "guest-user", "Guest");

    const result = removePlayerFromRoom(sessionId, "host-user");
    expect(result.newHostId).toBe("guest-user");
    expect(result.roomEmpty).toBe(false);

    const m = makeMockSupabase();
    m.eqGs.mockResolvedValue({ data: null, error: null } as never);
    await persistPlayerLeave({ supabase: m.supabase, sessionId, result });

    expect(m.from).toHaveBeenCalledWith("kid_profiles");
    expect(m.selectKp).toHaveBeenCalledWith("grade, full_name");
    expect(m.from).toHaveBeenCalledWith("game_sessions");
    expect(m.updateGs).toHaveBeenCalledTimes(1);
    const payload = m.updateGs.mock.calls[0][0] as {
      host_id: string;
      host_name: string;
      host_grade: string;
    };
    expect(payload.host_id).toBe("guest-user");
    expect(payload.host_name).toBe("Guest");
    expect(payload.host_grade).toBe("ד");
    expect(m.eqGs).toHaveBeenCalledWith("id", sessionId);
  });

  it("writes status='paused' when the last player leaves (only waiting/playing rows)", async () => {
    const sessionId = "sess-leave-2";
    const room = getOrCreateRoom(sessionId, {
      gameId: "g1",
      gameKey: tictactoeModule.key,
      module: tictactoeModule,
      gender: "girl",
      hostId: "solo-user"
    });
    assignPlayer(room, "solo-user", "Solo");
    const result = removePlayerFromRoom(sessionId, "solo-user");
    expect(result.roomEmpty).toBe(true);

    const m = makeMockSupabase();
    await persistPlayerLeave({ supabase: m.supabase, sessionId, result });

    expect(m.updateGs).toHaveBeenCalledTimes(1);
    const payload = m.updateGs.mock.calls[0][0] as { status: string };
    expect(payload.status).toBe("paused");
    expect(m.inGs).toHaveBeenCalledWith("status", ["waiting", "playing", "paused"]);
  });

  it("keeps an empty, unstarted lobby waiting so its invitation remains usable", async () => {
    const m = makeMockSupabase();
    await persistPlayerLeave({ supabase: m.supabase, sessionId: "waiting", result: { roomEmpty: true }, unstarted: true });
    expect(m.updateGs.mock.calls[0][0].status).toBe("waiting");
  });
  it("does not persist a host change when a paused host leaves", async () => {
    const sessionId = "sess-paused-host-leave";
    const room = getOrCreateRoom(sessionId, {
      gameId: "g1",
      gameKey: tictactoeModule.key,
      module: tictactoeModule,
      gender: "girl",
      hostId: "host-user",
      paused: true
    });
    assignPlayer(room, "host-user", "Host");
    assignPlayer(room, "guest-user", "Guest");
    const result = removePlayerFromRoom(sessionId, "host-user");

    const m = makeMockSupabase();
    await persistPlayerLeave({ supabase: m.supabase, sessionId, result });

    expect(m.from).not.toHaveBeenCalledWith("kid_profiles");
    const payload = m.updateGs.mock.calls[0][0] as { host_id?: string };
    expect(payload.host_id).toBeUndefined();
  });

  it("does not downgrade completed rows when the last player leaves (filter excludes completed)", async () => {
    const sessionId = "sess-leave-completed";
    const m = makeMockSupabase();
    await persistPlayerLeave({
      supabase: m.supabase,
      sessionId,
      result: { roomEmpty: true }
    });

    expect(m.updateGs).toHaveBeenCalledTimes(1);
    expect(m.inGs).toHaveBeenCalledWith("status", ["waiting", "playing", "paused"]);
  });

  it("transfers ordinary drawing hosts but preserves classroom drawing hosts", () => {
    const gameRoom = getOrCreateRoom("drawing-game-host", {
      gameId: "drawing",
      gameKey: drawingModule.key,
      module: drawingModule,
      gender: "all",
      hostId: "host",
      drawingContext: { boardMode: "game" }
    });
    assignPlayer(gameRoom, "host", "Host");
    assignPlayer(gameRoom, "guest", "Guest");
    expect(preservesHostOnDisconnect(gameRoom)).toBe(false);
    expect(removePlayerFromRoom(gameRoom.sessionId, "host").newHostId).toBe("guest");

    const classroomRoom = getOrCreateRoom("drawing-classroom-host", {
      gameId: "drawing",
      gameKey: drawingModule.key,
      module: drawingModule,
      gender: "all",
      hostId: "teacher",
      drawingContext: { boardMode: "classroom", classroomId: "class", roomCode: "ROOM" }
    });
    assignPlayer(classroomRoom, "teacher", "Teacher");
    assignPlayer(classroomRoom, "student", "Student");
    expect(preservesHostOnDisconnect(classroomRoom)).toBe(true);
  });
});

it("only the last player tab triggers host transfer and rejoining does not take it back", () => {
  const sessionId = "host-tabs";
  const room = getOrCreateRoom(sessionId, {
    gameId: "g", gameKey: tictactoeModule.key, module: tictactoeModule, gender: "boy", hostId: "host"
  });
  assignPlayer(room, "host", "Host");
  assignPlayer(room, "guest", "Guest");
  const data = { userId: "host", sessionId, isSpectator: false };
  const peers = [
    { id: "first", data }, { id: "observer", data: { ...data, isSpectator: true } },
    { id: "guest", data: { ...data, userId: "guest" } }, { id: "second", data }
  ];
  expect(hasOtherRoomSocket(peers, "first", sessionId, "host", false)).toBe(true);
  expect(hasOtherRoomSocket(peers.slice(1), "second", sessionId, "host", false)).toBe(false);
  expect(removePlayerFromRoom(sessionId, "host").newHostId).toBe("guest");
  room.paused = true;
  assignPlayer(room, "host", "Host");
  expect(room.hostId).toBe("guest");
  expect(room.players.size).toBe(2);
});
