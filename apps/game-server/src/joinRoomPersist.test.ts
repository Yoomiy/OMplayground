import { RoomMembershipQueue } from "./roomMembershipQueue";
import { persistChildSpectatorPresence, persistPlayerJoin } from "./sessionPersistence";

const join = {
  sessionId: "room",
  userId: "guest",
  displayName: "Guest",
  connectedPlayerIds: ["host", "guest"],
  connectedPlayerNames: ["Host", "Guest"],
  roomStatusIsIdle: false,
  peakPlayerCount: 2
};

describe("persistPlayerJoin", () => {
  it.each([true, false])("uses the database result for new membership (%s)", async (newMember) => {
    const rpc = jest.fn().mockResolvedValue({ data: newMember, error: null });
    const supabase = { rpc } as unknown as Parameters<typeof persistPlayerJoin>[0]["supabase"];

    await expect(persistPlayerJoin({ ...join, supabase })).resolves.toBe(newMember);
    expect(rpc).toHaveBeenCalledWith("persist_board_player_join", {
      p_session_id: join.sessionId,
      p_user_id: join.userId,
      p_display_name: join.displayName,
      p_connected_player_ids: join.connectedPlayerIds,
      p_connected_player_names: join.connectedPlayerNames,
      p_room_idle: join.roomStatusIsIdle,
      p_peak_player_count: join.peakPlayerCount
    });
  });

  it("reports persistence failures to the join handler", async () => {
    const error = { code: "42501", message: "permission denied" };
    const rpc = jest.fn().mockResolvedValue({ data: null, error });
    const supabase = { rpc } as unknown as Parameters<typeof persistPlayerJoin>[0]["supabase"];
    await expect(persistPlayerJoin({ ...join, supabase })).rejects.toBe(error);
  });

  it("persists child observers separately from game players", async () => {
    const eq = jest.fn().mockResolvedValue({ error: null });
    const update = jest.fn().mockReturnValue({ eq });
    const supabase = { from: () => ({ update }) } as unknown as Parameters<
      typeof persistPlayerJoin
    >[0]["supabase"];

    await persistChildSpectatorPresence({ supabase, sessionId: "room", userIds: ["viewer"] });

    expect(update).toHaveBeenCalledWith({ connected_observer_ids: ["viewer"] });
    expect(eq).toHaveBeenCalledWith("id", "room");
  });
});

describe("RoomMembershipQueue", () => {
  it("waits for the first join before starting the second in the same room", async () => {
    const queue = new RoomMembershipQueue();
    let finishFirst!: () => void;
    const firstJoin = new Promise<void>(resolve => { finishFirst = resolve; });
    const first = queue.run("room", () => firstJoin);
    const secondJoin = jest.fn().mockResolvedValue(undefined);
    const second = queue.run("room", secondJoin);

    await queue.run("another-room", async () => {});
    expect(secondJoin).not.toHaveBeenCalled();

    finishFirst();
    await Promise.all([first, second]);
    expect(secondJoin).toHaveBeenCalledTimes(1);
  });
});
