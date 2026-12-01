import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { reportTelemetry } from "@/utils/telemetry";

const heartbeatFailures = new Set<() => void>();

export { legacyPolling } from "./pollingRollback";

/** Serialize and coalesce snapshot reads. The timer exists only during recovery. */
export function createRealtimeRefresh(
  feature: string,
  read: (catchUp: boolean) => Promise<boolean | void>,
  interval = 15_000,
  onState?: (state: "live" | "degraded") => void,
  watchHeartbeat = true,
) {
  let stopped = false;
  let joined = false;
  let recovering = false;
  let failures = 0;
  let generation = 0;
  let pending = false;
  let obsolete = false;
  let catchUp = false;
  let backgroundRequested = false;
  let running = false;
  let timer: number | undefined;
  const channels = new Set<() => void>();

  const visible = () => !document.hidden && navigator.onLine;
  const canRead = () => navigator.onLine && (!document.hidden || backgroundRequested);
  const clear = () => window.clearTimeout(timer);

  function refresh() {
    if (stopped || !canRead()) return;
    clear();
    if (running) {
      obsolete = true;
      return;
    }
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (stopped || !canRead()) return;
      backgroundRequested = false;
      running = true;
      const started = generation;
      const fullSnapshot = catchUp;
      catchUp = false;
      void Promise.resolve().then(() => read(fullSnapshot)).then((ok) => finish(ok !== false), () => finish(false));

      function finish(success: boolean) {
        running = false;
        if (stopped) return;
        if (started === generation && !obsolete) {
          failures = success ? 0 : failures + 1;
          if (joined && success) {
            if (recovering) reportTelemetry({ level: "info", message: "Realtime snapshot recovered", context: { feature } });
            recovering = false;
            onState?.("live");
          } else if (!success) {
            // A failed snapshot needs recovery even before the first channel joins.
            recovering = true;
            onState?.("degraded");
          }
        }
        if (obsolete) {
          obsolete = false;
          refresh();
        } else if (recovering && visible()) {
          const delay = Math.min(55_000, interval * 2 ** Math.min(failures, 4));
          timer = window.setTimeout(snapshot, delay + Math.random() * Math.min(5000, delay / 5));
        }
      }
    });
  }

  function snapshot() {
    catchUp = true;
    refresh();
  }

  function refreshInBackground() {
    backgroundRequested = true;
    refresh();
  }

  function disconnected() {
    if (stopped || (!joined && recovering)) return;
    joined = false;
    generation++;
    recovering = true;
    onState?.("degraded");
    reportTelemetry({ level: "warn", message: "Realtime snapshot recovery started", context: { feature } });
    snapshot();
  }

  function status(value: string) {
    if (stopped) return;
    if (value === "SUBSCRIBED") {
      joined = true;
      generation++;
      snapshot();
    } else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(value)) {
      disconnected();
    }
  }

  function acceptSnapshot() {
    if (stopped) return;
    if (recovering) reportTelemetry({ level: "info", message: "Realtime snapshot recovered", context: { feature } });
    clear();
    generation++;
    joined = true;
    recovering = false;
    failures = 0;
    onState?.("live");
  }

  function subscribe(create: () => RealtimeChannel, onStatus = status) {
    let channel: RealtimeChannel | undefined;
    let retry: number | undefined;
    const join = () => {
      window.clearTimeout(retry);
      retry = undefined;
      if (stopped || channel || !visible()) return;
      const opened = create();
      channel = opened;
      opened.subscribe((value) => {
        if (stopped || channel !== opened) return;
        if (value === "CLOSED") {
          // Phoenix removes a closed channel. A new channel instance is required.
          channel = undefined;
          retry = window.setTimeout(join, 2000 + Math.random() * 500);
        }
        onStatus(value);
      });
    };
    window.addEventListener("online", join);
    document.addEventListener("visibilitychange", join);
    channels.add(() => {
      window.clearTimeout(retry);
      window.removeEventListener("online", join);
      document.removeEventListener("visibilitychange", join);
      if (channel) void supabase.removeChannel(channel).catch(() => {});
    });
    join();
  }

  if (watchHeartbeat) heartbeatFailures.add(disconnected);
  window.addEventListener("online", snapshot);
  window.addEventListener("offline", clear);
  document.addEventListener("visibilitychange", snapshot);
  return {
    refresh,
    refreshInBackground,
    snapshot,
    acceptSnapshot,
    status,
    subscribe,
    dispose() {
      stopped = true;
      clear();
      heartbeatFailures.delete(disconnected);
      for (const close of channels) close();
      channels.clear();
      window.removeEventListener("online", snapshot);
      window.removeEventListener("offline", clear);
      document.removeEventListener("visibilitychange", snapshot);
    },
  };
}

supabase.realtime?.onHeartbeat((status) => {
  if (status === "timeout" || status === "disconnected" || status === "error")
    for (const failure of heartbeatFailures) failure();
});
