import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Supabase writes for `game_sessions` on join/leave. Kept in its own module
 * so it can be unit-tested with a mocked client (see joinRoomPersist.test.ts
 * and leaveRoom.test.ts). `index.ts` must never reach into `supabaseAdmin`
 * for these two hot paths directly.
 */

export interface PersistJoinArgs {
  supabase: SupabaseClient;
  sessionId: string;
  userId: string;
  displayName: string;
  connectedPlayerIds?: string[];
  connectedPlayerNames?: string[];
  /** Room's in-memory game status; when the ruleset is still idle we leave session.status alone. */
  roomStatusIsIdle: boolean;
  peakPlayerCount?: number;
}

/**
 * Returns `true` for a new roster member, `false` for an existing member
 * whose connected presence and waiting-room transition were refreshed.
 */
export async function persistPlayerJoin(
  args: PersistJoinArgs
): Promise<boolean> {
  const { data, error } = await args.supabase.rpc("persist_board_player_join", {
    p_session_id: args.sessionId,
    p_user_id: args.userId,
    p_display_name: args.displayName,
    p_connected_player_ids: args.connectedPlayerIds ?? [],
    p_connected_player_names: args.connectedPlayerNames ?? [],
    p_room_idle: args.roomStatusIsIdle,
    p_peak_player_count: args.peakPlayerCount ?? null
  });
  if (error) throw error;
  return data === true;
}

/**
 * Child overflow viewers are active chat participants, but deliberately never
 * become game-session players. This presence list is only for chat RLS.
 */
export async function persistChildSpectatorPresence(args: {
  supabase: SupabaseClient;
  sessionId: string;
  userIds: string[];
}): Promise<void> {
  const { error } = await args.supabase
    .from("game_sessions")
    .update({ connected_observer_ids: args.userIds })
    .eq("id", args.sessionId);
  if (error) throw error;
}

export interface LeaveResult {
  newHostId?: string;
  roomEmpty: boolean;
}

export interface PersistLeaveArgs {
  supabase: SupabaseClient;
  sessionId: string;
  result: LeaveResult;
  unstarted?: boolean;
  connectedPlayerIds?: string[];
  connectedPlayerNames?: string[];
  gameState?: unknown;
  peakPlayerCount?: number;
}

/**
 * Mirrors the disconnect persistence block: if host transferred, write the
 * new host; if room went empty, mark the session paused.
 */
export async function persistPlayerLeave(
  args: PersistLeaveArgs
): Promise<void> {
  const {
    supabase,
    sessionId,
    result,
    connectedPlayerIds = [],
    connectedPlayerNames = [],
    gameState,
    peakPlayerCount
  } = args;
  if (result.newHostId) {
    const { data: kp, error: profileError } = await supabase
      .from("kid_profiles")
      .select("grade, full_name")
      .eq("id", result.newHostId)
      .maybeSingle();
    if (profileError) throw profileError;
    const { error } = await supabase
      .from("game_sessions")
      .update({
        host_id: result.newHostId,
        host_name: kp?.full_name ?? connectedPlayerNames[0] ?? "שחקן",
        host_grade: kp?.grade ?? null,
        connected_player_ids: connectedPlayerIds,
        connected_player_names: connectedPlayerNames,
        last_activity: new Date().toISOString(),
        ...(peakPlayerCount !== undefined ? { peak_player_count: peakPlayerCount } : {})
      })
      .eq("id", sessionId);
    if (error) throw error;
  }
  if (result.roomEmpty) {
    const payload: {
      status: "paused" | "waiting";
      game_state?: Record<string, unknown>;
      connected_player_ids: string[];
      connected_player_names: string[];
      last_activity: string;
      peak_player_count?: number;
    } = {
      status: args.unstarted ? "waiting" : "paused",
      connected_player_ids: connectedPlayerIds,
      connected_player_names: connectedPlayerNames,
      last_activity: new Date().toISOString()
    };
    if (gameState !== undefined) {
      payload.game_state = gameState as Record<string, unknown>;
    }
    if (peakPlayerCount !== undefined) {
      payload.peak_player_count = peakPlayerCount;
    }
    const { error } = await supabase
      .from("game_sessions")
      .update(payload)
      .eq("id", sessionId)
      .in("status", ["waiting", "playing", "paused"]);
    if (error) throw error;
  } else if (!result.newHostId) {
    const { error } = await supabase
      .from("game_sessions")
      .update({
        connected_player_ids: connectedPlayerIds,
        connected_player_names: connectedPlayerNames,
        last_activity: new Date().toISOString(),
        ...(peakPlayerCount !== undefined ? { peak_player_count: peakPlayerCount } : {})
      })
      .eq("id", sessionId);
    if (error) throw error;
  }
}

/** Drawing checkpoints are durable while a classroom remains active. */
export async function persistDrawingCheckpoint(
  supabase: SupabaseClient,
  sessionId: string,
  gameState: unknown
): Promise<void> {
  const { error } = await supabase
    .from("game_sessions")
    .update({
      game_state: gameState as Record<string, unknown>,
      last_activity: new Date().toISOString()
    })
    .eq("id", sessionId)
    .in("status", ["waiting", "playing", "paused"]);
  if (error) throw error;
}
