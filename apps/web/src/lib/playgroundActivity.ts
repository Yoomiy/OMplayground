import { useEffect } from "react";
import type { ActivitySample, RoomActivity } from "@playground/game-logic";
import { activityQueue } from "./activityQueue";
import { gameActivityForPath } from "./gameNavigation";

function createTracker(kid: string) {
  const tab = crypto.randomUUID();
  const push = activityQueue(
    async (batch, delivery) => {
      const { supabase } = await import("./supabase");
      const { error } = await supabase
        .rpc("record_playground_activity", {
          p_tab: tab,
          p_kid: kid,
          p_batch: batch,
          p_delivery: delivery,
        })
        .abortSignal(AbortSignal.timeout(10000));
      if (error) throw error;
    },
    async (reason) => {
      try {
        const { reportTelemetry } = await import("@/utils/telemetry");
        reportTelemetry(
          {
            level: "warn",
            message: "Playground analytics delivery",
            context: { appArea: "analytics", reason },
          },
          "game-server",
        );
      } catch {
        /* Reporting is optional. */
      }
    },
  );
  let sample: ActivitySample | undefined;
  function visibility() {
    if (sample) push(document.hidden ? { ...sample, state: "away" } : sample);
  }
  function leave() {
    if (sample) push({ state: "exit" }, true);
  }
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", visibility);
  return {
    kid,
    path: "",
    set(value: ActivitySample | undefined) {
      if (!value && sample) push({ state: "exit" });
      sample = value;
      visibility();
    },
    close() {
      if (sample) push({ state: "exit", boundary: true }, true);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", visibility);
    },
  };
}
let tracker: ReturnType<typeof createTracker> | undefined;
let generation = 0;

// Mounted exclusively inside the granted kid branch of Protected. A synchronous
// route change can reuse the queue, whereas classroom/access loss tears it down.
export function trackPlayground(kid: string, path: string) {
  if (
    import.meta.env.VITE_PLAYGROUND_ANALYTICS === "off" ||
    gameActivityForPath(path).phase === "classroom"
  )
    return;
  const token = ++generation;
  if (tracker?.kid !== kid) {
    tracker?.close();
    tracker = undefined;
    try {
      tracker = createTracker(kid);
    } catch {
      return;
    }
  }
  path = path.replace(/\/+$/, "");
  tracker.path = path;
  const phase = gameActivityForPath(path).phase;
  if (phase === "solo")
    tracker.set({ state: "loading", game: path.split("/")[2] });
  else if (phase === "none")
    tracker.set({
      state:
        path === "/inbox"
          ? "inbox"
          : path.startsWith("/profile")
            ? "profile"
            : "home",
    });
  else tracker.set(undefined); // no multiplayer activity until admitted
  return () =>
    queueMicrotask(() => {
      if (token === generation) {
        tracker?.close();
        tracker = undefined;
      }
    });
}

export function soloActivity(
  game: string,
  state: "loading" | "playing" | "failed",
) {
  if (tracker?.path === "/solo/" + game) tracker.set({ game, state });
}
export function useRoomActivity(state: RoomActivity | undefined) {
  useEffect(() => {
    if (!tracker) return;
    const { sessionId } = gameActivityForPath(tracker.path);
    if (sessionId) tracker.set(state ? { state, room: sessionId } : undefined);
  }, [state]);
}
