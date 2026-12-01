import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./useAuth";
import { supabase } from "@/lib/supabase";
import {
  backendUnavailable,
  FeatureRequestError,
  FeatureRetryGate,
  isRecord,
} from "@/lib/featureRecovery";

/** Apply invitation withdrawal through each runtime's existing unmount/leave path. */
export function useChallengeDeparture() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const sessionId = pathname.startsWith("/play/") ? pathname.split("/")[2] : undefined;
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!user || !sessionId) return;
    let disposed = false,
      leaving = false;
    let legacyTimer: number | undefined;
    const rollback = legacyPolling("challenges");
    const gate = new FeatureRetryGate();
    const leave = (actor: unknown, closedRoom: boolean) => {
      if (disposed || leaving || (actor !== user.id && !closedRoom)) return;
      leaving = true;
      setNotice(
        actor === user.id ? "ההזמנה בוטלה ויצאתם מהחדר" : "ההזמנה כבר אינה זמינה. החדר נסגר",
      );
      navigate("/home", { replace: true });
    };
    const refresh = async () => {
      if (disposed || !gate.allows()) return false;
      try {
        const args = { p_session_id: sessionId };
        const snapshot = rollback ? null : await supabase.rpc("playground_challenge_departure", args);
        if (disposed) return false;
        const legacy = !snapshot || (snapshot.error && backendUnavailable(snapshot.error));
        if (legacy && legacyTimer === undefined) legacyTimer = window.setInterval(recovery.snapshot, 5000);
        if (!legacy && legacyTimer !== undefined) {
          window.clearInterval(legacyTimer);
          legacyTimer = undefined;
        }
        const { data, error } = legacy
          ? await supabase.rpc("challenge_departure", args)
          : { data: snapshot.data?.withdrawal, error: snapshot.error };
        if (disposed) return false;
        if (error) throw new FeatureRequestError("Challenge status unavailable", backendUnavailable(error));
        gate.success();
        if (!legacy && snapshot.data?.participant === false) {
          recovery.dispose();
        }
        if (isRecord(data) && typeof data.closed_room === "boolean") leave(data.actor, data.closed_room);
        return true;
      } catch (error) {
        if (!disposed) gate.fail(error);
        return false;
      }
    };
    const changed = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.sessionId === sessionId) leave(detail.actor, detail.closedRoom === true);
    };
    const recovery = createRealtimeRefresh("challenge-departure", refresh, 5000);
    recovery.subscribe(() => supabase
      .channel(`challenge-departure:${user.id}:${sessionId}`)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "game_challenges",
          filter: `session_id=eq.${sessionId}`,
        },
        (payload) => {
          const row = payload.new;
          if (isRecord(row) && row.session_id === sessionId && row.withdrawn_at)
            leave(row.withdrawn_by, row.withdrawn_phase === "waiting");
          else recovery.refresh();
        },
      )
    );
    window.addEventListener("challenge-withdrawn", changed);
    return () => {
      disposed = true;
      recovery.dispose();
      window.clearInterval(legacyTimer);
      window.removeEventListener("challenge-withdrawn", changed);
    };
  }, [sessionId, user?.id, navigate]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  return { notice, dismiss: () => setNotice("") };
}
