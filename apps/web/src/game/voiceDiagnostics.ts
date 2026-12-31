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
  let interrupted = false;
  return (state: VoiceState) => {
    const changed = previous?.phase !== state.phase;
    const micChanged = previous?.microphone !== state.microphone;
    previous = state;
    const outcome =
      micChanged && ["denied", "unavailable"].includes(state.microphone)
        ? "micFailed"
        : changed && state.phase === "connected" && interrupted
          ? "recovered"
          : changed
            ? state.phase
            : undefined;
    if (!outcome || outcome === "off" || outcome === "starting") return;
    if (outcome !== "micFailed")
      interrupted = outcome === "reconnecting" || outcome === "unavailable";
    reportTelemetry(
      {
        level:
          outcome === "connected" || outcome === "recovered" ? "info" : "warn",
        sessionId,
        message:
          outcome === "micFailed"
            ? "Game voice microphone enable failed"
            : "Game voice " + outcome,
        context: {
          protocol: "webrtc",
          appArea: "game-voice",
          event: "GAME_VOICE",
          mode,
          outcome,
        },
      },
      "game-server",
    );
  };
}
