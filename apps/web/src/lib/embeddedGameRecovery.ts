import { feedbackRecorder } from "@/utils/feedbackHistory";
import { failedFrameAsset } from "./startupAssets";
import { appEntryAsset } from "@/utils/appAsset";
import { reportTelemetry } from "@/utils/telemetry";

export type EmbeddedStage = "service" | "frame" | "join" | "live" | "failed";
export class EmbeddedGameError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
  }
}
export function embeddedErrorCode(error: unknown): string {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
    ? error.message
    : "SERVICE_UNAVAILABLE";
}

/** Parent-owned readiness is authoritative; iframe load/error events cannot identify error documents. */
export function createEmbeddedRecovery(options: {
  game: "rocket" | "wobble";
  origin: string;
  sessionId: string;
  attemptId: string;
  fallbackOf?: string;
  frame?: () => HTMLIFrameElement | null;
  signal: AbortSignal;
  onStage(stage: EmbeddedStage): void;
  onFailure(code: string): void;
}) {
  let stage: EmbeddedStage = "service";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  let failed = false;
  let settled = false;
  let interruptedAt: number | undefined;
  let responseId: string | undefined;
  const began = performance.now();
  const appAsset = appEntryAsset();
  const milestones: Record<string, number> = {};
  let frameOrigin: string | undefined;
  let gameRelease: string | undefined;
  const record = feedbackRecorder();
  const identity = { game: options.game, attemptId: options.attemptId };
  const mark = (name: "config" | "mounted" | "loaded" | "bootstrap" | "ready" | "launch" | "response" | "live") => {
    if (failed || settled || options.signal.aborted || milestones[name] !== undefined) return;
    milestones[name] = Math.round(performance.now() - began);
    record(`game_${name}`, {
      ...identity,
      origin: name === "mounted" ? (frameOrigin === options.origin ? "service" : "app") : undefined,
      serviceRequestId: name === "config" || name === "response" ? responseId : undefined,
    });
  };
  const emit = (
    level: "info" | "warn" | "error",
    message: string,
    code?: string,
    status?: number,
  ) => {
    if (options.signal.aborted) return;
    const asset = !settled && stage === "frame" && code ? failedFrameAsset(options.frame?.()) : undefined;
    if (level === "error") record("game_failed", {
      ...identity, stage, code, status: asset?.assetStatus ?? status, asset: asset?.failedAsset,
      serviceRequestId: responseId,
    });
    reportTelemetry(
      {
        level,
        message,
        sessionId: options.sessionId,
        dedupeKey: `${options.attemptId}:${stage}:${code ?? message}`,
        context: {
          appArea: "embedded-game",
          protocol: "iframe",
          game: options.game,
          stage,
          attemptId: options.attemptId,
          ...(options.fallbackOf ? { fallbackOf: options.fallbackOf } : {}),
          ...asset,
          serviceOrigin: new URL(options.origin).origin,
          ...(appAsset ? { appAsset } : {}),
          ...(frameOrigin ? { frameOrigin } : {}),
          ...(gameRelease ? { gameRelease } : {}),
          ...(!settled && (code || stage === "live") ? { startupMs: { ...milestones } } : {}),
          ...(interruptedAt !== undefined ? { reconnectMs: Math.round(performance.now() - interruptedAt) } : {}),
          elapsedMs: Math.round(performance.now() - began),
          ...(code ? { code } : {}),
          ...(status ? { httpStatus: status } : {}),
          ...(responseId ? { serviceRequestId: responseId } : {}),
        },
      },
      "game-server",
    );
  };
  const stop = () => clearTimeout(timer);
  const fail = (error: unknown) => {
    if (options.signal.aborted || failed) return;
    const code = embeddedErrorCode(error);
    emit(
      "error",
      settled ? "Embedded game connection failed" : "Embedded game startup failed",
      code,
      error instanceof EmbeddedGameError ? error.status : undefined,
    );
    failed = true;
    stop();
    stage = "failed";
    options.onStage(stage);
    options.onFailure(code);
  };
  const watch = (next: EmbeddedStage, ms = 20_000) => {
    if (options.signal.aborted || failed) return;
    stop();
    stage = next;
    options.onStage(next);
    timer = setTimeout(
      () =>
        fail(new EmbeddedGameError(next === "frame" ? "FRAME_READY_TIMEOUT" : "GAME_JOIN_TIMEOUT")),
      ms,
    );
  };
  const request = async (path: string, init: RequestInit = {}) => {
    const launch = path === `/api/${options.game}/launch`;
    if (launch) mark("launch");
    const response = await fetch(`${options.origin}${path}`, {
      ...init,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]),
    });
    const id = response.headers.get("X-Correlation-ID");
    responseId = id && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : undefined;
    if (launch) mark("response");
    return response;
  };
  const exit = () => {
    if (settled || failed || exited || options.signal.aborted) return;
    exited = true;
    record("game_exited", { ...identity, stage });
    emit("info", "Embedded game startup exited", "STARTUP_EXITED");
  };
  const hide = (event: PageTransitionEvent) => {
    if (!event.persisted) exit();
  };
  if (typeof window !== "undefined") window.addEventListener("pagehide", hide, true);
  options.signal.addEventListener("abort", () => {
    stop();
    if (typeof window !== "undefined") window.removeEventListener("pagehide", hide, true);
  }, { once: true });
  record("game_start", { ...identity, fallbackOf: options.fallbackOf });
  emit("info", "Embedded game startup started");
  return {
    mark,
    exit,
    frameOrigin(origin: string) { frameOrigin = new URL(origin).origin; },
    async prepare(validate: (value: unknown) => boolean): Promise<unknown> {
      try {
        const response = await request(`/api/${options.game}/config`, { cache: "no-store" });
        if (!response.ok) throw new EmbeddedGameError("SERVICE_UNAVAILABLE", response.status);
        const config: unknown = await response.json();
        if (!validate(config)) throw new EmbeddedGameError("SERVICE_OUTDATED");
        if (options.signal.aborted) return;
        mark("config");
        const release = (config as { release?: unknown } | null)?.release;
        if (typeof release === "string" && /^[a-zA-Z0-9._-]{1,80}$/.test(release)) gameRelease = release;
        watch("frame", 25_000);
        return config;
      } catch (error) {
        fail(error);
      }
    },
    request,
    joining() {
      // One deadline per outage. Repeated socket closes must not
      // extend it or reset the initial entry timeout.
      if (stage === "join") return;
      if (stage === "live") {
        interruptedAt = performance.now();
        record("game_interrupted", identity);
      }
      if (stage === "live") emit("warn", "Embedded game connection interrupted", "CONNECTION_LOST");
      const recoveryMs = options.game === "wobble" ? 90_000 : 30_000;
      watch("join", settled ? recoveryMs : 20_000);
    },
    live() {
      if (options.signal.aborted || failed) return;
      const recovering = settled && stage === "join";
      stop();
      mark("live");
      stage = "live";
      options.onStage(stage);
      if (recovering) record("game_recovered", identity);
      if (!settled || recovering)
        emit(
          "info",
          recovering ? "Embedded game connection recovered" : "Embedded game startup ready",
        );
      interruptedAt = undefined;
      settled = true;
    },
    fail,
    report(code: string) {
      emit(
        "warn",
        "Embedded game operation failed",
        /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "CONNECTION_FAILED",
      );
    },
    stop,
    get failed() {
      return failed;
    },
  };
}
