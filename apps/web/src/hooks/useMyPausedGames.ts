import { serverClock, sharedNow } from "@/lib/serverClock";
import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { freshSessionPresence } from "@/lib/sessionPresence";
import { reportCaughtError } from "@/utils/telemetry";
import { backendUnavailable, FeatureRequestError, FeatureRetryGate } from "@/lib/featureRecovery";

export interface MyPausedGameRow {
  id: string;
  status: "paused" | "playing";
  host_name: string;
  game_id: string;
  last_activity: string | null;
  player_ids: string[];
  connected_player_ids: string[];
  connected_player_names: string[];
  classroom_id: string | null;
  games: { name_he: string; game_url: string } | null;
  voxel_presence_expires_at: string | null;
  game_challenges?: { withdrawn_by: string | null }[];
}

type PresenceUpdate = Pick<MyPausedGameRow, "last_activity" | "voxel_presence_expires_at">;
const timestamp = (value: string | null) => value === null ? -Infinity : Date.parse(value);
function compareActivity(left: MyPausedGameRow, right: MyPausedGameRow) {
  return timestamp(right.last_activity) - timestamp(left.last_activity) ||
    right.id.localeCompare(left.id);
}

/**
 * Active sessions this kid is still listed on but is not currently connected to.
 * A session can be playing while other roster members have yet to rejoin.
 */
export function useMyPausedGames(userId: string | undefined, gender: "boy" | "girl" | undefined) {
  const [rows, setRows] = useState<MyPausedGameRow[]>([]);
  const [now, setNow] = useState(sharedNow);
  useEffect(() => serverClock.subscribe(() => setNow(sharedNow())), []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const retryGate = useRef(new FeatureRetryGate());
  const prevUserIdRef = useRef<string | undefined>(undefined);

  const rowsRef = useRef<MyPausedGameRow[]>([]);
  const presenceDuringRead = useRef<Map<string, PresenceUpdate> | null>(null);
  const replaceRows = useCallback((next: MyPausedGameRow[]) => {
    rowsRef.current = next;
    setRows(next);
    setNow(sharedNow());
  }, []);
  const userIdRef = useRef<string | undefined>(userId);
  userIdRef.current = userId;

  const refetch = useCallback(
    async (manual = false) => {
      if (userIdRef.current !== userId) return;
      if (!userId) {
        replaceRows([]);
        setLoading(false);
        return;
      }
      if (!retryGate.current.allows(manual)) return;
      const version = ++requestVersion.current;
      const updates = new Map<string, PresenceUpdate>();
      presenceDuringRead.current = updates;
      try {
        const { data, error } = await supabase
          .from("game_sessions")
          .select(
            "id, status, host_name, game_id, last_activity, classroom_id, player_ids, connected_player_ids, connected_player_names, voxel_presence_expires_at, games ( name_he, game_url ), game_challenges ( withdrawn_by )",
          )
          .in("status", ["paused", "playing"])
          .contains("player_ids", [userId])
          .is("classroom_id", null)
          .order("last_activity", { ascending: false, nullsFirst: false })
          .order("id", { ascending: false })
          .limit(20)
          .abortSignal(AbortSignal.timeout(8000));
        if (userIdRef.current !== userId || version !== requestVersion.current) return;
        if (error)
          throw new FeatureRequestError("Paused games unavailable", backendUnavailable(error));
        if (!Array.isArray(data) || !data.every((row) => Array.isArray(row?.connected_player_ids)))
          throw new Error("INVALID_PAUSED_GAMES");
        const next = (data as unknown as MyPausedGameRow[]).map((row) => {
          const update = updates.get(row.id);
          if (update && timestamp(update.last_activity) >= timestamp(row.last_activity) &&
              timestamp(update.voxel_presence_expires_at) >= timestamp(row.voxel_presence_expires_at))
            return { ...row, ...update };
          return row;
        });
        replaceRows(next.sort(compareActivity));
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
        if (presenceDuringRead.current === updates) presenceDuringRead.current = null;
        if (userIdRef.current === userId && version === requestVersion.current) setLoading(false);
      }
    },
    [userId, replaceRows],
  );

  useEffect(() => {
    if (!userId || !gender) {
      replaceRows([]);
      setLoading(false);
      prevUserIdRef.current = undefined;
      return;
    }

    const userChanged = prevUserIdRef.current !== userId;
    prevUserIdRef.current = userId;
    if (userChanged) {
      retryGate.current.success();
      replaceRows([]);
      setError("");
      setLoading(true);
    }

    const recovery = createRealtimeRefresh("saved-games", async () => (await refetch()) === true);
    recovery.subscribe(() => supabase
      .channel(`paused-games:${userId}`)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "game_sessions", filter: `gender=eq.${gender}`,
      }, (payload) => {
        const row = payload.new as Partial<MyPausedGameRow>;
        const previous = rowsRef.current.find((item) => item.id === (row.id ?? (payload.old as { id?: string }).id));
        const relevant = row.player_ids?.includes(userId) &&
          (row.status === "playing" || row.status === "paused") &&
          !row.classroom_id;
        if (!relevant && !previous) return;
        if (payload.eventType === "UPDATE" && relevant && previous &&
          previous.status === row.status && previous.host_name === row.host_name &&
          previous.game_id === row.game_id && previous.classroom_id === row.classroom_id &&
          JSON.stringify(previous.player_ids) === JSON.stringify(row.player_ids) &&
          JSON.stringify(previous.connected_player_ids) === JSON.stringify(row.connected_player_ids) &&
          JSON.stringify(previous.connected_player_names) === JSON.stringify(row.connected_player_names) &&
          row.last_activity !== undefined && row.voxel_presence_expires_at !== undefined
        ) {
          if (previous.last_activity === row.last_activity &&
              previous.voxel_presence_expires_at === row.voxel_presence_expires_at) return;
          if (typeof row.voxel_presence_expires_at === "string" &&
              timestamp(row.last_activity) >= timestamp(previous.last_activity) &&
              timestamp(row.voxel_presence_expires_at) >= timestamp(previous.voxel_presence_expires_at)) {
            const update = { last_activity: row.last_activity, voxel_presence_expires_at: row.voxel_presence_expires_at };
            presenceDuringRead.current?.set(previous.id, update);
            replaceRows(rowsRef.current.map((item) =>
              item.id === previous.id ? { ...item, ...update } : item,
            ).sort(compareActivity));
            return;
          }
        }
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
  }, [userId, gender, refetch, replaceRows]);

  useEffect(() => {
    const deadlines = rows
      .map((row) => Date.parse(row.voxel_presence_expires_at ?? ""))
      .filter((deadline) => deadline > now);
    if (!deadlines.length) return;
    const timer = window.setTimeout(() => setNow(sharedNow()), Math.max(0, Math.min(...deadlines) - sharedNow()));
    return () => window.clearTimeout(timer);
  }, [rows, now]);
  const visibleRows = rows.map((row) => freshSessionPresence(row, now)).filter((row) =>
    !row.classroom_id &&
    !row.game_challenges?.some((challenge) => challenge.withdrawn_by === userId) &&
    !row.connected_player_ids.includes(userId ?? ""),
  );
  return { rows: visibleRows, loading, error, refetch: () => refetch(true) };
}
