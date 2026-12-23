import { serverClock } from "@/lib/serverClock";
import { recordFeedback } from "./feedbackHistory";
import { appEntryAsset, chunkErrorContext } from "./appAsset";
import { supabase } from "@/lib/supabase";
import { getClassroomServerUrl } from "@/lib/classroomServerUrl";
import { getCorrelationId } from "@/utils/correlation";

export type TelemetryTarget = "game-server" | "classroom-server" | "shell";

export interface TelemetryEntry {
  timestamp: string;
  eventId?: string;
  level: "info" | "warn" | "error";
  correlationId: string;
  route?: string;
  sessionId?: string;
  message: string;
  context?: Record<string, unknown>;
  stack?: string;
}

const MAX_BATCH = 10;
const MAX_BUFFER = 100;
const FLUSH_MS = 5_000;
const MAX_RETRY_MS = 60_000;

type FlushTarget = "game-server" | "classroom-server";
let shellTarget: FlushTarget = "game-server";

const buffers: Record<FlushTarget, TelemetryEntry[]> = {
  "game-server": [],
  "classroom-server": []
};

const flushTimers: Partial<Record<FlushTarget, ReturnType<typeof setTimeout>>> = {};
// Protect the prefix owned by fetch, even during buffer overflow or page exit.
const inFlight: Record<FlushTarget, number> = { "game-server": 0, "classroom-server": 0 };
// Page exit may precede the auth lookup. Hand its unsent batch to the beacon.
const preparing: Partial<Record<FlushTarget, { handedOff: boolean }>> = {};
const limitedUntil: Record<FlushTarget, number> = { "game-server": 0, "classroom-server": 0 };
const delivery = {
  "game-server": { failures: 0, rateLimited: 0, dropped: 0 },
  "classroom-server": { failures: 0, rateLimited: 0, dropped: 0 },
};

let fallbackId: string | undefined;
function correlation() {
  try { return getCorrelationId(); } catch {
    return fallbackId ??= "c-" + (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2));
  }
}
const retryCounts: Record<FlushTarget, number> = { "game-server": 0, "classroom-server": 0 };
const recentFingerprints = new Map<string, number>();

function gameServerUrl(): string {
  const fromEnv = import.meta.env.VITE_GAME_SERVER_URL?.trim();
  if (fromEnv) return fromEnv;
  if (import.meta.env.DEV && typeof window !== "undefined") {
    return window.location.origin;
  }
  return "http://localhost:8080";
}

function resolveFlushTarget(target: TelemetryTarget): FlushTarget {
  if (target === "shell") return shellTarget;
  return target;
}

export function setShellTelemetryTarget(target: FlushTarget): () => void {
  const previous = shellTarget;
  shellTarget = target;
  return () => {
    if (shellTarget === target) shellTarget = previous;
  };
}

function targetBaseUrl(flushTarget: FlushTarget): string {
  if (flushTarget === "classroom-server") return getClassroomServerUrl();
  return gameServerUrl();
}

function scheduleFlush(flushTarget: FlushTarget, delayMs = FLUSH_MS): void {
  if (flushTimers[flushTarget] || inFlight[flushTarget]) return;
  flushTimers[flushTarget] = setTimeout(() => {
    flushTimers[flushTarget] = undefined;
    void flushTelemetry(flushTarget);
  }, delayMs);
}

export function reportTelemetry(
  entry: Omit<TelemetryEntry, "timestamp" | "correlationId"> & {
    correlationId?: string;
    /** Separate user retries may fail within the ordinary deduplication window. */
    dedupeKey?: string;
  },
  target: TelemetryTarget = "shell"
): void {
  const area = entry.context?.appArea;
  if (area === "react-boundary" || area === "global") {
    const asset = entry.context?.failedAsset;
    if (entry.message === "Failed to load application chunk") {
      recordFeedback("asset_failed", { asset: typeof asset === "string" ? asset : undefined });
    } else recordFeedback("app_error");
  }
  const flushTarget = resolveFlushTarget(target);
  const appAsset = appEntryAsset();
  const deviceTime = Date.now();
  const estimatedServerMs = serverClock.now();
  const context = estimatedServerMs !== undefined && Math.abs(deviceTime - estimatedServerMs) >= 30_000
    ? { ...entry.context, estimatedServerMs }
    : entry.context;
  const normalized = {
    timestamp: new Date(deviceTime).toISOString(),
    eventId: globalThis.crypto?.randomUUID?.(),
    correlationId: entry.correlationId ?? correlation(),
    level: entry.level,
    route: entry.route ?? (typeof window !== "undefined" ? window.location.pathname : undefined),
    sessionId: entry.sessionId,
    message: entry.message?.slice(0, 500) || "client telemetry",
    context: appAsset ? { ...context, appAsset } : context,
    stack: entry.stack?.slice(0, 2000)
  } satisfies TelemetryEntry;
  const fingerprint = `${flushTarget}:${normalized.level}:${normalized.message}:${normalized.sessionId ?? ""}:${entry.dedupeKey ?? ""}`;
  const now = performance.now();
  if (now - (recentFingerprints.get(fingerprint) ?? -Infinity) < 3_000) return;
  recentFingerprints.set(fingerprint, now);
  if (recentFingerprints.size > 200) {
    for (const [key, at] of recentFingerprints) if (now - at > 60_000) recentFingerprints.delete(key);
  }
  const buffer = buffers[flushTarget];
  // Snapshot mutable context now. A cyclic or huge entry must not block the queue.
  try {
    const json = JSON.stringify(normalized);
    if (new TextEncoder().encode(json).length > 24_000) throw new Error("oversized");
    buffer.push(JSON.parse(json));
  } catch {
    delivery[flushTarget].dropped++;
    return;
  }
  if (buffer.length > MAX_BUFFER) {
    buffer.splice(inFlight[flushTarget], 1);
    delivery[flushTarget].dropped++;
  }
  if (buffer.length >= MAX_BATCH && !retryCounts[flushTarget]) {
    void flushTelemetry(flushTarget);
    return;
  }
  scheduleFlush(flushTarget);
}

export function reportCaughtError(
  message: string,
  error: unknown,
  context: Record<string, unknown>,
  target: TelemetryTarget = "shell",
  level: "warn" | "error" = "error"
): void {
  reportTelemetry({
    level,
    message,
    stack: error instanceof Error ? error.stack : undefined,
    context
  }, target);
}

// Leave headroom for the browser's shared keepalive budget across both targets.
function nextBatch(target: FlushTarget, start = 0) {
  const logs = buffers[target].slice(start, start + MAX_BATCH);
  const counters = start ? undefined : { ...delivery[target] };
  const encoder = new TextEncoder();
  let body = JSON.stringify({ logs, delivery: counters });
  while (logs.length > 1 && encoder.encode(body).length > 30_000) {
    logs.pop();
    body = JSON.stringify({ logs, delivery: counters });
  }
  return { body, size: logs.length, counters };
}

function acknowledge(target: FlushTarget, batch: ReturnType<typeof nextBatch>, start: number) {
  buffers[target].splice(start, batch.size);
  if (batch.counters) {
    const current = delivery[target];
    current.failures -= batch.counters.failures;
    current.rateLimited -= batch.counters.rateLimited;
    current.dropped -= batch.counters.dropped;
  }
}

async function optionalToken() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      supabase.auth.getSession().then(({ data }) => data.session?.access_token),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1500); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function flushTelemetry(target: TelemetryTarget = "shell"): Promise<void> {
  const dest = resolveFlushTarget(target);
  if (!buffers[dest].length || preparing[dest] || inFlight[dest] || limitedUntil[dest] > performance.now()) return;
  clearTimeout(flushTimers[dest]);
  flushTimers[dest] = undefined;
  const batch = nextBatch(dest);
  inFlight[dest] = batch.size;
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const base = targetBaseUrl(dest);
    const pending = { handedOff: false };
    preparing[dest] = pending;
    const token = await optionalToken();
    delete preparing[dest];
    if (pending.handedOff) return;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-correlation-id": correlation(),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    deadline = setTimeout(() => controller.abort(), 10_000);
    const response = await fetch(`${base}/api/telemetry`, {
      method: "POST", headers, body: batch.body, keepalive: true, signal: controller.signal,
    });
    if (response.status === 429) {
      delivery[dest].rateLimited++;
      const seconds = Number(response.headers?.get("Retry-After"));
      limitedUntil[dest] = performance.now() + (seconds > 0 ? Math.min(seconds, 300) : 60) * 1000;
    }
    if (!response.ok) throw new Error("telemetry rejected");
    acknowledge(dest, batch, 0);
    retryCounts[dest] = 0;
    limitedUntil[dest] = 0;
  } catch {
    delivery[dest].failures++;
    retryCounts[dest]++;
  } finally {
    clearTimeout(deadline);
    inFlight[dest] = 0;
    if (buffers[dest].length) {
      const delay = Math.min(MAX_RETRY_MS, FLUSH_MS * 2 ** Math.min(retryCounts[dest], 4));
      scheduleFlush(dest, Math.max(delay, limitedUntil[dest] - performance.now()) +
        (retryCounts[dest] ? Math.floor(Math.random() * 1000) : 0));
    }
  }
}

function flushWithBeacon(dest: FlushTarget): void {
  if (typeof navigator === "undefined" || !navigator.sendBeacon || limitedUntil[dest] > performance.now()) return;
  const pending = preparing[dest];
  const start = pending ? 0 : inFlight[dest];
  if (buffers[dest].length <= start) return;
  const batch = nextBatch(dest, start);
  try {
    const body = new Blob([batch.body], { type: "text/plain;charset=UTF-8" });
    if (navigator.sendBeacon(`${targetBaseUrl(dest)}/api/telemetry-beacon`, body)) {
      if (pending) {
        pending.handedOff = true;
        inFlight[dest] = 0;
      }
      acknowledge(dest, batch, start);
      if (!start) retryCounts[dest] = 0;
    } else delivery[dest].failures++;
  } catch {
    delivery[dest].failures++;
  }
}

export function installGlobalTelemetry(): void {
  if (typeof window === "undefined") return;

  const flushBoth = () => {
    void flushTelemetry("game-server");
    void flushTelemetry("classroom-server");
  };
  window.addEventListener("online", () => {
    recordFeedback("online");
    flushBoth();
  });
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushBoth();
  });
  window.addEventListener("offline", () => recordFeedback("offline"));
  window.addEventListener("error", (event) => {
    reportTelemetry({
      level: "error",
      message: event.message || "Unhandled error",
      stack: event.error?.stack,
      context: { appArea: "global", filename: event.filename, lineno: event.lineno }
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const chunk = chunkErrorContext(reason);
    if (chunk) {
      reportTelemetry({
        level: "error",
        message: "Failed to load application chunk",
        dedupeKey: chunk.failedAsset,
        context: { appArea: "global", ...chunk }
      });
      return;
    }
    reportTelemetry({
      level: "error",
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
      context: { appArea: "global", kind: "unhandledrejection" }
    });
  });

  window.addEventListener("pagehide", () => {
    flushWithBeacon("game-server");
    flushWithBeacon("classroom-server");
  });
}
