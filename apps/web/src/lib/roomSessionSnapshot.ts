import { supabase } from "./supabase";
import { createRealtimeRefresh, legacyPolling } from "./realtimeRefresh";

type RoomSessionSnapshot = { status: string; is_open: boolean; invitation_code: string } | null;
type Listener = (data: RoomSessionSnapshot) => void;

const subscriptions = new Map<string, { subscribe: (listener: Listener) => () => void }>();

export function watchRoomSession(userId: string, sessionId: string, listener: Listener) {
  const key = `${userId}:${sessionId}`;
  const existing = subscriptions.get(key);
  if (existing) return existing.subscribe(listener);

  const listeners = new Set<Listener>();
  let latest: RoomSessionSnapshot | undefined;
  let revision = 0;
  let disposed = false;

  const publish = (snapshot: RoomSessionSnapshot) => {
    if (latest === snapshot || (latest && snapshot &&
        latest.status === snapshot.status && latest.is_open === snapshot.is_open &&
        latest.invitation_code === snapshot.invitation_code)) return;
    latest = snapshot;
    for (const receive of listeners) receive(snapshot);
  };
  const recovery = createRealtimeRefresh("room-status", async () => {
    const version = revision;
    const { data, error } = await supabase.from("game_sessions")
      .select("status,is_open,invitation_code").eq("id", sessionId)
      .abortSignal(AbortSignal.timeout(8000)).maybeSingle();
    if (error) return false;
    if (!disposed && revision === version) publish(data);
    return true;
  }, 5000);
  recovery.subscribe(() => supabase.channel(`room-session:${key}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "game_sessions", filter: `id=eq.${sessionId}` },
      (payload) => {
        if (payload.eventType === "DELETE") {
          if ((payload.old as { id?: string }).id === sessionId) {
            revision++;
            publish(null);
          }
          return;
        }
        const row = payload.new as Partial<NonNullable<RoomSessionSnapshot>>;
        if (typeof row.status !== "string" || typeof row.is_open !== "boolean" || typeof row.invitation_code !== "string") {
          recovery.refresh();
          return;
        }
        revision++;
        publish({ status: row.status, is_open: row.is_open, invitation_code: row.invitation_code });
      })
    );
  const timer = legacyPolling("home") ? window.setInterval(recovery.snapshot, 3000) : undefined;

  function subscribe(receive: Listener) {
    listeners.add(receive);
    if (latest !== undefined) receive(latest);
    return () => {
      listeners.delete(receive);
      if (listeners.size) return;
      disposed = true;
      subscriptions.delete(key);
      recovery.dispose();
      window.clearInterval(timer);
    };
  }
  subscriptions.set(key, { subscribe });
  return subscribe(listener);
}
