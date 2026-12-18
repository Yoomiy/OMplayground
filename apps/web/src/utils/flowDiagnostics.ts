import { createCorrelationId } from "./correlation";
import { reportTelemetry } from "./telemetry";

type Operation = "inbox_list" | "inbox_thread" | "inbox_send" | "challenge_list" |
  "challenge_entry" | "classroom_reconnect" | "solo_write" | "solo_delete" | "session_refresh";
type Outcome = "recovered" | "failed" | "cancelled" | "unconfirmed";
type Detail = { game?: string; sessionId?: string; reason?: "expired" | "network" | "rejected" };

// Keys distinguish concurrent retries locally. They never enter a telemetry record.
export function createRecoveryTracker(operation: Operation, details: Detail = {}) {
  const pending = new Map<string, { id: string; start: number; failures: number; authExpired: boolean }>();
  function emit(key: string, status: Outcome | "started" | "waiting" | "replacement") {
    const attempt = pending.get(key);
    if (!attempt) return;
    const { sessionId, ...context } = details;
    try {
      reportTelemetry({
        level: status === "failed" || status === "unconfirmed" ? "warn" : "info",
        message: operation + " recovery " + status,
        sessionId,
        dedupeKey: attempt.id,
        context: {
          appArea: "recovery", event: operation.toUpperCase() + "_RECOVERY_" + status.toUpperCase(),
          operation, status, ...context, attemptId: attempt.id,
          elapsedMs: Math.round(performance.now() - attempt.start), failures: attempt.failures,
          authExpired: attempt.authExpired || undefined,
        },
      }, operation === "classroom_reconnect" ? "classroom-server" : "game-server");
    } catch {
      // Reporting must never change the result of an application operation.
    }
  }
  function finish(status: Outcome, key = "") {
    if (!pending.has(key)) return;
    emit(key, status);
    pending.delete(key);
  }
  return {
    begin(key = "", authExpired = false) {
      const active = pending.get(key);
      if (active) {
        if (operation !== "classroom_reconnect") active.failures++;
        active.authExpired ||= authExpired;
        return;
      }
      if (pending.size >= 20) finish("cancelled", pending.keys().next().value!);
      pending.set(key, { id: createCorrelationId(), start: performance.now(), failures: 1, authExpired });
      emit(key, "started");
    },
    progress(status: "waiting" | "replacement") { emit("", status); },
    finish,
    clear() { pending.clear(); },
  };
}

export function createBoardStartup(sessionId: string) {
  const attemptId = createCorrelationId();
  const start = performance.now();
  let complete = false;
  let started = false;
  let admitted: number | undefined;
  let rendered: number | undefined;
  let game: string | undefined;
  const elapsed = () => Math.round(performance.now() - start);
  function log(status: "started" | "rendered" | "load_failed" | "exited") {
    if (complete) return;
    if (status !== "started") complete = true;
    try {
      reportTelemetry({
        level: status === "load_failed" ? "warn" : "info",
        sessionId, message: "Board startup " + status, dedupeKey: attemptId,
        context: { appArea: "game-session", event: "BOARD_STARTUP_" + status.toUpperCase(),
          status, attemptId, game, admittedMs: admitted, renderedMs: rendered, elapsedMs: elapsed() },
      }, "game-server");
    } catch {
      // A telemetry failure must not interrupt admission or board rendering.
    }
  }
  function check() {
    if (admitted !== undefined && rendered !== undefined) log("rendered");
  }
  return {
    attemptId,
    start() { if (!started) log("started"); started = true; },
    admitted() { admitted ??= elapsed(); check(); },
    board(key: string, loaded: boolean) {
      game = /^[a-z0-9-]{1,40}$/.test(key) ? key : undefined;
      if (!loaded) return log("load_failed");
      rendered ??= elapsed();
      check();
    },
    exit() { if (started) log("exited"); },
  };
}
