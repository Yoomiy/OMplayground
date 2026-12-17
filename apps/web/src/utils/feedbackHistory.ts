import { appEntryAsset } from "./appAsset";

const windowMs = 10 * 60_000;
const maxEvents = 50;
const maxBytes = 15 * 1024;
const names = [
  "navigation", "online", "offline", "app_error", "asset_failed",
  "class_connecting", "class_connected", "class_reconnecting", "class_disconnected",
  "save_failed", "save_recovered", "auth_recovery", "auth_refreshed", "auth_waiting",
  "solo_lookup", "solo_save", "solo_moduleStart", "solo_moduleRetry", "solo_module",
  "solo_mounted", "solo_loaded", "solo_bridge", "solo_engine", "solo_delayed",
  "solo_failed", "solo_exited", "solo_observed",
  "game_start", "game_config", "game_mounted", "game_loaded", "game_bootstrap",
  "game_ready", "game_launch", "game_response", "game_live", "game_failed",
  "game_exited", "game_interrupted", "game_recovered",
] as const;
type Name = typeof names[number];
type Fields = {
  game?: string; attemptId?: string; retryOf?: string; fallbackOf?: string;
  serviceRequestId?: string; asset?: string; status?: number; code?: string;
  page?: string; origin?: "app" | "service"; stage?: string;
};
type Item = Fields & { event: Name; elapsedMs: number };
export type FeedbackHistory = {
  version: 1; capturedAt: string; online: boolean; appAsset?: string;
  historyDurationMs: number; events: Item[];
};
const pages = ["home", "play", "solo", "classroom", "profile", "inbox", "teacher", "admin", "other"];
const stages = ["service", "join", "save", "choice", "module", "render", "frame", "bridge", "engine"];
const codes = ["SAVE_LOOKUP_FAILED", "MODULE_IMPORT_FAILED", "ENGINE_START_FAILED", "ENGINE_SCRIPT_FAILED",
  "FRAME_READY_TIMEOUT", "GAME_JOIN_TIMEOUT", "SERVICE_UNAVAILABLE", "SERVICE_OUTDATED",
  "CONNECTION_FAILED", "UNAUTHORIZED", "PLATFORM_UNAVAILABLE", "NOT_IN_ROSTER"];
const id = /^(?:c-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const file = /^[\w.-]{1,120}\.(?:m?js|css|wasm|pck|data)$/;
const matches = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

// Never spread telemetry context, URLs, exception text or message payloads into feedback.
function fields(input: Fields): Fields {
  const out: Fields = {};
  if (input.page && pages.includes(input.page)) out.page = input.page;
  if (input.stage && stages.includes(input.stage)) out.stage = input.stage;
  if (input.code && codes.includes(input.code)) out.code = input.code;
  if (input.origin === "app" || input.origin === "service") out.origin = input.origin;
  // Callers supply registered game keys only, never raw route parameters.
  if (matches(input.game, /^[a-z0-9-]{1,40}$/)) out.game = input.game;
  if (matches(input.asset, file)) out.asset = input.asset;
  for (const key of ["attemptId", "retryOf", "fallbackOf", "serviceRequestId"] as const) {
    if (matches(input[key], id)) out[key] = input[key];
  }
  if (typeof input.status === "number" && Number.isInteger(input.status) &&
      input.status >= 100 && input.status < 600) out.status = input.status;
  return out;
}

let owner: string | null = null;
let buffer: { at: number; event: Name; data: Fields }[] = [];

export function setFeedbackOwner(next: string | null) {
  if (owner === next) return false;
  owner = next;
  buffer.length = 0;
  buffer = [];
  return true;
}

function prune(now: number) {
  while (buffer.length && (buffer.length > maxEvents || now - buffer[0].at > windowMs)) buffer.shift();
}

export function recordFeedback(event: Name, input: Fields = {}) {
  if (!owner || !names.includes(event)) return;
  const at = Date.now();
  if (at < (buffer.at(-1)?.at ?? 0)) buffer.length = 0;
  buffer.push({ at, event, data: fields(input) });
  prune(at);
}

// A late callback from a previous login cannot append to a replacement buffer.
export function feedbackSession() {
  const active = buffer;
  return () => active === buffer;
}

export function feedbackRecorder() {
  const current = feedbackSession();
  return (event: Name, data?: Fields) => {
    if (current()) recordFeedback(event, data);
  };
}

export function recordPage(path: string) {
  const segment = path.split("/")[1] || "home";
  recordFeedback("navigation", { page: pages.includes(segment) ? segment : "other" });
}

export function feedbackSnapshot(reporter: string | null): FeedbackHistory | undefined {
  if (!owner || owner !== reporter) return;
  const now = Date.now();
  if (now < (buffer.at(-1)?.at ?? 0)) return;
  prune(now);
  const events = buffer.map(({ at, event, data }) => ({
    ...data, event, elapsedMs: Math.round(at - buffer[0].at),
  }));
  const result: FeedbackHistory = {
    version: 1, capturedAt: new Date().toISOString(), online: navigator.onLine,
    appAsset: matches(appEntryAsset(), file),
    historyDurationMs: events.length ? Math.round(now - buffer[0].at) : 0, events,
  };
  // All serialized fields are ASCII. Keep the latest events on overflow.
  while (events.length && JSON.stringify(result).length > maxBytes) events.shift();
  const offset = events[0]?.elapsedMs ?? 0;
  result.historyDurationMs -= offset;
  for (const item of events) item.elapsedMs -= offset;
  return result;
}

// Reports can be inserted by any authenticated client. Validate before rendering.
export function readFeedbackHistory(raw: unknown): FeedbackHistory | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as FeedbackHistory;
  if (value.version !== 1 || !Array.isArray(value.events) || value.events.length > maxEvents ||
      typeof value.online !== "boolean" || !Number.isInteger(value.historyDurationMs) ||
      value.historyDurationMs < 0 || value.historyDurationMs > windowMs ||
      typeof value.capturedAt !== "string" || !Number.isFinite(Date.parse(value.capturedAt))) return null;
  const events: Item[] = [];
  for (const item of value.events) {
    if (!item || !names.includes(item.event) || !Number.isInteger(item.elapsedMs) ||
        item.elapsedMs < 0 || item.elapsedMs > value.historyDurationMs) continue;
    events.push({ event: item.event, elapsedMs: item.elapsedMs, ...fields(item) });
  }
  return { version: 1, events, capturedAt: new Date(value.capturedAt).toISOString(),
    online: value.online, appAsset: matches(value.appAsset, file), historyDurationMs: value.historyDurationMs };
}
