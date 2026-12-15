import { createRealtimeRefresh } from "@/lib/realtimeRefresh";
import { useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { freshSessionPresence } from "@/lib/sessionPresence";
import { reportCaughtError } from "@/utils/telemetry";
import { backendUnavailable, FeatureRequestError, FeatureRetryGate } from "@/lib/featureRecovery";

export interface OpenGameRow {
  id: string;
  game_id: string;
  host_id: string;
  host_name: string;
  player_ids: string[];
  player_names: string[];
  connected_player_names: string[];
  voxel_presence_expires_at: string | null;
  status: "waiting" | "playing" | "paused" | "completed";
  is_open: boolean;
  gender: "boy" | "girl";
  host_grade: string | null;
  created_at: string;
  last_activity: string;
  games: { name_he: string; game_url: string; max_players: number } | null;
}

type RoomUpdate = Pick<OpenGameRow, "id" | "is_open" | "status" | "player_ids" | "player_names"
  | "connected_player_names" | "voxel_presence_expires_at" | "last_activity">;

export function applyOpenGameUpdate(rows: OpenGameRow[], update: RoomUpdate, viewer: string): OpenGameRow[] {
  const index = rows.findIndex(row => row.id === update.id);
  if (index < 0) return rows;
  if (!update.is_open || !["waiting", "playing"].includes(update.status) || update.player_ids.includes(viewer)) {
    return rows.filter(row => row.id !== update.id);
  }

  const row = rows[index];
  const expiry = update.voxel_presence_expires_at;
  // A delayed Voxel heartbeat must not replace a later roster or undo a departure.
  if (expiry && Date.parse(update.last_activity) < Date.parse(row.last_activity)) return rows;
  const sameRoster = row.status === update.status &&
    JSON.stringify(row.player_ids) === JSON.stringify(update.player_ids) &&
    JSON.stringify(row.player_names) === JSON.stringify(update.player_names) &&
    JSON.stringify(row.connected_player_names) === JSON.stringify(update.connected_player_names);
  if (sameRoster && (expiry === row.voxel_presence_expires_at ||
    (expiry && row.voxel_presence_expires_at && Date.parse(expiry) < Date.parse(row.voxel_presence_expires_at)))) {
    return rows;
  }

  const next = rows.slice();
  next[index] = freshSessionPresence({
    ...row,
    status: update.status,
    player_ids: update.player_ids,
    player_names: update.player_names,
    connected_player_names: update.connected_player_names,
    voxel_presence_expires_at: expiry,
    last_activity: update.last_activity,
  });
  return next;
}

const OPEN_GAMES_REFETCH_MS = 400;

/**
 * Open sessions in the same-gender partition the current kid can join.
 * RLS already restricts rows to same-gender via kid_profiles.gender match
 * through the existing `game_sessions_select_participant_or_gender` policy.
 */
export function useOpenGames(userId: string | undefined, gender: "boy" | "girl" | undefined) {
  const [rows, setRows] = useState<OpenGameRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const previousScope = useRef("");
  const refetchTimerRef = useRef<number | null>(null);

  const rowsRef = useRef<OpenGameRow[]>([]);
  rowsRef.current = rows;
  const userIdRef = useRef<string | undefined>(userId);
  userIdRef.current = userId;

  useEffect(() => {
    if (!userId || !gender) {
      setRows([]);
      return;
    }
    let cancelled = false;
    if (previousScope.current !== `${userId}:${gender}`) {
      setRows([]);
      setError("");
      previousScope.current = `${userId}:${gender}`;
    }
    setLoading(true);
    const retryGate = new FeatureRetryGate();

    const refetch = async () => {
      if (!retryGate.allows()) return false;
      try {
        const { data, error } = await supabase
          .from("game_sessions")
          .select(
            "id, game_id, host_id, host_name, player_ids, player_names, connected_player_names, voxel_presence_expires_at, status, is_open, gender, host_grade, created_at, last_activity, games ( name_he, game_url, max_players )",
          )
          .eq("is_open", true)
          .in("status", ["waiting", "playing"])
          .order("created_at", { ascending: false })
          .limit(40);
        if (cancelled) return;
        if (error)
          throw new FeatureRequestError("Open games unavailable", backendUnavailable(error));
        if (!Array.isArray(data) || !data.every((row) => Array.isArray(row?.player_ids)))
          throw new Error("INVALID_OPEN_GAMES");
        const filtered = ((data ?? []) as unknown as OpenGameRow[]).filter((r) => {
          if (r.player_ids.includes(userId)) return false;
          // Voxel admission has no player-count ceiling. Board games retain their
          // existing join/spectator choice in the catalog UI.
          return true;
        });
        setRows(filtered.map((row) => freshSessionPresence(row)));
        setError("");
        retryGate.success();
      } catch (error) {
        if (cancelled) return;
        retryGate.fail(error);
        setError("לא ניתן לעדכן חדרים פתוחים כרגע");
        reportCaughtError("Open games query failed", error, {
          appArea: "open-games",
          operation: "list",
        });
        return false;
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    const scheduleRefetch = () => {
      if (refetchTimerRef.current !== null) {
        window.clearTimeout(refetchTimerRef.current);
      }
      refetchTimerRef.current = window.setTimeout(() => {
        refetchTimerRef.current = null;
        recovery.refresh();
      }, OPEN_GAMES_REFETCH_MS);
    };

    const recovery = createRealtimeRefresh("open-games", refetch);

    const handleRealtime = (payload: any) => {
      if (cancelled) return;
      const currentUserId = userIdRef.current;
      if (!currentUserId) return;

      if (payload.eventType === "INSERT") {
        scheduleRefetch();
      } else if (payload.eventType === "DELETE") {
        setRows((prev) => prev.filter((r) => r.id !== payload.old.id));
      } else if (payload.eventType === "UPDATE") {
        const newRow = payload.new;
        if (
          !Array.isArray(newRow?.player_ids) ||
          !Array.isArray(newRow.player_names) ||
          !Array.isArray(newRow.connected_player_names)
        ) {
          scheduleRefetch();
          return;
        }
        if (rowsRef.current.some(row => row.id === newRow.id)) {
          setRows(current => applyOpenGameUpdate(current, newRow, currentUserId));
        } else if (newRow.is_open && ["waiting", "playing"].includes(newRow.status) &&
          !newRow.player_ids.includes(currentUserId)) {
          scheduleRefetch();
        }
      }
    };

    recovery.subscribe(() => supabase
      .channel(`open-games:${userId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "game_sessions",
          filter: `gender=eq.${gender}`,
        },
        handleRealtime,
      )
    );

    const presenceTimer = window.setInterval(
      () =>
        setRows((current) => {
          const next = current.map((row) => freshSessionPresence(row));
          return next.some((row, index) => row !== current[index]) ? next : current;
        }),
      1000,
    );
    return () => {
      window.clearInterval(presenceTimer);
      cancelled = true;
      recovery.dispose();
      if (refetchTimerRef.current !== null) {
        window.clearTimeout(refetchTimerRef.current);
      }
    };
  }, [userId, gender, attempt]);

  return { rows, loading, error, refetch: () => setAttempt((value) => value + 1) };
}
