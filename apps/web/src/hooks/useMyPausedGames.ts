import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { freshSessionPresence } from "@/lib/sessionPresence";
import { isClassroomDrawingSession } from "@/lib/drawingSessionScope";
import { reportCaughtError } from "@/utils/telemetry";
import { backendUnavailable, FeatureRequestError, FeatureRetryGate } from "@/lib/featureRecovery";

export interface MyPausedGameRow {
  id: string;
  status: "paused" | "playing";
  host_name: string;
  game_id: string;
  last_activity: string | null;
  connected_player_ids: string[];
  connected_player_names: string[];
  invitation_code: string;
  games: { name_he: string; game_url: string } | null;
  voxel_presence_expires_at: string | null;
  game_challenges?: { withdrawn_by: string | null }[];
}

/**
 * Active sessions this kid is still listed on but is not currently connected to.
 * A session can be playing while other roster members have yet to rejoin.
 */
export function useMyPausedGames(userId: string | undefined, gender: "boy" | "girl" | undefined) {
  const [rows, setRows] = useState<MyPausedGameRow[]>([]);
  const [now, setNow] = useState(Date.now);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const retryGate = useRef(new FeatureRetryGate());
  const prevUserIdRef = useRef<string | undefined>(undefined);

  const rowsRef = useRef<MyPausedGameRow[]>([]);
  rowsRef.current = rows;
  const userIdRef = useRef<string | undefined>(userId);
  userIdRef.current = userId;

  const refetch = useCallback(
    async (manual = false) => {
      if (userIdRef.current !== userId) return;
      if (!userId) {
        setRows([]);
        setLoading(false);
        return;
      }
      if (!retryGate.current.allows(manual)) return;
      const version = ++requestVersion.current;
      try {
        const { data, error } = await supabase
          .from("game_sessions")
          .select(
            "id, status, host_name, game_id, last_activity, invitation_code, connected_player_ids, connected_player_names, voxel_presence_expires_at, games ( name_he, game_url ), game_challenges ( withdrawn_by )",
          )
          .in("status", ["paused", "playing"])
          .contains("player_ids", [userId])
          .not("invitation_code", "like", "class-draw-%")
          .order("last_activity", { ascending: false })
          .limit(20)
          .abortSignal(AbortSignal.timeout(8000));
        if (userIdRef.current !== userId || version !== requestVersion.current) return;
        if (error)
          throw new FeatureRequestError("Paused games unavailable", backendUnavailable(error));
        if (!Array.isArray(data) || !data.every((row) => Array.isArray(row?.connected_player_ids)))
          throw new Error("INVALID_PAUSED_GAMES");
        setRows(data as unknown as MyPausedGameRow[]);
        setNow(Date.now());
        setError("");
        retryGate.current.success();
        return true;
      } catch (error) {
        if (userIdRef.current !== userId || version !== requestVersion.current) return;
        retryGate.current.fail(error);
        setError("לא ניתן לעדכן את המשחקים השמורים כרגע");
        reportCaughtError("Paused games query failed", error, {
          appArea: "paused-games",
          operation: "list",
        });
        return false;
      } finally {
        if (userIdRef.current === userId && version === requestVersion.current) setLoading(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    if (!userId || !gender) {
      setRows([]);
      setLoading(false);
      prevUserIdRef.current = undefined;
      return;
    }

    const userChanged = prevUserIdRef.current !== userId;
    prevUserIdRef.current = userId;
    if (userChanged) {
      retryGate.current.success();
      setRows([]);
      setError("");
      setLoading(true);
    }

    const recovery = createRealtimeRefresh("saved-games", async () => (await refetch()) === true);
    recovery.subscribe(() => supabase
      .channel(`paused-games:${userId}`)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "game_sessions", filter: `gender=eq.${gender}`,
      }, (payload) => {
        const row = payload.new as Partial<MyPausedGameRow> & { player_ids?: string[] };
        const previous = rowsRef.current.find((item) => item.id === (row.id ?? (payload.old as { id?: string }).id));
        const relevant = row.player_ids?.includes(userId) &&
          (row.status === "playing" || row.status === "paused") &&
          !isClassroomDrawingSession(row.invitation_code ?? "");
        if (!relevant && !previous) return;
        if (payload.eventType === "UPDATE" && relevant && previous &&
          previous.status === row.status && previous.host_name === row.host_name &&
          previous.game_id === row.game_id && previous.last_activity === row.last_activity &&
          previous.voxel_presence_expires_at === row.voxel_presence_expires_at &&
          previous.invitation_code === row.invitation_code &&
          JSON.stringify(previous.connected_player_ids) === JSON.stringify(row.connected_player_ids) &&
          JSON.stringify(previous.connected_player_names) === JSON.stringify(row.connected_player_names)
        ) return;
        recovery.refresh();
      })
      .on("postgres_changes", {
        event: "*", schema: "public", table: "game_challenges", filter: `from_kid_id=eq.${userId}`,
      }, recovery.refresh)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "game_challenges", filter: `to_kid_id=eq.${userId}`,
      }, recovery.refresh)
    );

    const presenceTimer = legacyPolling("home") ? window.setInterval(recovery.refresh, 5000) : undefined;
    return () => {
      recovery.dispose();
      ++requestVersion.current;
      window.clearInterval(presenceTimer);
    };
  }, [userId, gender, refetch]);

  useEffect(() => {
    const deadlines = rows
      .map((row) => Date.parse(row.voxel_presence_expires_at ?? ""))
      .filter((deadline) => deadline > now);
    if (!deadlines.length) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [rows, now]);
  const visibleRows = rows.map((row) => freshSessionPresence(row, now)).filter((row) =>
    !isClassroomDrawingSession(row.invitation_code) &&
    !row.game_challenges?.some((challenge) => challenge.withdrawn_by === userId) &&
    !row.connected_player_ids.includes(userId ?? ""),
  );
  return { rows: visibleRows, loading, error, refetch: () => refetch(true) };
}
