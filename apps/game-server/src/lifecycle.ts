import type { SupabaseClient } from "@supabase/supabase-js";
import { connectedPlayers, isClassroomDrawingRoom, type Room } from "./room";

/**
 * Persistence boundaries for the game session lifecycle. Kept in their own
 * module so the socket handlers in index.ts stay thin and each helper is
 * unit-testable with a mocked Supabase client (see lifecycle.test.ts).
 */

export interface PersistGameEndedArgs {
  supabase: SupabaseClient;
  sessionId: string;
  gameState: unknown;
  connectedPlayerIds?: string[];
  connectedPlayerNames?: string[];
  endedAt?: string;
}

export async function persistGameEnded(
  args: PersistGameEndedArgs
): Promise<void> {
  const endedAt = args.endedAt ?? new Date().toISOString();
  const { error } = await args.supabase
    .from("game_sessions")
    .update({
      status: "completed",
      game_state: args.gameState as Record<string, unknown>,
      connected_player_ids: args.connectedPlayerIds ?? [],
      connected_player_names: args.connectedPlayerNames ?? [],
      ended_at: endedAt,
      last_activity: endedAt
    })
    .eq("id", args.sessionId);
  if (error) throw error;
}

export interface PersistGameStoppedArgs {
  supabase: SupabaseClient;
  sessionId: string;
  stoppedBy: string;
  gameState: unknown;
  endedAt?: string;
}

export async function persistGameStopped(
  args: PersistGameStoppedArgs
): Promise<void> {
  const endedAt = args.endedAt ?? new Date().toISOString();
  const { error } = await args.supabase
    .from("game_sessions")
    .update({
      status: "completed",
      stopped_by: args.stoppedBy,
      game_state: args.gameState as Record<string, unknown>,
      connected_player_ids: [],
      connected_player_names: [],
      is_open: false,
      ended_at: endedAt,
      last_activity: endedAt
    })
    .eq("id", args.sessionId);
  if (error) throw error;
}

type TerminalCompletion = PersistGameEndedArgs & {
  round?: string;
  completionId: string;
  stoppedBy?: string;
};

/** Commit the terminal state to an outbox before attempting the projection write. */
export async function persistTerminalGame(args: TerminalCompletion): Promise<"applied" | "superseded"> {
  if (args.round === undefined) {
    // Services can still start before the Realtime recovery migration is installed.
    if (args.stoppedBy) await persistGameStopped({ ...args, stoppedBy: args.stoppedBy });
    else await persistGameEnded(args);
    return "applied";
  }
  const { error } = await args.supabase.rpc("queue_game_round_completion", {
    p_session_id: args.sessionId,
    p_round_id: args.round,
    p_completion_id: args.completionId,
    p_game_state: args.gameState,
    p_stopped_by: args.stoppedBy ?? null,
    p_connected_player_ids: args.connectedPlayerIds ?? [],
    p_connected_player_names: args.connectedPlayerNames ?? [],
    p_ended_at: args.endedAt ?? new Date().toISOString(),
  });
  if (error) throw error;
  const { data, error: flushError } = await args.supabase.rpc("flush_game_round_completion", {
    p_session_id: args.sessionId, p_round_id: args.round, p_completion_id: args.completionId,
  });
  if (flushError) throw flushError;
  if (data !== "applied" && data !== "superseded") throw new Error("Invalid game completion response");
  return data;
}

// Called on the existing five-second retry tick, independently of local writes.
export function createCompletionSweep(supabase: SupabaseClient) {
  let running = false;
  let idleTicks = 0;
  let retryNewRpcAt = 0;
  return async (hasLocalJobs: boolean) => {
    if (running) return;
    if (!hasLocalJobs && idleTicks > 0) {
      idleTicks--;
      return;
    }
    running = true;
    idleTicks = 0;
    const started = Date.now();
    try {
      if (started >= retryNewRpcAt) {
        const { data, error } = await supabase.rpc("sweep_game_completions");
        if (!error) {
          // A slow check has already consumed at least one tick.
          if (data === false && !hasLocalJobs && Date.now() - started < 5000) idleTicks = 2;
          return;
        }
        if (error.code !== "PGRST202") throw error;
        // During a rolling deployment keep the old five-second sweep.
        retryNewRpcAt = Date.now() + 60_000;
      }
      const { error } = await supabase.rpc("flush_game_completions");
      if (error && error.code !== "PGRST202") throw error;
    } finally {
      running = false;
    }
  };
}

export interface PersistGameRematchArgs {
  supabase: SupabaseClient;
  sessionId: string;
  round?: string;
  nextRoundId?: string;
  gameState: unknown;
  playerIds?: string[];
  playerNames?: string[];
  connectedPlayerIds?: string[];
  connectedPlayerNames?: string[];
  now?: string;
}

export async function persistGameRematch(
  args: PersistGameRematchArgs
) {
  const now = args.now ?? new Date().toISOString();
  const update = args.supabase
    .from("game_sessions")
    .update({
      status: "playing",
      ...(args.nextRoundId ? { native_round: args.nextRoundId } : {}),
      game_state: args.gameState as Record<string, unknown>,
      ...(args.playerIds ? { player_ids: args.playerIds } : {}),
      ...(args.playerNames ? { player_names: args.playerNames } : {}),
      connected_player_ids: args.connectedPlayerIds ?? [],
      connected_player_names: args.connectedPlayerNames ?? [],
      ended_at: null,
      stopped_by: null,
      last_activity: now
    })
    .eq("id", args.sessionId);
  if (!args.round || !args.nextRoundId) {
    const { error } = await update;
    if (error) throw error;
    return;
  }
  const snapshot = "native_round,game_state,player_ids,player_names";
  const { data, error } = await update.eq("native_round", args.round).eq("status", "completed")
    .select(snapshot).maybeSingle();
  if (error) throw error;
  if (data?.native_round === args.nextRoundId) return data;

  // A retry can arrive after the original update committed and its response was lost.
  const { data: committed, error: lookupError } = await args.supabase.from("game_sessions")
    .select(snapshot).eq("id", args.sessionId).eq("native_round", args.nextRoundId)
    .in("status", ["playing", "paused"]).maybeSingle();
  if (lookupError) throw lookupError;
  if (!committed) throw new Error("Game round changed before rematch");
  return committed;
}

export interface PersistRecessPauseArgs {
  supabase: SupabaseClient;
  sessionId: string;
  gameState: unknown;
  connectedPlayerIds?: string[];
  connectedPlayerNames?: string[];
  now?: string;
}

/**
 * Recess-end boundary: preserve the in-memory snapshot so kids can resume
 * next recess. One UPDATE per room; the caller iterates the live room map.
 */
export async function persistRecessPause(
  args: PersistRecessPauseArgs
): Promise<void> {
  const now = args.now ?? new Date().toISOString();
  const { data, error } = await args.supabase
    .from("game_sessions")
    .update({
      status: "paused",
      game_state: args.gameState as Record<string, unknown>,
      connected_player_ids: args.connectedPlayerIds ?? [],
      connected_player_names: args.connectedPlayerNames ?? [],
      last_activity: now
    })
    .eq("id", args.sessionId)
    .in("status", ["waiting", "playing", "paused"])
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("SESSION_COMPLETED");
}

export const persistGamePaused = persistRecessPause;

export interface PersistGameResumedArgs {
  supabase: SupabaseClient;
  sessionId: string;
  connectedPlayerIds: string[];
  connectedPlayerNames: string[];
  now?: string;
}

export async function persistGameResumed(
  args: PersistGameResumedArgs
): Promise<boolean> {
  const now = args.now ?? new Date().toISOString();
  const { data, error } = await args.supabase
    .from("game_sessions")
    .update({
      status: "playing",
      connected_player_ids: args.connectedPlayerIds,
      connected_player_names: args.connectedPlayerNames,
      last_activity: now
    })
    .eq("id", args.sessionId)
    .eq("status", "paused")
    .select("id")
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

export async function persistAdmissionHeartbeat(
  supabase: SupabaseClient,
  room: Room<unknown>
): Promise<void> {
  if (
    isClassroomDrawingRoom(room) ||
    !room.players.size ||
    room.paused ||
    room.module.isTerminal(room.state)
  ) {
    return;
  }

  const players = connectedPlayers(room);
  const { error } = await supabase
    .from("game_sessions")
    .update({
      connected_player_ids: players.map((player) => player.userId),
      connected_player_names: players.map((player) => player.displayName)
    })
    .eq("id", room.sessionId)
    .in("status", ["waiting", "playing"]);
  if (error) throw error;
}

export async function cleanupGameSaves(supabase: SupabaseClient): Promise<void> {
  const { error } = await supabase.rpc("cleanup_game_saves");
  if (error) throw error;
}
