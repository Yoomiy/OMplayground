import { sharedNow } from "@/lib/serverClock";
import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import { readSessionProjection } from "./session-projection";
import type { DiagnosticDetail } from "@playground/voxel-runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import { useIsAdmin } from "@/hooks/useIsAdmin";
import { getVoxelRuntimeUrl } from "@/lib/voxelRuntimeUrl";
import { createVoxelApi, VoxelApiError } from "./session-api";
import { VoxelSurface } from "./VoxelSurface";
import type { SessionProjection } from "./session-projection";

// The platform presence lease lasts at most 15 seconds.
const PROJECTION_TIMEOUT_MS = 12_000;

export function VoxelSessionContainer({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate(),
    [search, setSearch] = useSearchParams();
  const { user } = useAuth(),
    { profile } = useProfile(),
    { isAdmin } = useIsAdmin();
  const participation =
    search.get("mode") === "player"
      ? "player"
      : search.get("mode") === "observer"
        ? "observer"
        : undefined;
  const invitationCode = search.get("invite") ?? undefined;
  const getToken = useCallback(async () => {
    const result = await supabase.auth.getSession();
    if (
      result.error ||
      !result.data.session?.access_token ||
      result.data.session.user.id !== user?.id
    )
      throw new VoxelApiError("UNAUTHORIZED");
    return result.data.session.access_token;
  }, [user?.id]);
  const api = useMemo(() => {
    try {
      return createVoxelApi({
        serverUrl: getVoxelRuntimeUrl(),
        room: sessionId,
        invitationCode,
        participation,
        getToken,
      });
    } catch {
      return null;
    }
  }, [sessionId, invitationCode, participation, getToken]);
  const [session, setSession] = useState<SessionProjection | null>(null),
    [metadataUnavailable, setMetadataUnavailable] = useState(false);
  const telemetry = useRef(new Map<string, number>()),
    scopeAbort = useRef<AbortController | null>(null);
  const connection = useRef<{
    api: NonNullable<typeof api>;
    connected: () => void;
    disconnected: () => void;
    project: (value: unknown) => void;
  } | null>(null);
  useEffect(() => {
    setSession(null);
    setMetadataUnavailable(false);
    if (!api) return;
    const abort = new AbortController();
    scopeAbort.current = abort;
    let connected = false;
    let projectionVersion = 0;
    let projectionDeadline: number | undefined;
    const stop = () => {
      window.clearTimeout(projectionDeadline);
      recovery.dispose();
    };
    const recovery = createRealtimeRefresh("voxel-session", async () => {
      const version = projectionVersion;
      try {
        const next = await api.session(abort.signal);
        if (!abort.signal.aborted && version === projectionVersion) {
          setSession(next);
          setMetadataUnavailable(false);
          if (next.status === "completed") stop();
        }
        return true;
      } catch {
        if (!abort.signal.aborted && version === projectionVersion) setMetadataUnavailable(true);
        return false;
      }
    }, 10_000, undefined, false);
    const waitForProjection = (presenceUntil?: number) => {
      window.clearTimeout(projectionDeadline);
      const remaining = presenceUntil ? presenceUntil - sharedNow() - 1000 : PROJECTION_TIMEOUT_MS;
      const delay = Math.max(0, Math.min(PROJECTION_TIMEOUT_MS, remaining));
      projectionDeadline = window.setTimeout(() => recovery.status("CLOSED"), delay);
    };
    const handlers = {
      api,
      connected: () => {
        connected = true;
        recovery.snapshot();
      },
      disconnected: () => {
        if (!connected) return;
        connected = false;
        window.clearTimeout(projectionDeadline);
        recovery.status("CLOSED");
      },
      project: (value: unknown) => {
        if (abort.signal.aborted) return;
        try {
          const projection = readSessionProjection(value);
          if (projection.id !== sessionId) return;
          projectionVersion++;
          setSession(projection);
          setMetadataUnavailable(false);
          if (projection.status === "completed") {
            stop();
          } else {
            recovery.acceptSnapshot();
            waitForProjection(projection.presenceUntil);
          }
        } catch {
          recovery.status("CLOSED");
        }
      },
    };
    connection.current = handlers;
    waitForProjection();
    recovery.snapshot();
    const timer = legacyPolling("voxel") ? window.setInterval(recovery.snapshot, 10_000) : undefined;
    return () => {
      abort.abort();
      stop();
      window.clearInterval(timer);
      if (connection.current === handlers) connection.current = null;
      if (scopeAbort.current === abort) scopeAbort.current = null;
    };
  }, [api, sessionId]);

  const diagnostic = useCallback(
    (
      operation: string,
      code: string,
      buildId: string | null,
      detail?: DiagnosticDetail,
    ) => {
      if (!api || scopeAbort.current?.signal.aborted) return;
      const normalized = operation
          .toLowerCase()
          .replace(/[^a-z_]/g, "_")
          .slice(0, 40),
        key =
          normalized +
          ":" +
          code +
          ":" +
          (detail?.reason ?? "unknown") +
          ":" +
          (detail?.fatal ?? false),
        now = Date.now();
      if (now - (telemetry.current.get(key) ?? 0) < 10000) return;
      telemetry.current.set(key, now);
      // Best-effort bounded telemetry never turns its transport failure into a game failure.
      void api
        .report(normalized, code, buildId, scopeAbort.current?.signal, detail)
        .catch(() => {});
    },
    [api],
  );
  const back = () =>
    navigate(
      isAdmin
        ? "/admin"
        : profile?.role === "teacher" && participation !== "player"
          ? "/teacher"
          : "/home",
    );
  if (!api || !user)
    return (
      <main dir="rtl" className="p-8 text-center">
        <p>החיבור לעולם עדיין לא הוגדר.</p>
        <button type="button" onClick={back}>
          חזרה למגרש המשחקים
        </button>
      </main>
    );
  return (
    <>
      <VoxelSurface
        api={api}
        session={session}
        onSessionConnected={() => {
          if (connection.current?.api === api) connection.current.connected();
        }}
        onSessionDisconnected={() => {
          if (connection.current?.api === api) connection.current.disconnected();
        }}
        onSessionProjection={(value) => {
          if (connection.current?.api === api) connection.current.project(value);
        }}
        userId={user.id}
        isStaff={isAdmin || profile?.role === "teacher"}
        canChoosePlayer={!isAdmin && profile?.role === "teacher"}
        manualVoiceJoin={
          (isAdmin || profile?.role === "teacher") && participation !== "player"
        }
        onExit={back}
        onDiagnostic={diagnostic}
        onParticipation={(mode) => {
          const next = new URLSearchParams(search);
          next.set("mode", mode);
          setSearch(next);
        }}
      />
      {metadataUnavailable && (
        <p className="voxel-session-metadata-error" role="status">
          פרטי המפגש אינם מעודכנים כרגע. ננסה לעדכן אותם כשהחיבור יתחדש.
        </p>
      )}
    </>
  );
}
export default VoxelSessionContainer;
