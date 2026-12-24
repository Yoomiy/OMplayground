// Only elapsed time comes from the device. Wall time is a diagnostic and a
// wake-up signal because performance.now() can pause during system sleep.
const JUMP_MS = 5_000;
const RESUME_AGE_MS = 300_000;
const PEER_GRACE_MS = 150;
const MAX_PEER_OFFSET_MS = 7 * 86_400_000;
type Reporter = (event: "skew" | "unavailable" | "restored" | "peer" | "direct" | "peerFallback", offsetMinutes?: number) => void;

type Trigger = "startup" | "resume" | "online" | "jump" | "manual";
type Outcome = "ok" | "superseded" | "timeout" | "network" | "http" | "invalidJson" | "invalidSample" | "aborted";
type Trace = (context: Record<string, unknown>) => void;

export function createServerClock() {
  let trace: Trace | undefined;
  let source = "device";
  let attempt = "";
  let lastHealth: { clockAttempt: string; trigger: Trigger; outcome: Outcome | "pending"; elapsedMs?: number } | undefined;
  let lastWait: { start: number; end?: number; attempt: string } | undefined;

  // A wait belongs to this document. Multiple SDK calls can overlap it.
  function diagnostics() {
    const at = performance.now();
    return {
      clockSource: source,
      sampleAgeMs: anchor && Math.max(0, Math.round(at - anchor.end)),
      clockAttempt: lastHealth?.clockAttempt,
      healthOutcome: lastHealth?.outcome,
      healthElapsedMs: lastHealth?.elapsedMs,
      healthTrigger: lastHealth?.trigger,
      authWaitAttempt: lastWait?.attempt,
      authWaitMs: lastWait ? Math.round((lastWait.end ?? at) - lastWait.start) : 0,
      authWaitActive: !!lastWait && lastWait.end === undefined,
      authWaitAgeMs: lastWait && Math.round(at - (lastWait.end ?? at)),
      online: typeof navigator === "undefined" ? undefined : navigator.onLine,
      visibility: typeof document === "undefined" ? undefined : document.visibilityState,
    };
  }

  let anchor: { start: number; end: number; time: number; wall: number; peer: boolean } | undefined;
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  let pending: Promise<void> | undefined;
  let endpoint: string | undefined;
  let report: Reporter | undefined;
  let lastAttempt = -Infinity;
  let unavailable = false;
  let skewed = false;
  let jumpChecked = false;

  let channel: BroadcastChannel | undefined;
  let signalSample: (() => void) | undefined;
  let sampleReady: Promise<void> | undefined;

  function send(message: object) {
    try { channel?.postMessage(message); } catch { /* Optional on restricted browsers. */ }
  }

  function share() {
    if (!anchor || anchor.peer || jumped() || performance.now() - anchor.end > RESUME_AGE_MS) return;
    // timeOrigin puts each tab's monotonic readings on a common timeline.
    send({ kind: "sample", at: performance.timeOrigin + anchor.end, time: anchor.time, wall: anchor.wall });
  }

  function receive({ data }: MessageEvent) {
    if (data?.kind === "request") return share();
    if (data?.kind !== "sample" || !Number.isFinite(data.at) ||
        !Number.isFinite(data.time) || !Number.isFinite(data.wall)) return;
    const end = performance.now();
    const age = performance.timeOrigin + end - data.at;
    if (!Number.isFinite(age) || age < -1 || age > RESUME_AGE_MS ||
        Math.abs(Date.now() - data.wall - age) > JUMP_MS ||
        Math.abs(data.time - data.wall) > MAX_PEER_OFFSET_MS) return;
    if (anchor && !jumped() && (end - anchor.end <= RESUME_AGE_MS || end - age <= anchor.end)) return;
    setSample(end, end - age, data.time, data.wall, "peer");
  }

  function observe(serverNowMs: unknown, start: number, origin: "database" | "health" = "database") {
    const end = performance.now();
    if (typeof serverNowMs !== "number" || !Number.isSafeInteger(serverNowMs) ||
        serverNowMs <= 0 || serverNowMs > 8.64e15 || !Number.isFinite(start) ||
        start > end || end - start > 8000 || (anchor && !anchor.peer && start < anchor.start)) return false;
    setSample(start, end, serverNowMs + (end - start) / 2, Date.now(), origin);
    return true;
  }

  // Preserve the original measurement instant so a peer cannot extend freshness.
  function setSample(start: number, end: number, time: number, wall: number, origin: "peer" | "health" | "database") {
    source = origin;
    const peer = origin === "peer";
    const corrected = !anchor || Math.abs(time - (anchor.time + end - anchor.end)) > 500;
    const wasPeer = anchor?.peer;
    anchor = { start, end, time, wall, peer };
    signalSample?.();
    if (!peer) share();
    if (peer && !wasPeer) report?.("peer");
    if (!peer && wasPeer) report?.("direct");
    jumpChecked = false;
    const offset = wall - time;
    const significant = Math.abs(offset) >= 60_000;
    if (significant && !skewed) report?.("skew", Math.round(offset / 60_000));
    if (unavailable || (skewed && !significant)) report?.("restored");
    unavailable = false;
    skewed = significant;
    if (corrected) listeners.forEach(listener => listener());
  }

  function sync(trigger: Trigger = "manual") {
    if (pending) return pending;
    const start = performance.now();
    if (!endpoint) return;
    // A suspended monotonic clock may still be inside the request cooldown.
    // Allow one check per discontinuity, including an immediate wake-up.
    const jump = jumped();
    if (start - lastAttempt < 10_000 && !(jump && !jumpChecked)) return;
    if (jump) jumpChecked = true;
    lastAttempt = start;
    const url = endpoint;
    const previous = anchor;
    const clockAttempt = attempt = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
    lastHealth = { clockAttempt, trigger, outcome: "pending" };
    sampleReady = new Promise<void>(resolve => { signalSample = resolve; });
    const ask = channel && (!anchor || jump || start - anchor.end > RESUME_AGE_MS);
    if (ask) send({ kind: "request" });
    pending = (async () => {
      let outcome: Outcome = "network";
      let httpStatus: number | undefined;
      let requestId: string | undefined;
      let signal: AbortSignal | undefined;
      try {
        signal = AbortSignal.timeout(2000);
        const response = await fetch(url, { credentials: "omit", cache: "no-store", signal });
        httpStatus = response.status;
        const id = response.headers?.get("x-railway-request-id");
        if (id && /^[a-zA-Z0-9_-]{1,100}$/.test(id)) requestId = id;
        if (!response.ok) outcome = "http";
        else {
          const data = await response.json();
          if (anchor !== previous && !anchor?.peer) outcome = "superseded";
          else outcome = observe(data?.serverNowMs, start, "health") ? "ok" : "invalidSample";
        }
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        if (signal?.aborted || name === "TimeoutError") outcome = "timeout";
        else if (name === "AbortError") outcome = "aborted";
        else if (name === "SyntaxError") outcome = "invalidJson";
      }
      const elapsedMs = Math.round(performance.now() - start);
      lastHealth = { clockAttempt, trigger, outcome, elapsedMs };
      const record = () => {
        try {
          trace?.({ ...diagnostics(), trigger, outcome, elapsedMs, httpStatus, requestId });
        } catch { /* Diagnostic delivery must not prevent a session read. */ }
      };
      if (outcome === "ok" || outcome === "superseded") {
        record();
        return;
      }
      // Give an already open tab a short chance to answer a fast HTTP failure.
      const grace = PEER_GRACE_MS - (performance.now() - start);
      if (ask && previous === anchor && grace > 0) {
        await Promise.race([sampleReady, new Promise(resolve => setTimeout(resolve, grace))]);
      }
      if (anchor?.peer && !jumped() && performance.now() - anchor.end <= RESUME_AGE_MS) {
        report?.("peerFallback");
      } else if (previous === anchor && !unavailable) {
        unavailable = true;
        report?.("unavailable");
      }
      record();
    })().finally(() => {
      pending = undefined;
      signalSample = undefined;
      sampleReady = undefined;
    });
    return pending;
  }

  function jumped() {
    return anchor && Math.abs(Date.now() - anchor.wall - (performance.now() - anchor.end)) > JUMP_MS;
  }

  function now() {
    if (!anchor) return undefined;
    // A failed sample must not turn a ticking UI into a network poll.
    if (!jumpChecked && jumped()) void sync("jump");
    return Math.floor(anchor.time + (performance.now() - anchor.end));
  }

  // Expiry comparisons can wait for the initial sample or a wake-up check.
  // Never initiate a request for each session read, even when offline.
  async function sessionNow() {
    if (!anchor || jumped() || performance.now() - anchor.end > RESUME_AGE_MS) {
      if (!pending && !jumpChecked && jumped()) void sync("jump");
      if (pending && sampleReady) {
        // Track the first waiter through a shared wait, including lock loss
        // before the promise settles. Never call Auth or log from this path.
        if (!lastWait || lastWait.attempt !== attempt || lastWait.end !== undefined)
          lastWait = { start: performance.now(), attempt };
        const wait = lastWait;
        try { await Promise.race([pending, sampleReady]); }
        finally { wait.end ??= performance.now(); }
      }
    }
    return now() ?? Date.now();
  }

  function install(url: string, reporter: Reporter, onTrace?: Trace) {
    trace = onTrace;
    endpoint = url;
    report = reporter;
    try {
      if (window.BroadcastChannel) {
        channel = new window.BroadcastChannel("playground-clock-v1:" + url);
        channel.onmessage = receive;
      }
    } catch { /* Use independent samples if cross-tab messaging is disabled. */ }
    const resume = () => {
      if (!document.hidden && (!anchor || jumped() || performance.now() - anchor.end > RESUME_AGE_MS))
        void sync("resume");
    };
    const online = () => {
      if (unavailable) lastAttempt = -Infinity;
      void sync("online");
    };
    window.addEventListener("online", online);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    void sync("startup");
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
      channel?.close();
      channel = undefined;
      endpoint = undefined;
      report = undefined;
      trace = undefined;
    };
  }

  return { install, now, observe, sync, sessionNow, subscribe, diagnostics };
}

export const serverClock = createServerClock();

/** Compare server deadlines without changing the browser's wall clock. */
export function sharedNow() {
  return serverClock.now() ?? Date.now();
}
