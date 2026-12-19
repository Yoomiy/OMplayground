import { soloActivity } from "./playgroundActivity";
import { feedbackRecorder } from "@/utils/feedbackHistory";
import { createCorrelationId } from "@/utils/correlation";
import { chunkErrorContext, appEntryAsset } from "@/utils/appAsset";
import { reportTelemetry } from "@/utils/telemetry";
import { failedFrameAsset } from "./startupAssets";

type Mode = "native" | "document" | "bridge" | "godot";
type Stage = "save" | "choice" | "module" | "render" | "frame" | "bridge" | "engine";
type Outcome = "delayed" | "failed" | "exited" | "observed";

export function createSoloStartup(game: string, mode: Mode, retryOf?: string) {
  const attemptId = createCorrelationId();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const startupMs: Record<string, number> = {};
  let stage: Stage = "save";
  let finished = false;
  let delayed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: HTMLIFrameElement | undefined;
  const record = feedbackRecorder();
  const identity = { game, attemptId };
  let started = false;
  const mark = (key: "save" | "moduleStart" | "moduleRetry" | "module" | "mounted" | "loaded" | "bridge" | "engine") => {
    if (finished || startupMs[key] !== undefined) return;
    startupMs[key] = elapsed();
    record(`solo_${key}`, { ...identity, retryOf: key === "moduleStart" ? retryOf : undefined });
  };

  function emit(outcome: Outcome | "started", code?: string, failedAsset?: string) {
    if (finished) return;
    if (outcome !== "started" && outcome !== "delayed") {
      finished = true;
      clearTimeout(timer);
    }
    try {
      if (outcome === "observed" || outcome === "failed" || outcome === "started")
        soloActivity(game, outcome === "observed" ? "playing" : outcome === "failed" ? "failed" : "loading");
      const failure = failedAsset ? { failedAsset, assetStatus: undefined } : failedFrameAsset(frame);
      if (outcome !== "started") record(`solo_${outcome}`, { ...identity, stage, code, asset: failure?.failedAsset, status: failure?.assetStatus });
      reportTelemetry({
        level: outcome === "failed" ? "error" : outcome === "delayed" ? "warn" : "info",
        message: "Solo game startup " + outcome,
        dedupeKey: attemptId,
        context: {
          appArea: "solo-game", event: "SOLO_STARTUP_" + outcome.toUpperCase(),
          game, mode, stage, attemptId, retryOf, code, delayed, elapsedMs: elapsed(),
          startupMs: { ...startupMs }, appAsset: appEntryAsset(),
          ...failure,
        },
      }, "game-server");
    } catch {
      // Blocked browser storage or a failed reporter must not interrupt loading.
    }
  }

  function watch(next: Stage) {
    stage = next;
    clearTimeout(timer);
    if (!finished && !delayed && stage !== "choice") {
      timer = setTimeout(() => {
        delayed = true;
        emit("delayed");
      }, 25_000);
    }
  }

  function mounted(element: HTMLIFrameElement | null) {
    mark("mounted");
    if (mode === "native") {
      emit("observed");
      return;
    }
    watch("frame");
    if (!element) return;
    frame = element;
    const loaded = () => {
      if (finished) return;
      mark("loaded");
      if (mode === "document") emit("observed");
      else watch(mode === "godot" ? "engine" : "bridge");
    };
    const receive = (event: MessageEvent) => {
      if (finished || event.origin !== window.location.origin || !event.source ||
          event.source !== element.contentWindow) return;
      const data = event.data;
      if (data?.source !== "playground-legacy-game" ||
          data.gameKey !== (game === "breakout-solo" ? "breakout" : game)) return;
      if (data.type === "solo-ready") {
        mark("bridge");
        if (mode === "bridge") {
          stage = "bridge";
          emit("observed");
        }
      }
      if (mode !== "godot") return;
      if (data.type === "engine-ready") {
        stage = "engine";
        mark("engine");
        emit("observed");
      } else if (data.type === "engine-failed") {
        stage = "engine";
        emit("failed", "ENGINE_START_FAILED");
      } else if (data.type === "script-failed") {
        emit("failed", "ENGINE_SCRIPT_FAILED", "index.js");
      }
    };
    element.addEventListener("load", loaded);
    window.addEventListener("message", receive);
    return () => {
      element.removeEventListener("load", loaded);
      window.removeEventListener("message", receive);
    };
  }

  return {
    attemptId, game, mode, mounted,
    lookup() {
      if (!started) {
        started = true;
        record("solo_lookup", { ...identity, retryOf });
        emit("started");
      }
      watch("save");
    },
    saved(choice: boolean) {
      mark("save");
      watch(choice ? "choice" : "module");
    },
    saveFailed() { emit("failed", "SAVE_LOOKUP_FAILED"); },
    loading() {
      mark("moduleStart");
      watch("module");
      // A manual module retry reuses the save selection and skips lookup.
      if (!started) {
        started = true;
        emit("started");
      }
    },
    retried() { mark("moduleRetry"); },
    imported() { mark("module"); watch("render"); },
    importFailed(error: unknown) {
      emit("failed", "MODULE_IMPORT_FAILED", chunkErrorContext(error)?.failedAsset);
    },
    exit() { emit("exited"); },
  };
}

export type SoloStartup = ReturnType<typeof createSoloStartup>;
