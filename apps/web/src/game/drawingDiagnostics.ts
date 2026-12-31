import { reportTelemetry } from "@/utils/telemetry";

export function drawingDiagnostics(sessionId: string, attemptId: string) {
  let editable = false;
  let lockedAt: number | undefined;
  let cycle = 0;
  const report = (outcome: "locked" | "restored" | "exited") => {
    if (lockedAt === undefined) return;
    reportTelemetry({
      level: "info", sessionId, message: "Shared drawing interaction " + outcome,
      dedupeKey: attemptId + ":" + cycle,
      context: {
        appArea: "drawing", event: "DRAWING_INTERACTION", attemptId, cycle, outcome,
        lockedMs: Math.round(performance.now() - lockedAt),
      },
    }, "game-server");
    if (outcome !== "locked") lockedAt = undefined;
  };
  return {
    interaction(ready: boolean, missingSync: boolean) {
      // Ignore initial loading, viewers, and ordinary document replacements.
      if (editable && missingSync && lockedAt === undefined) {
        lockedAt = performance.now();
        cycle++;
        report("locked");
      }
      if (ready) report("restored");
      editable = ready;
    },
    exit() {
      report("exited");
      editable = false;
    },
  };
}
