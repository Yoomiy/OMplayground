import test from "node:test";
import assert from "node:assert/strict";
import {
  analyze,
  report,
  humanReport,
  summary,
} from "./diagnostics-report.mjs";
const event = (attemptId, event, extra = {}) => ({
  source: "client",
  service: "game-server",
  userId: "private-account",
  context: {
    attemptId,
    event,
    game: "example",
    appAsset: "index-test.js",
    ...extra,
  },
});
function frame(id, stage, sec, parent) {
  return {
    ...event(id, null, {
      appArea: "embedded-game",
      fallbackOf: parent,
      elapsedMs: stage === "started" ? 0 : 2000,
    }),
    message: "Embedded game startup " + stage,
    clientTimestamp: new Date(sec * 1000).toISOString(),
  };
}
const first = (rows) => [...analyze(rows).groups.values()][0];

test("out of order fallback includes original wait and counts one launch", () => {
  const rows = [
    frame("b", "ready", 27, "a"),
    frame("a", "failed", 25),
    frame("b", "started", 25, "a"),
    frame("a", "started", 0),
  ];
  const g = first(rows);
  assert.deepEqual(
    [g.starts, g.failed, g.rescued, g.backups, g.durations],
    [1, 0, 1, 1, [27000]],
  );
  assert.equal(first(rows.slice(1)).unresolved, 1);
  assert.equal(analyze(rows.slice(0, 3)).unlinkedBackups, 1);
});
test("manual retry is separate and delay is not terminal", () => {
  const g = first([
    event("a", "SOLO_STARTUP_STARTED"),
    event("a", "SOLO_STARTUP_FAILED"),
    event("b", "SOLO_STARTUP_STARTED", { retryOf: "a" }),
    event("b", "SOLO_STARTUP_DELAYED"),
    event("b", "SOLO_STARTUP_OBSERVED", {
      elapsedMs: 40000,
      startupMs: { save: 100, moduleStart: 10100 },
    }),
  ]);
  assert.deepEqual(
    [g.starts, g.retries, g.delayed, g.completed, g.failed, g.durations],
    [2, 1, 1, 1, 1, [30000]],
  );
});
test("board admission and render can be reversed, exits and missing starts stay separate", () => {
  const r = analyze([
    event("a", "BOARD_STARTUP_STARTED"),
    event("a", "BOARD_STARTUP_RENDERED", { admittedMs: 200, renderedMs: 120 }),
    event("b", "BOARD_STARTUP_STARTED"),
    event("b", "BOARD_STARTUP_EXITED"),
    event("c", "BOARD_STARTUP_RENDERED"),
  ]);
  const g = [...r.groups.values()][0];
  assert.deepEqual(
    [g.admissions, g.durations, g.exited, r.orphans],
    [[200], [120], 1, 1],
  );
});
test("credential replacement alone does not establish recovery", () => {
  const rows = ["started", "waiting", "replacement", "unconfirmed"].map(
    (status) =>
      event("key", null, {
        appArea: "recovery",
        operation: "session_refresh",
        status,
      }),
  );
  assert.equal(first(rows.slice(0, 3)).unresolved, 1);
  assert.equal(first(rows).unconfirmed, 1);
});
test("deduplicate per destination and omit raw user, attempt, message and route", () => {
  const row = {
    ...event("private-attempt", "BOARD_STARTUP_STARTED", {
      route: "/secret-room",
    }),
    message: "Failed to fetch dynamically imported module: https://secret-host",
    eventId: "x",
    delivery: { failures: 2, rateLimited: 1 },
    deliveryDelayMs: -40000,
  };
  const rows = [row, row, { ...row, service: "classroom-server" }];
  const r = analyze(rows);
  const s = r.services.get("game-server");
  assert.deepEqual(
    [s.clients, s.duplicates, s.failures, s.rateLimited, s.skewOrLate],
    [1, 1, 2, 1, 1],
  );
  assert.equal(r.services.get("classroom-server").clients, 1);
  assert.doesNotMatch(report(rows), /private-|secret-/);
});
test("missing IDs are retained and unknown builds remain separate", () => {
  const row = {
    source: "client",
    service: "game-server",
    message:
      "Failed to fetch dynamically imported module: https://example.test",
  };
  const r = analyze([row, row]);
  assert.equal(r.services.get("game-server").noId, 2);
  assert.equal(r.imports.get("unknown").anonymous, 2);
});

test("human view wraps long labels at narrow widths without relying on color", () => {
  const rows = [
    event("private", "SOLO_STARTUP_STARTED", { game: "g".repeat(110) }),
    event("private", "SOLO_STARTUP_OBSERVED", { elapsedMs: 24000 }),
  ];
  for (const width of [24, 40, 55, 56, 80, 90, 120]) {
    const plain = humanReport(rows, { width });
    const colored = humanReport(rows, { width, color: true });
    assert.match(colored, /\x1b\[/);
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), plain);
    assert.ok(plain.split("\n").every((s) => s.length <= width));
    assert.match(plain, /1 of 1 launches/);
  }
  assert.throws(() => humanReport(rows, { width: 0 }), /Width/);
});
test("recovery attempts stay separate from launch totals and JSON omits identifying details", () => {
  const rows = [
    event("attempt-secret", "BOARD_STARTUP_STARTED"),
    event("b", null, {
      appArea: "recovery",
      operation: "session_refresh",
      status: "started",
    }),
    event("b", null, {
      appArea: "recovery",
      operation: "session_refresh",
      status: "recovered",
      elapsedMs: 1250,
    }),
  ];
  const out = humanReport(rows);
  assert.match(out, /0 of 1 launches/);
  assert.match(out, /session refresh/);
  const data = summary(rows);
  assert.equal(data.outcomes[1].medianMs, 1250);
  assert.equal(data.outcomes[1].p95Ms, null);
  assert.doesNotMatch(JSON.stringify(data), /private-account|attempt-secret/);
});

test("reports peer fallback and direct handoff separately, deduplicating delivery", () => {
  const clock = (eventId, name) => ({
    eventId, source: "client", service: "game-server",
    context: { appArea: "clock" }, message: "Server clock " + name,
  });
  const rows = [clock("1", "peer"), clock("2", "peerFallback"),
    clock("2", "peerFallback"), clock("3", "direct")];
  const s = summary(rows).services["game-server"];
  assert.deepEqual([s.clockPeer, s.clockPeerFallback, s.clockDirectAfterPeer], [1, 1, 1]);
  assert.match(humanReport(rows, { width: 140 }), /1 peer fallbacks/);
  assert.match(report(rows), /Peer fallbacks/);
});

test("separates clock outcomes, wait overlap and auth recovery without exposing raw IDs", () => {
  const row = (eventId, name, context = {}) => ({
    ...event("private-id", name, context), eventId,
  });
  const timeout = row("1", "CLOCK_HEALTH_RESULT", {
    outcome: "timeout", clockDiscontinuous: true, elapsedMs: 2001, clockAttempt: "secret-a", authWaitAttempt: "secret-a", authWaitMs: 1200,
  });
  const rows = [timeout, timeout, row("2", "CLOCK_HEALTH_RESULT", {
    outcome: "ok", clockAttempt: "secret-b", authWaitAttempt: "secret-a", authWaitMs: 1200,
  }), row("3", "AUTH_LOOKUP_FAILED", { reason: "lockStolen", authWaitActive: true }),
  row("4", "AUTH_SESSION_OBSERVED_AFTER_FAILURE"), row("5", "AUTH_CLOCK_GUARD"),
  row("6", "AUTH_STARTUP_READ", { outcome: "recovered" }),
  row("7", "AUTH_STARTUP_READ", { outcome: "noClock" })];
  assert.deepEqual(summary(rows).clock, {
    discontinuities: 1, guards: 1, startupReads: { recovered: 1, noClock: 1 },
    health: {timeout: 1, ok: 1}, maxHealthMs: 2001, waits: 1, maxWaitMs: 1200,
    lookupFailures: 1, stolen: 1, stolenDuringWait: 1, laterSessions: 1,
  });
  assert.match(report(rows), /stolen locks 1/);
  assert.match(humanReport(rows), /recovered 1, noClock 1/);
  assert.match(humanReport(rows), /timeout 1/);
  assert.doesNotMatch(JSON.stringify(summary(rows)), /secret-|private-/);
});

test("legacy Wobble denials close missing outcomes without overwriting readiness", () => {
  const row = (stage, code) => {
    const r = frame("a", stage, 1);
    Object.assign(r.context, { game: "wobble", stage: "join", code });
    if (code) r.message = "Embedded game operation failed";
    return r;
  };
  for (const code of ["NOT_IN_ROSTER", "SESSION_COMPLETED"]) {
    const denial = row("failed", code);
    expectDenied([denial, row("started")]);
    assert.equal(first([row("started"), row("ready"), denial]).completed, 1);
  }
  function expectDenied(rows) {
    assert.equal(first(rows).failed, 1);
    assert.equal(first(rows).unresolved, 0);
  }
});

test("reports home update decisions and long Wobble reconnects separately from launches", () => {
  const rows = [
    event("a", "HOME_UPDATE", { outcome: "offered" }),
    event("b", "HOME_UPDATE", { outcome: "dismissed" }),
    { ...frame("c", "ready", 1), message: "Embedded game connection recovered",
      context: { game: "wobble", appArea: "embedded-game", reconnectMs: 35000 } },
  ];
  assert.deepEqual(summary(rows).updates, { offered: 1, dismissed: 1 });
  assert.deepEqual(summary(rows).wobbleReconnects, { recovered: 1, after20s: 1 });
  assert.match(report(rows), /Home updates/);
  assert.match(humanReport(rows), /after20s 1/);
  assert.equal(summary(rows).outcomes.length, 0);
});

test("counts game voice transitions without recording kid activity or remote identities", () => {
  const rows = ["connected", "reconnecting", "recovered", "micFailed"].map((outcome, i) =>
    event("v" + i, "GAME_VOICE", {mode: i ? "room" : "spatial", outcome}));
  assert.equal(summary(rows).gameVoice["room.recovered"], 1);
  assert.equal(summary(rows).outcomes.length, 0);
  assert.match(report(rows), /spatial.connected 1/);
  assert.match(humanReport(rows), /room\.micFailed\s+1/);
});

test("separates board readmission from Rocket and Wobble recovery", () => {
  const rows = [
    event("a", "BOARD_RECONNECT", { outcome: "interrupted" }),
    event("a", "BOARD_RECONNECT", { outcome: "recovered" }),
    { ...frame("b", "ready", 1), message: "Embedded game connection recovered",
      context: { game: "rocket", appArea: "embedded-game", reconnectMs: 25000 } },
  ];
  assert.deepEqual(summary(rows).boardReconnects, { interrupted: 1, recovered: 1 });
  assert.deepEqual(summary(rows).rocketReconnects, { recovered: 1, after20s: 1 });
  assert.deepEqual(summary(rows).wobbleReconnects, {});
  assert.match(report(rows), /Board reconnects/);
  assert.match(humanReport(rows), /Rocket reconnects/);
});

test("counts authoritative timed chess outcomes separately from interruptions and client events", () => {
  const rows = ["CHESS_RETURN_PENDING", "CHESS_RETURNED", "CHESS_DEADLINE",
    "CHESS_DEADLINE_SAVE_FAILED", "CHESS_DEADLINE_COMMITTED"].map(event => ({
    service: "game-server", context: { event, reason: "abandonment" }
  }));
  assert.deepEqual(summary([...rows, event("a", "CHESS_RETURNED")]).chess, {
    CHESS_RETURN_PENDING: 1, CHESS_RETURNED: 1, "CHESS_DEADLINE.abandonment": 1,
    CHESS_DEADLINE_SAVE_FAILED: 1, "CHESS_DEADLINE_COMMITTED.abandonment": 1
  });
  assert.match(humanReport(rows), /Timed chess/);
  assert.match(report(rows), /Timed chess/);
});

test("separates later retries, unlocked editing, and actual mic restoration", () => {
  const rows = [
    event("a", "BOARD_RECONNECT", { outcome: "recovered", retryAttempt: 4 }),
    event("a", "BOARD_RECONNECT", { outcome: "failed", retryAttempt: 6 }),
    event("b", "DRAWING_INTERACTION", { outcome: "restored", lockedMs: 4020 }),
    event("b", "DRAWING_INTERACTION", { outcome: "exited", lockedMs: 12000 }),
    event("c", "GAME_VOICE", { mode: "room", outcome: "recovered", recoveryPath: "freshToken",
      reconnectMs: 3300, admissionAttempts: 2, micRestore: "pending" }),
    event("c", "GAME_VOICE", { mode: "room", outcome: "micRestore", micRestore: "restored" }),
    { service: "game-server", context: { event: "CHESS_RETURN_PENDING", playerTurn: true, departure: "transport" } },
    { service: "game-server", context: { event: "CHESS_RETURNED", disconnectedMs: 7000 } },
  ];
  const data = summary(rows);
  assert.deepEqual(data.boardReconnects, { recovered: 1, failed: 1, attempt4: 1, afterTwoRetries: 1 });
  assert.deepEqual(data.drawingInteraction, { restored: 1, exited: 1, maxRestoredMs: 4020 });
  assert.deepEqual(data.gameVoice, { "room.recovered": 1, "room.recovered.freshToken": 1,
    maxRecoveryMs: 3300, multipleAdmissions: 1, "mic.pending": 1, "mic.restored": 1 });
  assert.equal(data.chess.maxReturnMs, 7000);
  assert.equal(data.chess["departure.transport"], 1);
  assert.equal(data.chess.onTurn, 1);
  assert.match(humanReport(rows), /afterTwoRetries 1/);
  assert.match(report(rows), /Drawing interaction/);
});
