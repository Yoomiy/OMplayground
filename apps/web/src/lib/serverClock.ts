// Only elapsed time comes from the device. Wall time is a diagnostic and a
// wake-up signal because performance.now() can pause during system sleep.
const JUMP_MS = 5_000;
const RESUME_AGE_MS = 300_000;
type Reporter = (event: "skew" | "unavailable" | "restored", offsetMinutes?: number) => void;

export function createServerClock() {
  let anchor: { start: number; end: number; time: number; wall: number } | undefined;
  let pending: Promise<void> | undefined;
  let endpoint: string | undefined;
  let report: Reporter | undefined;
  let lastAttempt = -Infinity;
  let unavailable = false;
  let skewed = false;
  let jumpChecked = false;

  function observe(serverNowMs: unknown, start: number) {
    const end = performance.now();
    if (typeof serverNowMs !== "number" || !Number.isSafeInteger(serverNowMs) ||
        serverNowMs <= 0 || serverNowMs > 8.64e15 || !Number.isFinite(start) ||
        start > end || end - start > 8000 || (anchor && start < anchor.start)) return false;
    const time = serverNowMs + (end - start) / 2;
    const wall = Date.now();
    anchor = { start, end, time, wall };
    jumpChecked = false;
    const offset = wall - time;
    const significant = Math.abs(offset) >= 60_000;
    if (significant && !skewed) report?.("skew", Math.round(offset / 60_000));
    if (unavailable || (skewed && !significant)) report?.("restored");
    unavailable = false;
    skewed = significant;
    return true;
  }

  function sync() {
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
    pending = (async () => {
      try {
        const response = await fetch(url, {
          credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5000),
        });
        if (response.ok) {
          const data = await response.json();
          if (anchor !== previous || observe(data.serverNowMs, start)) return;
        }
      } catch { /* Offline or older server. Keep the last usable sample. */ }
      if (previous === anchor && !unavailable) {
        unavailable = true;
        report?.("unavailable");
      }
    })().finally(() => { pending = undefined; });
    return pending;
  }

  function jumped() {
    return anchor && Math.abs(Date.now() - anchor.wall - (performance.now() - anchor.end)) > JUMP_MS;
  }

  function now() {
    if (!anchor) return undefined;
    // A failed sample must not turn a ticking UI into a network poll.
    if (!jumpChecked && jumped()) void sync();
    return Math.floor(anchor.time + (performance.now() - anchor.end));
  }

  function install(url: string, reporter: Reporter) {
    endpoint = url;
    report = reporter;
    const resume = () => {
      if (!document.hidden && (!anchor || jumped() || performance.now() - anchor.end > RESUME_AGE_MS))
        void sync();
    };
    const online = () => {
      if (unavailable) lastAttempt = -Infinity;
      void sync();
    };
    window.addEventListener("online", online);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    void sync();
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
      endpoint = undefined;
      report = undefined;
    };
  }

  return { install, now, observe, sync };
}

export const serverClock = createServerClock();
