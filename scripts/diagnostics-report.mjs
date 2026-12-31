import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const embedded = new Map([
  ["Embedded game startup started", "started"],
  ["Embedded game startup ready", "ready"],
  ["Embedded game startup failed", "failed"],
  ["Embedded game startup exited", "exited"],
]);
const safe = (value) =>
  typeof value === "string" && /^[\w.-]{1,120}$/.test(value)
    ? value
    : "unknown";
const ms = (value) => Number.isFinite(value) && value >= 0;
const group = (map, key, init) => {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
};

function classify({ message, context: c }) {
  if (!c?.attemptId) return;
  // Older Wobble bundles ended denied joins with only an operation event.
  if (c.appArea === "embedded-game" && c.game === "wobble" && c.stage === "join" &&
      message === "Embedded game operation failed" &&
      ["NOT_IN_ROSTER", "SESSION_COMPLETED"].includes(c.code)) return ["embedded", "denied"];
  if (c.appArea === "embedded-game" && embedded.has(message))
    return ["embedded", embedded.get(message)];
  const startup =
    /^(BOARD|SOLO)_STARTUP_(STARTED|OBSERVED|RENDERED|FAILED|LOAD_FAILED|EXITED|DELAYED)$/.exec(
      c.event,
    );
  if (startup) return [startup[1].toLowerCase(), startup[2].toLowerCase()];
  if (
    c.appArea === "recovery" &&
    /^(started|waiting|replacement|recovered|failed|cancelled|unconfirmed)$/.test(
      c.status,
    )
  )
    return ["recovery", c.status];
}

export function analyze(rows) {
  const updates = {}, wobbleReconnects = {}, rocketReconnects = {}, boardReconnects = {}, chess = {}, gameVoice = {}, drawingInteraction = {};
  const count = (bucket, label) => { bucket[label] = (bucket[label] ?? 0) + 1; };
  const clock = {
    discontinuities: 0, guards: 0, startupReads: {},
    health: {}, maxHealthMs: 0, waits: 0, maxWaitMs: 0,
    lookupFailures: 0, stolen: 0, stolenDuringWait: 0, laterSessions: 0,
  };
  const services = new Map(),
    seen = new Set(),
    attempts = new Map(),
    builds = new Map();
  const imports = new Map(),
    slow = [];
  const key = (service, flow, id) => JSON.stringify([service, flow, id]);
  for (const row of rows) {
    const service = safe(row.service);
    if (service === "unknown" && row.source !== "client") continue;
    const stats = group(services, service, () => ({
      rows: 0,
      clients: 0,
      duplicates: 0,
      noId: 0,
      anonymous: 0,
      failures: 0,
      rateLimited: 0,
      dropped: 0,
      skewOrLate: 0,
      clockPeer: 0,
      clockPeerFallback: 0,
      clockDirectAfterPeer: 0,
    }));
    stats.rows++;
    if (service === "game-server" && row.source !== "client") {
      const { event, reason, departure, disconnectedMs, playerTurn } = row.context ?? {};
      if (["CHESS_RETURN_PENDING", "CHESS_DEPARTURE"].includes(event) &&
          ["explicit", "server", "client", "transport", "unknown"].includes(departure))
        count(chess, "departure." + departure);
      if (event === "CHESS_RETURN_PENDING" && playerTurn === true) count(chess, "onTurn");
      if (event === "CHESS_RETURNED" && ms(disconnectedMs))
        chess.maxReturnMs = Math.max(chess.maxReturnMs ?? 0, disconnectedMs);
      if (["CHESS_RETURN_PENDING", "CHESS_RETURNED", "CHESS_DEADLINE_SAVE_FAILED"].includes(event))
        chess[event] = (chess[event] ?? 0) + 1;
      if (["CHESS_DEADLINE", "CHESS_DEADLINE_COMMITTED"].includes(event) &&
          ["timeout", "abandonment"].includes(reason)) {
        const label = event + "." + reason;
        chess[label] = (chess[label] ?? 0) + 1;
      }
    }
    if (row.source !== "client") continue;
    const id = key(service, "event", row.eventId);
    if (!row.eventId) stats.noId++;
    else if (seen.has(id)) {
      stats.duplicates++;
      continue;
    } else seen.add(id);
    stats.clients++;
    if (!row.userId) stats.anonymous++;
    for (const name of ["failures", "rateLimited", "dropped"])
      if (ms(row.delivery?.[name])) stats[name] += row.delivery[name];
    if (Math.abs(row.deliveryDelayMs) > 30000) stats.skewOrLate++;
    const c = row.context;
    if (c?.event === "GAME_VOICE" && ["room", "spatial"].includes(c.mode) &&
        ["connected", "reconnecting", "recovered", "blocked", "unavailable", "micFailed"].includes(c.outcome)) {
      const label = c.mode + "." + c.outcome;
      count(gameVoice, label);
      if (c.outcome === "recovered" && ["freshToken", "sdk", "initialRetry"].includes(c.recoveryPath)) {
        count(gameVoice, label + "." + c.recoveryPath);
        if (c.background === true) count(gameVoice, label + ".background");
        if (ms(c.reconnectMs)) gameVoice.maxRecoveryMs = Math.max(gameVoice.maxRecoveryMs ?? 0, c.reconnectMs);
        if (c.admissionAttempts > 1) count(gameVoice, "multipleAdmissions");
        if (["retained", "off", "background", "listenOnly", "pending"].includes(c.micRestore))
          count(gameVoice, "mic." + c.micRestore);
      }
    }
    if (c?.event === "GAME_VOICE" && c.outcome === "micRestore" &&
        ["restored", "cancelled", "failed"].includes(c.micRestore)) count(gameVoice, "mic." + c.micRestore);
    if (c?.event === "DRAWING_INTERACTION" && ["locked", "restored", "exited"].includes(c.outcome)) {
      count(drawingInteraction, c.outcome);
      if (c.outcome === "restored" && ms(c.lockedMs))
        drawingInteraction.maxRestoredMs = Math.max(drawingInteraction.maxRestoredMs ?? 0, c.lockedMs);
    }
    if (c?.event === "HOME_UPDATE" &&
        ["current", "failed", "offered", "dismissed", "accepted"].includes(c.outcome))
      updates[c.outcome] = (updates[c.outcome] ?? 0) + 1;
    if (c?.event === "BOARD_RECONNECT" && ["interrupted", "failed", "recovered"].includes(c.outcome))
      count(boardReconnects, c.outcome);
    if (c?.event === "BOARD_RECONNECT" && c.outcome === "recovered" &&
        Number.isInteger(c.retryAttempt) && c.retryAttempt >= 1 && c.retryAttempt <= 6) {
      count(boardReconnects, "attempt" + c.retryAttempt);
      if (c.retryAttempt > 2) count(boardReconnects, "afterTwoRetries");
    }
    if (c?.appArea === "embedded-game" && ["wobble", "rocket"].includes(c.game)) {
      const reconnects = c.game === "rocket" ? rocketReconnects : wobbleReconnects;
      const match = /^Embedded game connection (interrupted|recovered|failed)$/.exec(row.message);
      if (match) {
        const status = match[1];
        reconnects[status] = (reconnects[status] ?? 0) + 1;
        if (status === "recovered" && ms(c.reconnectMs) && c.reconnectMs >= 20000)
          reconnects.after20s = (reconnects.after20s ?? 0) + 1;
      }
    }
    if (c?.event === "CLOCK_HEALTH_RESULT") {
      const outcome = ["ok", "superseded", "timeout", "network", "http", "invalidJson",
        "invalidSample", "aborted"].includes(c.outcome) ? c.outcome : "unknown";
      if (c.clockDiscontinuous === true) clock.discontinuities++;
      clock.health[outcome] = (clock.health[outcome] ?? 0) + 1;
      if (ms(c.elapsedMs)) clock.maxHealthMs = Math.max(clock.maxHealthMs, c.elapsedMs);
      if (c.clockAttempt && c.clockAttempt === c.authWaitAttempt && ms(c.authWaitMs)) {
        clock.waits++;
        clock.maxWaitMs = Math.max(clock.maxWaitMs, c.authWaitMs);
      }
    }
    if (c?.event === "AUTH_CLOCK_GUARD") clock.guards++;
    if (c?.event === "AUTH_STARTUP_READ") {
      const outcome = ["recovered", "failed", "noClock", "noSession"].includes(c.outcome)
        ? c.outcome : "unknown";
      clock.startupReads[outcome] = (clock.startupReads[outcome] ?? 0) + 1;
    }
    if (c?.event === "AUTH_LOOKUP_FAILED") {
      clock.lookupFailures++;
      if (c.reason === "lockStolen") {
        clock.stolen++;
        if (c.authWaitActive === true) clock.stolenDuringWait++;
      }
    }
    if (c?.event === "AUTH_SESSION_OBSERVED_AFTER_FAILURE") clock.laterSessions++;
    if (c?.appArea === "clock") {
      if (row.message === "Server clock peer") stats.clockPeer++;
      if (row.message === "Server clock peerFallback") stats.clockPeerFallback++;
      if (row.message === "Server clock direct") stats.clockDirectAfterPeer++;
    }
    const build = safe(c?.appAsset);
    builds.set(build, (builds.get(build) ?? 0) + 1);
    if (
      /failed to fetch dynamically imported module|error loading dynamically imported module|unable to preload css/i.test(
        row.message,
      )
    ) {
      const bucket = group(imports, build, () => ({
        count: 0,
        accounts: new Set(),
        anonymous: 0,
      }));
      bucket.count++;
      if (row.userId) bucket.accounts.add(row.userId);
      else bucket.anonymous++;
    }
    const info = classify(row);
    if (!info) continue;
    const [flow, status] = info;
    const attempt = group(attempts, key(service, flow, c.attemptId), () => ({
      flow,
      service,
    }));
    if (status === "started") attempt.start = row;
    else if (status === "denied") attempt.denial = row;
    else if (status === "delayed") attempt.delayed = true;
    else if (!["waiting", "replacement"].includes(status)) {
      attempt.end = row;
      attempt.status = status;
    }
  }

  // Link in a second pass because batches can be delivered out of order.
  let orphans = 0,
    unlinkedBackups = 0;
  for (const a of attempts.values()) {
    if (!a.start) {
      if (a.end) orphans++;
      continue;
    }
    if (!a.end && a.denial) {
      a.end = a.denial;
      a.status = "failed";
    }
    const parent = a.start.context.fallbackOf;
    if (a.flow !== "embedded" || !parent) continue;
    const original = attempts.get(key(a.service, a.flow, parent));
    if (
      !original?.start ||
      original.start.context.fallbackOf ||
      original.start.context.game !== a.start.context.game ||
      original.backup
    )
      unlinkedBackups++;
    else original.backup = a;
  }
  const groups = new Map();
  for (const a of attempts.values()) {
    if (!a.start || a.start.context.fallbackOf) continue;
    const c = a.start.context;
    const result = a.backup ?? a;
    const end = result.end?.context;
    const game = a.flow === "board" ? "all" : safe(c.operation ?? c.game);
    const label = [
      safe(c.appAsset),
      a.flow,
      game,
      ...(a.flow === "solo" ? [safe(c.mode)] : []),
    ].join(" / ");
    const g = group(groups, label, () => ({
      starts: 0,
      completed: 0,
      failed: 0,
      exited: 0,
      cancelled: 0,
      unconfirmed: 0,
      unresolved: 0,
      retries: 0,
      delayed: 0,
      backups: 0,
      rescued: 0,
      durations: [],
      admissions: [],
      accounts: new Set(),
      anonymous: 0,
    }));
    g.starts++;
    if (a.start.userId) g.accounts.add(a.start.userId);
    else g.anonymous++;
    if (a.delayed) g.delayed++;
    if (c.retryOf) g.retries++;
    if (a.backup) g.backups++;
    if (!end) {
      g.unresolved++;
      continue;
    }
    if (["failed", "load_failed"].includes(result.status)) {
      g.failed++;
      continue;
    }
    if (["exited", "cancelled", "unconfirmed"].includes(result.status)) {
      g[result.status]++;
      continue;
    }
    g.completed++;
    let duration = end.elapsedMs;
    if (a.backup) {
      g.rescued++;
      duration =
        Date.parse(result.end.clientTimestamp) -
        Date.parse(a.start.clientTimestamp) +
        c.elapsedMs;
    }
    if (
      a.flow === "solo" &&
      ms(end.startupMs?.save) &&
      ms(end.startupMs?.moduleStart)
    )
      duration -= Math.max(0, end.startupMs.moduleStart - end.startupMs.save);
    if (a.flow === "board") {
      if (ms(end.admittedMs)) g.admissions.push(end.admittedMs);
      duration = end.renderedMs;
    }
    if (ms(duration)) {
      g.durations.push(duration);
      if (duration >= 10000) {
        const t = end.startupMs;
        const engineWait =
          ms(t?.engine) && ms(t?.bridge) ? t.engine - t.bridge : undefined;
        slow.push({ label, duration, engineWait });
      }
    }
  }
  return { groups, services, builds, imports, slow, orphans, unlinkedBackups, clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction };
}

function percentile(values, p) {
  if (!values.length || (p === 0.95 && values.length < 20)) return "—";
  const sorted = [...values].sort((a, b) => a - b);
  const midpoint = (sorted.length - 1) / 2;
  return p === 0.5
    ? Math.round(
        (sorted[Math.floor(midpoint)] + sorted[Math.ceil(midpoint)]) / 2,
      )
    : sorted[Math.ceil(sorted.length * p) - 1];
}

function backgroundLines({ clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction }) {
  const lines = clockLines(clock);
  for (const [title, counts] of [["Game voice", gameVoice], ["Home updates", updates], ["Wobble reconnects", wobbleReconnects], ["Rocket reconnects", rocketReconnects], ["Board reconnects", boardReconnects], ["Timed chess", chess], ["Drawing interaction", drawingInteraction]]) {
    const entries = Object.entries(counts);
    if (entries.length) lines.push(title + " · " + entries.map(([k, n]) => k + " " + n).join(", "));
  }
  return lines;
}

function clockLines(clock) {
  const health = Object.entries(clock.health).map(([name, n]) => name + " " + n);
  const reads = Object.entries(clock.startupReads).map(([name, n]) => name + " " + n);
  if (!clock.guards && !reads.length && !health.length && !clock.lookupFailures && !clock.laterSessions) return [];
  return [
    "Health requests · " + (health.join(", ") || "no samples") + " · max " + clock.maxHealthMs + " ms",
    "Health checks ending with clock discontinuity · " + clock.discontinuities,
    "Rapid refresh protections · " + clock.guards,
    "Expired startup reads · " + (reads.join(", ") || "none observed"),
    "Legacy session reads with clock waits · " + clock.waits + " · max " + clock.maxWaitMs + " ms",
    "Session lookup failures · " + clock.lookupFailures + " · stolen locks " + clock.stolen +
      " · during a clock wait " + clock.stolenDuringWait,
    "Sessions observed after lookup failure · " + clock.laterSessions,
  ];
}

export function report(rows) {
  const { groups, services, builds, imports, slow, orphans, unlinkedBackups, clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction } =
    analyze(rows);
  const times = rows
    .map((r) => Date.parse(r.timestamp))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const lines = ["# Browser diagnostics", ""];
  if (times.length)
    lines.push(
      `Export spans ${new Date(times[0]).toISOString()} to ${new Date(times.at(-1)).toISOString()}. Coverage may be incomplete.`,
      "",
    );
  lines.push(
    "## Outcomes",
    "",
    "| Build / flow / game or operation / mode | Starts | Completed | Failed | Exited | Cancelled | Unconfirmed | Unresolved | Accounts | Anonymous starts | Delays | Retries | Rescued / backups | Timed | Median ms | P95 ms | Admission median ms |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const [label, g] of [...groups].sort(([a], [b]) => a.localeCompare(b)))
    lines.push(
      "| " +
        [
          label,
          g.starts,
          g.completed,
          g.failed,
          g.exited,
          g.cancelled,
          g.unconfirmed,
          g.unresolved,
          g.accounts.size,
          g.anonymous,
          g.delayed,
          g.retries,
          g.rescued + " / " + g.backups,
          g.durations.length,
          percentile(g.durations, 0.5),
          percentile(g.durations, 0.95),
          percentile(g.admissions, 0.5),
        ].join(" | ") +
        " |",
    );
  lines.push(
    "",
    `Terminal events without starts ${orphans}. Unlinked backup starts ${unlinkedBackups}.`,
    "",
    "Completion means first state, solo milestone, board commit with admission, or successful recovery. Solo timing excludes the gap between save lookup and module start. P95 requires 20 samples.",
    "",
    ...backgroundLines({ clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction }).map(text => "- " + text + "\n"),
    "## Delivery",
    "",
    "| Destination | Service rows | Browser events | Duplicates removed | Missing IDs | Anonymous events | Send failures | Of which 429 | Dropped | Absolute delay over 30s | Peer samples accepted | Peer fallbacks | Direct after peer |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const [service, s] of services)
    lines.push("| " + [service, ...Object.values(s)].join(" | ") + " |");
  lines.push(
    "",
    "Client counters only arrive on delivered batches. Delay includes clock skew. Events without IDs may repeat.",
    "",
  );
  for (const [build, n] of builds) {
    const failures = imports.get(build);
    lines.push(
      `- ${build} had ${n} browser events, including ${failures?.count ?? 0} import errors across ${failures?.accounts.size ?? 0} identified accounts and ${failures?.anonymous ?? 0} anonymous errors.`,
    );
  }
  if (slow.length) {
    lines.push(
      "",
      "## Longest completions of 10 seconds or more (up to 10)",
      "",
    );
    for (const s of slow.sort((a, b) => b.duration - a.duration).slice(0, 10))
      lines.push(
        `- ${s.label} took ${s.duration} ms` +
          (ms(s.engineWait)
            ? `, including ${s.engineWait} ms between bridge and engine signals.`
            : "."),
      );
  }
  return lines.join("\n");
}

// Keep raw account sets, samples and log messages out of all output formats.
export function summary(rows) {
  const { groups, services, builds, imports, slow, orphans, unlinkedBackups, clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction } =
    analyze(rows);
  const times = rows
    .map((r) => Date.parse(r.timestamp))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const outcomes = Array.from(
    groups,
    ([label, { accounts, durations, admissions, ...counts }]) => {
      const [build, flow, name, mode] = label.split(" / ");
      const timing = (v, p) => {
        const result = percentile(v, p);
        return result === "—" ? null : result;
      };
      return {
        build,
        flow,
        name,
        mode,
        ...counts,
        accounts: accounts.size,
        timed: durations.length,
        medianMs: timing(durations, 0.5),
        p95Ms: timing(durations, 0.95),
        admissionMedianMs: timing(admissions, 0.5),
      };
    },
  );
  return {
    from: times.length ? new Date(times[0]).toISOString() : null,
    to: times.length ? new Date(times.at(-1)).toISOString() : null,
    outcomes,
    orphans,
    unlinkedBackups,
    clock, updates, wobbleReconnects, rocketReconnects, boardReconnects, chess, gameVoice, drawingInteraction,
    services: Object.fromEntries(services),
    builds: Array.from(builds, ([build, events]) => ({
      build,
      events,
      importErrors: imports.get(build)?.count ?? 0,
      affectedAccounts: imports.get(build)?.accounts.size ?? 0,
      anonymousErrors: imports.get(build)?.anonymous ?? 0,
    })),
    slow: slow.sort((a, b) => b.duration - a.duration).slice(0, 10),
  };
}

const timeText = (n) =>
  n == null ? "—" : n < 1000 ? n + "ms" : (n / 1000).toFixed(1) + "s";
export function humanReport(rows, { width = 88, color = false } = {}) {
  if (!Number.isInteger(width) || width < 24 || width > 300)
    throw new Error("Width must be 24–300 columns");
  const data = summary(rows);
  const lines = [];
  const paint = (text, code) =>
    color && code ? "\x1b[" + code + "m" + text + "\x1b[0m" : text;
  function line(text, code) {
    while (text.length > width) {
      const split = text.lastIndexOf(" ", width);
      const cut = split > 2 ? split : width;
      lines.push(paint(text.slice(0, cut), code));
      text = "  " + text.slice(cut).trimStart();
    }
    lines.push(paint(text, code));
  }
  const heading = (text) => {
    lines.push("");
    line(text, "1;36");
  };
  line("BROWSER DIAGNOSTICS", "1");
  if (data.from)
    line(
      [data.from, data.to]
        .map((t) => t.slice(0, 16).replace("T", " "))
        .join(" to ") + " UTC",
    );
  const launches = data.outcomes.filter((g) => g.flow !== "recovery");
  const total = (k) => launches.reduce((n, g) => n + g[k], 0);
  if (total("starts")) {
    line(
      `${total("completed")} of ${total("starts")} launches reached their startup milestone`,
      "1",
    );
    line(
      `${total("failed")} failed   ${total("exited")} exited   ${total("unresolved")} unresolved`,
      total("failed") ? "31" : total("unresolved") ? "33" : null,
    );
  } else line("No launch starts recorded.", "33");
  const alerts = [];
  for (const b of data.builds)
    if (b.importErrors)
      alerts.push(
        `${b.importErrors} import errors on ${b.build === "unknown" ? "unidentified builds" : b.build} (${b.affectedAccounts} known accounts, ${b.anonymousErrors} anonymous errors)`,
      );
  if (data.orphans) alerts.push(data.orphans + " outcomes without starts");
  if (data.unlinkedBackups)
    alerts.push(data.unlinkedBackups + " unlinked backup starts");
  if (alerts.length || data.slow.length) {
    heading("Worth checking");
    for (const msg of alerts) line(msg, "33");
    for (const s of data.slow) {
      const [build, flow, name] = s.label.split(" / ");
      line(
        `${timeText(s.duration)}  ${flow} / ${name}` +
          (ms(s.engineWait)
            ? ` · ${timeText(s.engineWait)} from bridge to engine`
            : "") +
          (data.builds.length > 1 ? ` (${build})` : ""),
        "33",
      );
    }
  }
  for (const b of data.builds) {
    const items = data.outcomes.filter((g) => g.build === b.build);
    heading(
      (b.build === "unknown" ? "Unknown build" : b.build) +
        " · " +
        b.events +
        " browser events",
    );
    if (!items.length) {
      line("No recorded starts in this group.");
      continue;
    }
    for (const recovery of [false, true]) {
      const subset = items.filter((g) => (g.flow === "recovery") === recovery);
      if (!subset.length) continue;
      const title = recovery ? "Recovery" : "Launch";
      const name = (g) =>
        g.flow === "board"
          ? "Board games"
          : recovery
            ? g.name.replaceAll("_", " ")
            : g.name + " / " + (g.mode ?? g.flow);
      const extra = width >= 90;
      const showP95 = subset.some((g) => g.p95Ms != null);
      const size = Math.min(
        Math.max(20, ...subset.map((g) => name(g).length)) + 2,
        width - 20 - (extra ? 20 : 0) - (showP95 ? 10 : 0),
      );
      const format = (label, values) =>
        label.padEnd(size) + values.map((v) => String(v).padStart(10)).join("");
      if (width >= 56)
        line(
          format(title, [
            "Done",
            "Median",
            ...(showP95 ? ["P95"] : []),
            ...(extra ? ["Accounts", "Anon."] : []),
          ]),
          "1",
        );
      else line(title, "1");
      for (const g of subset.sort(
        (a, b) => a.flow.localeCompare(b.flow) || a.name.localeCompare(b.name),
      )) {
        const done = g.completed + "/" + g.starts;
        const values = [
          done,
          timeText(g.medianMs),
          ...(showP95 ? [timeText(g.p95Ms)] : []),
          ...(extra ? [g.accounts, g.anonymous] : []),
        ];
        const tone = g.failed ? "31" : g.completed < g.starts ? "33" : "32";
        if (
          width >= 56 &&
          name(g).length <= size &&
          values.every((v) => String(v).length < 10)
        )
          line(format(name(g), values), tone);
        else
          line(
            name(g) +
              " · " +
              done +
              " done · median " +
              timeText(g.medianMs) +
              (g.p95Ms != null ? " · P95 " + timeText(g.p95Ms) : ""),
            tone,
          );
        const notes = [
          "failed",
          "exited",
          "unresolved",
          "cancelled",
          "unconfirmed",
          "delayed",
          "retries",
        ]
          .filter((k) => g[k])
          .map((k) => g[k] + " " + k);
        if (g.backups)
          notes.push(g.rescued + "/" + g.backups + " rescued by backup");
        if (g.admissionMedianMs != null)
          notes.push("median admission " + timeText(g.admissionMedianMs));
        if (notes.length) line("  " + notes.join(" · "));
      }
    }
  }
  for (const text of backgroundLines(data)) line(text);
  heading("Telemetry delivery");
  if (!Object.keys(data.services).length) line("No service records.");
  for (const [service, s] of Object.entries(data.services)) {
    line(service + " · " + s.clients + " browser events", "1");
    if (!s.clients) continue;
    if (s.clockPeer || s.clockPeerFallback || s.clockDirectAfterPeer)
      line(`  Clock events · ${s.clockPeer} peer samples accepted · ${s.clockPeerFallback} peer fallbacks · ${s.clockDirectAfterPeer} direct after peer`);
    line(
      `  ${s.failures} failed sends (${s.rateLimited} rate limited) · ${s.dropped} dropped`,
      s.failures || s.dropped ? "33" : null,
    );
    line(
      `  ${s.noId} missing IDs · ${s.duplicates} duplicates removed · ${s.skewOrLate} with >30s clock or delivery gap`,
    );
  }
  lines.push("");
  line(
    "Done = completed / started. P95 needs 20 timings. Solo times exclude save selection.",
  );
  line("Coverage may be incomplete. Clock skew can affect delivery times.");
  return lines.join("\n");
}

function main() {
  const { values, positionals: files } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      human: { type: "boolean", short: "H" },
      markdown: { type: "boolean" },
      json: { type: "boolean" },
      width: { type: "string" },
      "no-color": { type: "boolean" },
    },
  });
  if (values.help)
    return console.log(`Usage: node scripts/diagnostics-report.mjs [options] FILE.jsonl ...

  -H, --human     Readable summary (default in a terminal)
      --width N   Select human layout width, 24–300 columns
      --no-color  Disable terminal colors (also respects NO_COLOR)
      --markdown  Full Markdown tables (default when piped)
      --json      Compact JSON aggregates
  -h, --help      Show this help`);
  if (!files.length)
    throw new Error("Provide Railway JSONL exports. Use -h for help.");
  if ([values.human, values.markdown, values.json].filter(Boolean).length > 1)
    throw new Error("Choose one output format");
  const width = Number(
    values.width ?? Math.max(24, Math.min(120, process.stdout.columns || 88)),
  );

  const rows = files.flatMap((file) =>
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .flatMap((line, i) => {
        if (!line.trim()) return [];
        try {
          return [JSON.parse(line)];
        } catch {
          throw new Error(`Invalid JSON in ${file} at line ${i + 1}`);
        }
      }),
  );
  const color =
    process.stdout.isTTY &&
    !values["no-color"] &&
    process.env.NO_COLOR === undefined &&
    process.env.TERM !== "dumb";
  if (values.json) console.log(JSON.stringify(summary(rows)));
  else if (
    values.markdown ||
    (!values.human && !values.width && !process.stdout.isTTY)
  )
    console.log(report(rows));
  else console.log(humanReport(rows, { width, color }));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
