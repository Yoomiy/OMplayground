import { createCorrelationId } from "@/utils/correlation";
import { reportTelemetry } from "@/utils/telemetry";
import type { VoiceState } from "./GameVoiceSession";

// Keep a deliberate mute through a game socket rejoin or a panel remount.
const muted = new Set<string>();
export function preferMicrophone(sessionId: string, enabled: boolean) {
  if (enabled) muted.delete(sessionId);
  else muted.add(sessionId);
}
export const shouldStartMicrophone = (sessionId: string) =>
  !muted.has(sessionId);

export function voiceDiagnostics(mode: "spatial" | "room", sessionId?: string) {
  let previous: VoiceState | undefined;
  let outage: { start: number; admission: number; background: boolean } | undefined;
  let lastConnected = 0;
  let recoveryId: string | undefined;
  return (state: VoiceState) => {
    const changed = previous?.phase !== state.phase;
    const micChanged = previous?.microphone !== state.microphone;
    const restoreFinished = state.micRestore !== previous?.micRestore &&
      ["restored", "cancelled", "failed"].includes(state.micRestore ?? "");
    previous = state;
    if (state.phase === "off") {
      outage = undefined;
      lastConnected = 0;
      recoveryId = undefined;
      return;
    }
    if (changed && (state.phase === "reconnecting" || state.phase === "unavailable")) {
      if (!outage) recoveryId = createCorrelationId();
      outage ??= { start: performance.now(), admission: lastConnected || state.admission,
        background: document.hidden };
    }
    const outcome = restoreFinished ? "micRestore" :
      micChanged && ["denied", "unavailable"].includes(state.microphone) ? "micFailed" :
      changed && state.phase === "connected" && outage ? "recovered" :
      changed ? state.phase : undefined;
    if (!outcome || outcome === "starting") return;
    const admissionAttempts = outage ? state.admission - outage.admission : 0;
    const details = outage ? {
      reconnectMs: Math.round(performance.now() - outage.start),
      admissionAttempts,
      backgroundAtStart: outage.background,
      recoveryPath: !lastConnected ? "initialRetry" : admissionAttempts ? "freshToken" : "sdk",
    } : {};
    if (state.phase === "connected") lastConnected = state.admission;
    if (state.phase === "connected" || state.phase === "blocked") outage = undefined;
    reportTelemetry({
      level: outcome === "connected" || outcome === "recovered" ||
        (restoreFinished && state.micRestore !== "failed") ? "info" : "warn",
      sessionId,
      dedupeKey: recoveryId,
      message: outcome === "micFailed" ? "Game voice microphone enable failed" : "Game voice " + outcome,
      context: {
        protocol: "webrtc", appArea: "game-voice", event: "GAME_VOICE",
        mode, outcome, recoveryId, ...details, background: document.hidden,
        ...(outcome === "recovered" || restoreFinished ? {
          micRestore: state.micRestore ?? (state.microphone === "on" ? "retained" : "off"),
        } : {}),
      },
    }, "game-server");
    if (restoreFinished || outcome === "blocked" || (outcome === "recovered" && state.micRestore !== "pending"))
      recoveryId = undefined;
  };
}
