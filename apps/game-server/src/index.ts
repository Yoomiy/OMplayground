import { CHESS_RETURN_MS, adjudicateChess, scheduleChess, chessTiming, chessDeparture, type ChessDeparture } from "./chessDeadlines";
import { CompletionQueue } from "./completionQueue";
import path from "path";
import { randomUUID } from "node:crypto";
import { persistSessionChat } from "./sessionChat";
import dotenv from "dotenv";

dotenv.config({ path: path.join(__dirname, "..", ".env") });

import http from "http";
import cors from "cors";
import express from "express";
import { health } from "./health";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {
  initObservability,
  logSocketAuthenticated,
  logSocketEvent,
  logError,
  installProcessLifecycle,
  observeBackgroundTask,
  installSocketExceptionGuard
} from "@playground/observability";
import { Server } from "socket.io";
import { createClient } from "@supabase/supabase-js";
import {
  getGameModule,
  resolveRematch,
  isWithinPlaygroundRecess,
  type ClassRecessException,
  type ClassRecessSchedule,
  type RecessWindow
} from "@playground/game-logic";
import {
  applyIntent,
  assignPlayer,
  attachSpectator,
  canResumeGame,
  canStopGame,
  connectedPlayers,
  hasOtherRoomSocket,
  freezeChessClock,
  restartChessClock,
  deleteRoom,
  getOrCreateRoom,
  isClassroomDrawingRoom,
  isRoomIdle,
  getRoom,
  listRooms,
  missingPlayers,
  playersForRematch,
  preservesHostOnDisconnect,
  removePlayerFromRoom,
  removeSpectatorFromRoom,
  roomRoster,
  type DrawingRoomContext,
  type Room
} from "./room";
import {
  persistPlayerJoin,
  persistPlayerLeave,
  persistDrawingCheckpoint,
  persistChildSpectatorPresence
} from "./sessionPersistence";
import {
  cleanupGameSaves,
  persistAdmissionHeartbeat,
  persistTerminalGame,
  createCompletionSweep,
  persistGamePaused,
  persistGameRematch,
  persistGameResumed,
} from "./lifecycle";
import { createRecessSweepState, recessEndSweep } from "./recessSweep";
import { getCachedAuth, invalidateCachedAuth } from "./authCache";
import { canJoinClosedSession } from "./closedSessionAccess";
import { verifyClassroomDelegateGameToken } from "./classroomDelegateToken";
import {
  matchesClassroomBoardCapability,
  shouldEnforceRecessForSocket,
  verifyClassroomBoardToken
} from "./classroomBoardToken";
import {
  applyCanonicalDrawingSocketUpdate,
  clearCanonicalDrawingState,
  createCanonicalDrawingState,
  destroyCanonicalDrawingState,
  encodeFullCanonicalDrawingState,
  isCanonicalDrawingDirty,
  markCanonicalDrawingPersisted,
  markDrawingSyncDelayed,
  matchesPendingDrawingSync,
  snapshotCanonicalDrawingState,
  type CanonicalDrawingLiveState
} from "./canonicalDrawingState";
import { drawingLogContext, drawingSyncPhase } from "./drawingObservability";
import { RoomMembershipQueue } from "./roomMembershipQueue";
import { KeyedSingleFlight } from "./keyedSingleFlight";
import { createGameVoiceToken, GameVoiceConfigError } from "./gameVoiceToken";

const PORT = Number(process.env.PORT ?? 8080);
/** localhost vs 127.0.0.1 are different origins — allow both for local Vite */
const CORS_ORIGIN =
  process.env.CORS_ORIGIN ??
  "http://localhost:5173,http://127.0.0.1:5173";
const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "";
const MAX_LIVE_DELTA_BYTES = 8 * 1024 * 1024;

function isGameInspectorRole(role: unknown): role is "teacher" | "admin" {
  return role === "teacher" || role === "admin";
}

interface ClassroomDrawingPolicy {
  expiresAt: number;
  classroomId: string;
  allowWhiteboardDraw: boolean;
  whiteboardOverrides: Record<string, boolean>;
  delegateParticipantKeys: Record<string, boolean>;
  delegateIds: Record<string, boolean>;
  active: boolean;
}

const classroomDrawingPolicies = new Map<string, ClassroomDrawingPolicy>();
const classroomDrawingPolicyLoads = new Map<string, Promise<ClassroomDrawingPolicy>>();
const canonicalDrawingLiveStates = new Map<string, CanonicalDrawingLiveState>();
const roomMembership = new RoomMembershipQueue();
const canonicalDrawingPersistence = new KeyedSingleFlight();
const classroomDrawingViewports = new Map<string, { scrollX: number; scrollY: number; zoom: number }>();
const canonicalDrawingSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
let canonicalDrawingSyncSerial = 0;

function nextCanonicalDrawingSyncToken(socketId: string): string {
  canonicalDrawingSyncSerial += 1;
  return `${socketId}:${Date.now()}:${canonicalDrawingSyncSerial}`;
}

async function loadClassroomDrawingPolicy(
  roomCode: string,
  expectedClassroomId?: string,
  forceRefresh = false
): Promise<ClassroomDrawingPolicy> {
  if (!forceRefresh) {
    const cached = classroomDrawingPolicies.get(roomCode);
    if (cached && cached.expiresAt > Date.now() && (!expectedClassroomId || cached.classroomId === expectedClassroomId)) return cached;
    const pending = classroomDrawingPolicyLoads.get(roomCode);
    if (pending) return pending;
  }

  const load = (async () => {
    if (!supabaseAdmin) return { classroomId: "unknown", expiresAt: 0, allowWhiteboardDraw: false, whiteboardOverrides: {}, delegateParticipantKeys: {}, delegateIds: {}, active: false };
    const { data, error } = await supabaseAdmin
      .from("classroom_sessions")
      .select("id, settings, status")
      .eq("room_code", roomCode)
      .match(expectedClassroomId ? { id: expectedClassroomId } : {})
      .maybeSingle();
    if (error) throw error;
    const classroomId = String(data?.id ?? "unknown");
    const { data: permissionRows, error: permissionError } = data?.id
      ? await supabaseAdmin
          .from("classroom_whiteboard_permissions")
          .select("participant_key, allowed")
          .eq("classroom_id", data.id)
      : { data: [], error: null };
    if (permissionError) throw permissionError;
    const whiteboardOverrides = Object.fromEntries(
      (permissionRows ?? []).map((row) => [String(row.participant_key), row.allowed === true])
    );
    const { data: delegates, error: delegatesError } = data?.id
      ? await supabaseAdmin
          .from("classroom_host_delegates")
          .select("id, participant_key")
          .eq("classroom_id", data.id)
          .eq("is_active", true)
      : { data: [], error: null };
    if (delegatesError) throw delegatesError;
    const policy = {
      classroomId,
      expiresAt: Date.now() + 5000,
      active: data?.status === "active",
      allowWhiteboardDraw:
        data?.status === "active" &&
        (data.settings as { allowWhiteboardDraw?: unknown } | null)?.allowWhiteboardDraw === true,
      whiteboardOverrides
      ,delegateParticipantKeys: Object.fromEntries((delegates ?? []).flatMap((delegate) =>
        typeof delegate.participant_key === "string" && delegate.participant_key ? [[delegate.participant_key, true] as const] : []
      )),
      delegateIds: Object.fromEntries((delegates ?? []).map((delegate) => [String(delegate.id), true] as const))
    };
    classroomDrawingPolicies.set(roomCode, policy);
    return policy;
  })();
  classroomDrawingPolicyLoads.set(roomCode, load);
  try {
    return await load;
  } finally {
    classroomDrawingPolicyLoads.delete(roomCode);
  }
}

function exitIfInvalidSupabaseUrlForClient(): void {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return;
  const u = SUPABASE_URL.trim();
  if (!/^https?:\/\//i.test(u)) {
    process.stderr.write(
      "[game-server] SUPABASE_URL must include the scheme, e.g. https://YOUR_PROJECT.supabase.co\n" +
        `  Got: ${JSON.stringify(u)} (check apps/game-server/.env)\n`
    );
    process.exit(1);
  }
  try {
    new URL(u);
  } catch {
    process.stderr.write(
      "[game-server] SUPABASE_URL is not a valid URL. Fix apps/game-server/.env\n"
    );
    process.exit(1);
  }
}

exitIfInvalidSupabaseUrlForClient();

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(
  cors({
    origin: CORS_ORIGIN.split(",").map((s) => s.trim()),
    credentials: true
  })
);
app.use(express.json());

const httpLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false
});
app.use(httpLimiter);

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN.split(",").map((s) => s.trim()),
    credentials: true
  },
  maxHttpBufferSize: 1e7,
  perMessageDeflate: true
});

let logger: ReturnType<typeof initObservability>["logger"];
let stats: ReturnType<typeof initObservability>["stats"];

const supabaseAdmin =
  SUPABASE_URL && SUPABASE_SECRET_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
        auth: { persistSession: false, autoRefreshToken: false }
      })
    : null;

const observability = initObservability(app, io, {
  service: "game-server",
  supabaseAdmin,
  connectionCount: () => [...io.sockets.sockets.values()].filter(({data}) =>
    !data.classroomDrawing && !data.classroomBoardCapability && !data.classroomDelegate).length,
  listRooms: () =>
    listRooms().filter(room => !isClassroomDrawingRoom(room)).map((room) => ({
      sessionId: room.sessionId,
      gameType: room.gameKey,
      playerCount: connectedPlayers(room).length
    })),
});
logger = observability.logger;
stats = observability.stats;

interface DrawingPersistenceActor {
  correlationId?: string;
  userId?: string;
}

async function persistCanonicalDrawing(
  room: Room<unknown>,
  reason: string,
  actor: DrawingPersistenceActor = {},
  flushLatest = false
): Promise<void> {
  const state = canonicalDrawingLiveStates.get(room.sessionId);
  if (!state || !supabaseAdmin || !isCanonicalDrawingDirty(state)) return;

  const flight = canonicalDrawingPersistence.run(room.sessionId, async () => {
    if (!isCanonicalDrawingDirty(state)) return;
    const persistedRevision = state.revision;
    const seats = (room.state as { seats?: Record<string, string> } | null)?.seats;
    const snapshot = snapshotCanonicalDrawingState(state, seats);
    room.state = snapshot;
    try {
      await persistDrawingCheckpoint(supabaseAdmin, room.sessionId, snapshot);
      markCanonicalDrawingPersisted(state, persistedRevision);
      logger.info({
        correlationId: actor.correlationId,
        userId: actor.userId,
        sessionId: room.sessionId,
        protocol: "internal",
        message: "Canonical drawing checkpoint persisted",
        context: {
          ...drawingLogContext(room, "checkpoint_persist"),
          event: "DRAWING_CHECKPOINT_PERSISTED",
          status: "success",
          reason,
          revision: persistedRevision,
          newerRevisionPending: isCanonicalDrawingDirty(state)
        }
      });
    } catch (err) {
      logger.error({
        correlationId: actor.correlationId,
        userId: actor.userId,
        sessionId: room.sessionId,
        protocol: "internal",
        message: "Canonical drawing checkpoint persistence failed",
        context: {
          ...drawingLogContext(room, "checkpoint_persist"),
          event: "DRAWING_CHECKPOINT_PERSIST_FAILED",
          status: "failed",
          reason,
          revision: persistedRevision
        },
        err: logError(err)
      });
      throw err;
    }
  });
  await flight.promise;
  if (flushLatest && isCanonicalDrawingDirty(state)) {
    await persistCanonicalDrawing(room, reason, actor, true);
  }
}

const pendingCompletions = new CompletionQueue();
const DRAWING_CHECKPOINT_MS = 60_000;
setInterval(() => {
  if (!supabaseAdmin) return;
  for (const [sessionId, state] of canonicalDrawingLiveStates) {
    if (!isCanonicalDrawingDirty(state)) continue;
    const room = getRoom(sessionId);
    if (!room) continue;
    void persistCanonicalDrawing(room, "interval").catch(() => {});
  }
}, DRAWING_CHECKPOINT_MS);

app.get("/health", health);

app.get("/ready", (_req, res) => {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    res.status(503).json({ ok: false, reason: "missing_env" });
    return;
  }
  res.json({ ok: true });
});

let recessCache: {
  defaultWindows: RecessWindow[];
  settings: { grade: string; gender: "boy" | "girl"; override_enabled: boolean }[];
  exceptions: (ClassRecessException & { grade: string; gender: "boy" | "girl" })[];
  fetchedAt: number;
} = { defaultWindows: [], settings: [], exceptions: [], fetchedAt: 0 };

async function loadRecessScheduleData() {
  if (!supabaseAdmin) throw new Error("missing_supabase_admin");
  const now = Date.now();
  if (now - recessCache.fetchedAt < 30_000) {
    return recessCache;
  }
  const [defaults, settings, exceptions] = await Promise.all([
    supabaseAdmin.from("recess_schedules").select("day_of_week, start_time, end_time, is_active").eq("is_active", true),
    supabaseAdmin.from("class_recess_schedule_settings").select("grade, gender, override_enabled"),
    supabaseAdmin.from("class_recess_schedule_exceptions").select("grade, gender, day_of_week, start_time, end_time, mode, is_active").eq("is_active", true)
  ]);
  const error = defaults.error ?? settings.error ?? exceptions.error;
  if (error) {
    logger.error({ message: "recess schedule fetch failed", err: logError(error) });
    throw new Error("recess_schedules_unavailable");
  }
  recessCache = {
    defaultWindows: (defaults.data ?? []) as RecessWindow[],
    settings: (settings.data ?? []) as typeof recessCache.settings,
    exceptions: (exceptions.data ?? []) as typeof recessCache.exceptions,
    fetchedAt: now
  };
  return recessCache;
}

async function isProfileWithinRecess(profile: { grade: string | null; gender: "boy" | "girl" }): Promise<boolean> {
  if (!profile.grade) return false;
  const data = await loadRecessScheduleData();
  const setting = data.settings.find((row) => row.grade === profile.grade && row.gender === profile.gender);
  const classSchedule: ClassRecessSchedule | null = setting
    ? {
        overrideEnabled: setting.override_enabled,
        exceptions: data.exceptions.filter((row) => row.grade === profile.grade && row.gender === profile.gender)
      }
    : null;
  return isWithinPlaygroundRecess(new Date(), { defaultWindows: data.defaultWindows, classSchedule });
}

io.use(async (socket, next) => {
  try {
    const token =
      (socket.handshake.auth as { token?: string }).token ??
      socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!token) {
      next(new Error("UNAUTHORIZED"));
      return;
    }
    if (!supabaseAdmin) {
      next(new Error("SERVER_CONFIG"));
      return;
    }
    const classroomBoardCapability = token.startsWith("classroom-board:")
      ? verifyClassroomBoardToken(
          token.slice("classroom-board:".length),
          SUPABASE_SECRET_KEY
        )
      : null;
    if (token.startsWith("classroom-board:") && !classroomBoardCapability) {
      logger.warn({
        message: "Classroom board socket token rejected",
        context: { event: "CLASSROOM_BOARD_SOCKET_DENIED", code: "INVALID_CAPABILITY" }
      });
      next(new Error("UNAUTHORIZED"));
      return;
    }
    const classroomDelegate = token.startsWith("classroom-delegate:")
      ? verifyClassroomDelegateGameToken(
          token.slice("classroom-delegate:".length),
          SUPABASE_SECRET_KEY
        )
      : null;
    if (token.startsWith("classroom-delegate:") && !classroomDelegate) {
      logger.warn({
        message: "Classroom delegate socket token rejected",
        context: { event: "CLASSROOM_DELEGATE_SOCKET_DENIED" }
      });
      next(new Error("UNAUTHORIZED"));
      return;
    }

    let profile: {
      userId: string;
      role: string;
      gender: "boy" | "girl";
      grade: string | null;
      full_name: string;
      is_active: boolean;
    };
    if (classroomBoardCapability) {
      const { data: classroom, error: classroomError } = await supabaseAdmin
        .from("classroom_sessions")
        .select("id")
        .eq("id", classroomBoardCapability.classroomId)
        .eq("room_code", classroomBoardCapability.roomCode)
        .eq("status", "active")
        .maybeSingle();
      if (classroomError) throw classroomError;
      if (!classroom) {
        next(new Error("FORBIDDEN"));
        return;
      }
      profile = {
        userId: classroomBoardCapability.identity,
        role: classroomBoardCapability.role,
        gender: "boy" as const,
        grade: null,
        full_name: classroomBoardCapability.displayName,
        is_active: true
      };
      socket.data.classroomBoardCapability = classroomBoardCapability;
    } else if (classroomDelegate) {
      const { data: delegate, error: delegateError } = await supabaseAdmin
        .from("classroom_host_delegates")
        .select("id, classroom_id, display_name, is_active")
        .eq("id", classroomDelegate.delegateId)
        .eq("classroom_id", classroomDelegate.classroomId)
        .maybeSingle();
      if (delegateError) throw delegateError;
      const { data: classroom, error: classroomError } = await supabaseAdmin
        .from("classroom_sessions")
        .select("id")
        .eq("id", classroomDelegate.classroomId)
        .eq("room_code", classroomDelegate.roomCode)
        .eq("status", "active")
        .maybeSingle();
      if (classroomError) throw classroomError;
      if (!delegate?.is_active || !classroom) {
        next(new Error("FORBIDDEN"));
        return;
      }
      profile = {
        userId: classroomDelegate.identity,
        role: "classroom_delegate",
        gender: "boy" as const,
        grade: null,
        full_name: delegate.display_name,
        is_active: true
      };
      socket.data.classroomDelegate = classroomDelegate;
    } else {
      profile = await getCachedAuth(supabaseAdmin, token);
    }
    if (shouldEnforceRecessForSocket(profile.role, classroomBoardCapability)) {
      try {
        if (!await isProfileWithinRecess(profile)) {
          next(new Error("RECESS_DENIED"));
          return;
        }
      } catch (err) {
        logger.warn({
          message: "recess gate failed",
          err: logError(err)
        });
        next(new Error("RECESS_DENIED"));
        return;
      }
    }
    socket.data.userId = profile.userId;
    socket.data.displayName = profile.full_name;
    socket.data.role = profile.role;
    socket.data.gender = profile.gender;
    socket.data.grade = profile.grade;
    logSocketAuthenticated(logger, socket);
    next();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "FORBIDDEN") {
      next(new Error("FORBIDDEN"));
    } else {
      if (msg !== "UNAUTHORIZED") {
        logger.error({
          correlationId: socket.data.correlationId,
          protocol: "socket",
          message: "Socket authentication failed internally",
          context: { event: "SOCKET_AUTH_INTERNAL_FAILED", status: "failed" },
          err: logError(err)
        });
      }
      next(new Error("UNAUTHORIZED"));
    }
  }
});

function roomSnapshot(room: Room<unknown>) {
  const players = connectedPlayers(room);
  const roster = roomRoster(room);
  return {
    sessionId: room.sessionId,
    gameKey: room.gameKey,
    hostId: room.hostId,
    gameState: room.state,
    players,
    // Teacher observers remain connected for their existing sync and voice
    // behavior, but are intentionally invisible in the child-facing viewer
    // roster. Only children who overflowed player capacity are shown.
    spectators: Array.from(room.spectators.values()).filter((spectator) =>
      room.childSpectatorIds.has(spectator.userId)
    ),
    roster,
    missingPlayers: missingPlayers(room),
    paused: room.paused,
    idle: !room.chessAbsence && isRoomIdle(room),
    chessReturnMs: room.chessAbsence && !room.paused
      ? Math.max(0, room.chessAbsence.until - Date.now()) : undefined,
    canResume: room.paused && !isRoomIdle(room),
    rematchClosed: room.rematchClosed ?? null,
    rematch: room.rematch
      ? {
          id: room.rematch.id,
          deadline: room.rematch.deadline,
          error: room.rematch.error,
          requestedBy: room.rematch.requestedBy,
          accepted: Array.from(room.rematch.accepted),
          refused: Array.from(room.rematch.refused)
        }
      : null
  };
}

function emitSnapshot(room: Room<unknown>) {
  armChess(room);
  io.to(`session:${room.sessionId}`).emit("ROOM_SNAPSHOT", roomSnapshot(room));
}

function connectedPayload(room: Room<unknown>) {
  const players = connectedPlayers(room);
  return {
    connectedPlayerIds: players.map((p) => p.userId),
    connectedPlayerNames: players.map((p) => p.displayName)
  };
}

async function completeRoomRound(room: Room<unknown>, gameState: unknown, notify: () => void, stoppedBy?: string) {
  if (!supabaseAdmin) {
    notify();
    return true;
  }
  const db = supabaseAdmin;
  const { sessionId, round } = room;
  const completion = {
    supabase: db, sessionId, round, completionId: randomUUID(), stoppedBy,
    gameState, endedAt: new Date().toISOString(),
    ...(stoppedBy ? {} : connectedPayload(room))
  };
  let applied = false;
  pendingCompletions.stage(sessionId, async () => {
    applied = await persistTerminalGame(completion) === "applied";
    if (!applied) return;
    const live = getRoom(sessionId);
    if (!live || (live === room && live.round === round)) notify();
  });
  await pendingCompletions.flush(sessionId);
  return applied;
}

function armChess(room: Room<unknown>) {
  scheduleChess(room, () => {
    if (getRoom(room.sessionId) !== room) return;
    if (!finishExpiredChess(room)) armChess(room);
  });
}

function finishExpiredChess(room: Room<unknown>) {
  const absent = room.chessAbsence;
  const result = adjudicateChess(room);
  if (!result) return false;
  const { sessionId } = room;
  if (absent) room.rematchClosed = { reason: "left", userId: absent.userId };
  emitSnapshot(room);
  logger.info({ sessionId, protocol: "socket", message: "Chess deadline reached",
    context: { event: "CHESS_DEADLINE", reason: result.reason, interrupted: !!absent, ...result.timing } });
  const completion = completeRoomRound(room, room.state, () => {
    io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
      sessionId, kind: "GAME_ENDED", outcome: { kind: "won", winner: result.winner }
    });
    logger.info({ sessionId, protocol: "socket", message: "Chess deadline result committed",
      context: { event: "CHESS_DEADLINE_COMMITTED", reason: result.reason } });
  });
  observeBackgroundTask(logger, completion, "CHESS_DEADLINE_SAVE_FAILED", { sessionId });
  return true;
}

io.on("connection", (socket) => {
  const HOT_SOCKET_EVENTS = new Set(["LIVE_DELTA"]);
  const lastDrawingRejectionAt = new Map<string, number>();
  const shouldLogDrawingRejection = (code: string): boolean => {
    const now = Date.now();
    const previous = lastDrawingRejectionAt.get(code) ?? 0;
    if (now - previous < 10_000) return false;
    lastDrawingRejectionAt.set(code, now);
    return true;
  };
  installSocketExceptionGuard(logger, stats, socket, HOT_SOCKET_EVENTS);

  const userId = socket.data.userId as string;
  const displayName = socket.data.displayName as string;
  const gender = socket.data.gender as "boy" | "girl";

  function trackSocket(
    event: string,
    started: number,
    result: { ok?: boolean; error?: { code?: string } },
    sessionId?: string
  ) {
    logSocketEvent(logger, stats, "game-server", socket, event, {
      ok: result.ok !== false,
      code: result.error?.code,
      sessionId,
      durationMs: Date.now() - started
    });
  }

  function wrapAck<T>(
    event: string,
    started: number,
    sessionId: string | undefined,
    ack?: (r: T) => void
  ): ((r: T) => void) | undefined {
    if (!ack) return undefined;
    return (result: T) => {
      const outcome = result as { ok?: boolean; error?: { code?: string } };
      trackSocket(event, started, outcome, sessionId);
      ack(result);
    };
  }

  function isCurrentStaffObserver(): boolean {
    return isGameInspectorRole(socket.data.role) && socket.data.isSpectator === true;
  }

  async function hasConcurrentPlayerSocket(sessionId: string) {
    const connected = await io.in(`session:${sessionId}`).fetchSockets();
    return hasOtherRoomSocket(connected, socket.id, sessionId, userId, socket.data.isSpectator === true);
  }

  async function persistChildSpectators(room: Room<unknown>): Promise<void> {
    if (!supabaseAdmin) return;
    await persistChildSpectatorPresence({
      supabase: supabaseAdmin,
      sessionId: room.sessionId,
      userIds: Array.from(room.childSpectatorIds)
    });
  }

  function shouldSkipFullSnapshot(gameKey: string, intent: unknown): boolean {
    if (!intent || typeof intent !== "object") return false;
    const typed = intent as { type?: string; kind?: string };
    if (gameKey === "breakout" && typed.kind === "save-snapshot") return true;
    return false;
  }

  function estimateCanonicalPayloadBytes(value: Record<string, unknown>): number {
    const kinds = [
      typeof value.yjsUpdate === "string",
      typeof value.yjsAwareness === "string",
      Array.isArray(value.yjsAwarenessRemove),
      value.viewport !== null && typeof value.viewport === "object" && !Array.isArray(value.viewport)
    ].filter(Boolean).length;
    if (kinds !== 1) return Number.POSITIVE_INFINITY;
    if (typeof value.yjsUpdate === "string") return Buffer.byteLength(value.yjsUpdate, "utf8");
    if (typeof value.yjsAwareness === "string") {
      return Buffer.byteLength(value.yjsAwareness, "utf8") +
        (Array.isArray(value.yjsAwarenessClientIds) ? value.yjsAwarenessClientIds.length * 16 : 0);
    }
    if (Array.isArray(value.yjsAwarenessRemove)) return value.yjsAwarenessRemove.length * 16;
    return 128;
  }

  async function canClearDrawing(room: Room<unknown>): Promise<boolean> {
    const classroom = socket.data.classroomDrawing as
      | { sessionId: string; classroomId: string; roomCode: string; isHost: boolean; isStaffHost?: boolean }
      | undefined;
    if (room.gameKey !== "drawing") return false;
    if (room.drawingContext?.boardMode !== "classroom") return room.players.has(userId);
    if (!classroom || classroom.sessionId !== room.sessionId) return false;
    const policy = await loadClassroomDrawingPolicy(classroom.roomCode, classroom.classroomId, true);
    return policy.active && Boolean(classroom.isStaffHost || classroomDelegateAllowed(policy));
  }

  function classroomDelegateAllowed(policy: ClassroomDrawingPolicy): boolean {
    const participantKey = socket.data.classroomBoardCapability?.participantKey;
    if (participantKey && policy.delegateParticipantKeys[participantKey]) return true;
    const delegateId = userId.startsWith("delegate:") ? userId.slice("delegate:".length) : null;
    return Boolean(delegateId && policy.delegateIds[delegateId]);
  }

  function classroomDrawingAllowed(policy: ClassroomDrawingPolicy): boolean {
    const classroom = socket.data.classroomDrawing;
    if (!classroom || !policy.active || classroom.classroomId !== policy.classroomId) return false;
    if (classroom.isStaffHost || classroomDelegateAllowed(policy)) return true;
    const participantKey = socket.data.classroomBoardCapability?.participantKey;
    const override = participantKey ? policy.whiteboardOverrides[participantKey] : undefined;
    return typeof override === "boolean" ? override : policy.allowWhiteboardDraw;
  }

  async function canEditDrawing(room: Room<unknown>): Promise<boolean> {
    const classroom = socket.data.classroomDrawing as
      | { sessionId: string; classroomId: string; roomCode: string; isHost: boolean; isStaffHost?: boolean }
      | undefined;
    if (room.gameKey !== "drawing") return true;
    if (room.drawingContext?.boardMode !== "classroom") {
      return room.players.has(userId) && !isCurrentStaffObserver();
    }
    if (!classroom || classroom.sessionId !== room.sessionId) return false;
    try {
      const freshPolicy = await loadClassroomDrawingPolicy(classroom.roomCode, classroom.classroomId);
      return classroomDrawingAllowed(freshPolicy);
    } catch {
      return false;
    }
  }

  function isCanonicalDrawingRoom(room: Room<unknown>): boolean {
    // Every drawing room is server-owned. Classroom policy is an additional
    // authorization layer, not a different synchronization protocol.
    return room.gameKey === "drawing";
  }

  function liveCanonicalDrawingState(room: Room<unknown>): CanonicalDrawingLiveState {
    const existing = canonicalDrawingLiveStates.get(room.sessionId);
    if (existing) return existing;
    const created = createCanonicalDrawingState(room.state as any);
    canonicalDrawingLiveStates.set(room.sessionId, created);
    logger.info({
      correlationId: socket.data.correlationId,
      userId,
      sessionId: room.sessionId,
      protocol: "socket",
      message: "Canonical drawing state initialized",
      context: {
        ...drawingLogContext(room, "canonical_state_initialize"),
        event: "DRAWING_CANONICAL_STATE_INITIALIZED",
        source: (room.state as { canvas?: { elements?: unknown[] } } | null)?.canvas?.elements?.length ? "checkpoint" : "empty",
        revision: created.revision
      }
    });
    return created;
  }

  function serveCanonicalDrawing(room: Room<unknown>, reason: string): void {
    const syncToken = nextCanonicalDrawingSyncToken(socket.id);
    const operationId = `drawing-sync:${socket.id}:${Date.now()}`;
    const timerKey = `${socket.id}:${room.sessionId}`;
    const priorTimer = canonicalDrawingSyncTimers.get(timerKey);
    if (priorTimer) clearTimeout(priorTimer);
    socket.data.canonicalDrawingSync = {
      sessionId: room.sessionId,
      token: syncToken,
      acknowledged: false,
      revision: liveCanonicalDrawingState(room).revision,
      operationId,
      startedAt: Date.now(),
      attempts: (socket.data.canonicalDrawingSync?.attempts ?? 0) + 1,
      reason
    };
    socket.emit("DRAWING_SYNC", {
      sessionId: room.sessionId,
      yjsUpdate: encodeFullCanonicalDrawingState(liveCanonicalDrawingState(room)),
      syncToken,
      viewport: room.drawingContext?.boardMode === "classroom"
        ? classroomDrawingViewports.get(room.sessionId)
        : undefined
    });
    const timer = setTimeout(() => {
      const pending = socket.data.canonicalDrawingSync;
      if (!pending || !markDrawingSyncDelayed(pending, operationId)) return;
      const phase = drawingSyncPhase(reason);
      logger.warn({
        correlationId: socket.data.correlationId,
        userId,
        sessionId: room.sessionId,
        protocol: "socket",
        message: "Canonical drawing sync still awaiting acknowledgment",
        context: {
          ...drawingLogContext(room, phase),
          event: phase === "initial_sync" ? "DRAWING_INITIAL_SYNC_DELAYED" : "DRAWING_RECOVERY_SYNC_DELAYED",
          status: "pending",
          code: "SYNC_ACK_TIMEOUT",
          reason,
          attempts: pending.attempts,
          duration_ms: Date.now() - (pending.startedAt ?? Date.now())
        }
      });
    }, 15_000);
    timer.unref?.();
    canonicalDrawingSyncTimers.set(timerKey, timer);
  }

  function applyLiveCanonicalSnapshot(room: Room<unknown>): unknown {
    const state = liveCanonicalDrawingState(room);
    const seats = (room.state as { seats?: Record<string, string> } | null)?.seats;
    const snapshot = snapshotCanonicalDrawingState(state, seats);
    room.state = snapshot;
    return snapshot;
  }

  function resetForRematch(room: Room<unknown>, rematchPlayers = connectedPlayers(room)) {
    const orderedPlayers = playersForRematch(room, rematchPlayers);
    const seats = orderedPlayers.map((p) => ({
      userId: p.userId,
      displayName: p.displayName
    }));
    let tc: any = undefined;
    if (room.module.key === "chess" && room.state && typeof room.state === "object") {
      tc = (room.state as any).timeControl;
    }
    if (room.module.key === "chess" && tc) {
      room.state = (room.module as any).initialState(seats, tc);
    } else {
      room.state = room.module.initialState(seats);
    }
    room.players = new Map(orderedPlayers.map((p) => [p.userId, p]));
    room.roster = orderedPlayers;
    room.paused = false;
    room.rematch = undefined;
    room.rematchClosed = undefined;
  }

  async function settleRematch(room: Room<unknown>) {
    const vote = room.rematch;
    if (!vote || vote.starting || getRoom(room.sessionId) !== room) return;
    const connected = connectedPlayers(room).filter(p => vote.eligible.has(p.userId));
    const decision = resolveRematch({ eligible: [...vote.eligible], connected: connected.map(p => p.userId),
      grace: vote.grace, accepted: [...vote.accepted], refused: [...vote.refused], deadline: vote.deadline, now: Date.now(), minimum: room.minPlayers });
    if (decision.phase === 'waiting') return;
    if (decision.phase === 'cancelled') {
      const declined = [...vote.refused][0];
      const left = [...vote.eligible].find(id => !room.players.has(id));
      room.rematchClosed = { reason: declined ? 'declined' : left ? 'left' : 'timeout', userId: declined ?? left };
      room.rematch = undefined;
      io.to(`session:${room.sessionId}`).emit("ROOM_EVENT", { sessionId: room.sessionId, kind: "REMATCH_CANCELLED" });
      emitSnapshot(room);
      return;
    }
    const accepted = connected.filter(p => decision.players.includes(p.userId));
    vote.starting = true;
    vote.error = undefined;
    // Prepare on a copy; a failed write must preserve the finished round.
    const next = { ...room };
    resetForRematch(next, accepted);
    try {
      const persisted = supabaseAdmin && await persistGameRematch({
        supabase: supabaseAdmin, sessionId: room.sessionId,
        round: room.round, nextRoundId: room.round ? vote.id : undefined,
        gameState: next.state, playerIds: next.roster.map(p => p.userId),
        playerNames: next.roster.map(p => p.displayName), ...connectedPayload(next)
      });
      if (persisted) {
        next.round = persisted.native_round;
        next.state = persisted.game_state;
        next.roster = (persisted.player_ids as string[]).map((id, index) => ({
          userId: id, displayName: persisted.player_names[index] ?? "שחקן"
        }));
      }
      // A leave may have completed while the database write was in flight.
      next.players = new Map(next.roster.flatMap(({ userId }) => {
        const player = room.players.get(userId);
        return player ? [[userId, player]] : [];
      }));
      next.hostId = room.hostId;
      next.paused = next.players.size < next.minPlayers;
      Object.assign(room, next);
      if (room.paused && supabaseAdmin) await persistGamePaused({ supabase: supabaseAdmin, sessionId: room.sessionId, gameState: room.state, ...connectedPayload(room) });
      io.to(`session:${room.sessionId}`).emit("ROOM_EVENT", { sessionId: room.sessionId, kind: "REMATCH_STARTED" });
      emitSnapshot(room);
    } catch (error) {
      vote.starting = false;
      vote.error = "SAVE_FAILED";
      io.to(`session:${room.sessionId}`).emit("ROOM_EVENT", { sessionId: room.sessionId, kind: "REMATCH_FAILED" });
      logger.warn({ message: "Rematch persistence failed", sessionId: room.sessionId, err: logError(error) });
      emitSnapshot(room);
    }
  }

  const completedRoomError = { code: "SESSION_COMPLETED", message: "המשחק כבר הסתיים" };
  const savingResultError = { code: "SAVING_RESULT", message: "שומרים את התוצאה. אפשר לנסות שוב בעוד רגע" };

  function logChessClock(sessionId: string, transition: "manual_pause" | "auto_pause" | "resume", remainingMs?: number) {
    if (remainingMs === undefined) return;
    logger.info({
      sessionId, protocol: "socket", message: "Timed chess clock transition",
      context: { event: "CHESS_CLOCK", transition, remainingMs }
    });
  }

  async function resumeRoom(room: Room<unknown>): Promise<boolean> {
    if (supabaseAdmin && !isClassroomDrawingRoom(room)) {
      const resumed = await persistGameResumed({
        supabase: supabaseAdmin,
        sessionId: room.sessionId,
        ...connectedPayload(room)
      });
      if (!resumed) return false;
    }
    logChessClock(room.sessionId, "resume", restartChessClock(room));
    room.paused = false;
    io.to(`session:${room.sessionId}`).emit("ROOM_EVENT", {
      sessionId: room.sessionId,
      kind: "GAME_RESUMED"
    });
    return true;
  }

  socket.on(
    "VOICE_TOKEN",
    async (
      payload: { sessionId?: string },
      ack?: (result: {
        ok: boolean;
        token?: string;
        serverUrl?: string;
        error?: { code: string; message: string };
      }) => void
    ) => {
      const started = Date.now();
      const sessionId = payload?.sessionId;
      const reply = wrapAck("VOICE_TOKEN", started, sessionId, ack);
      const room = sessionId ? getRoom(sessionId) : undefined;
      const joinedSessionId = socket.data.sessionId as string | undefined;
      const isCurrentParticipant =
        room &&
        joinedSessionId === sessionId &&
        (room.players.has(userId) || room.spectators.has(userId));
      if (!sessionId || !room || !isCurrentParticipant) {
        reply?.({
          ok: false,
          error: { code: "NOT_IN_ROOM", message: "Join the game before connecting voice chat." }
        });
        return;
      }
      if (room.drawingContext?.boardMode === "classroom") {
        reply?.({
          ok: false,
          error: { code: "CLASSROOM_VOICE", message: "Classroom audio uses the classroom voice room." }
        });
        return;
      }
      try {
        const voice = await createGameVoiceToken({ sessionId, userId, displayName });
        logger.info({
          correlationId: socket.data.correlationId,
          userId,
          sessionId,
          protocol: "socket",
          message: "Game voice token issued",
          context: {
            event: "GAME_VOICE_TOKEN_ISSUED",
            livekitRoom: voice.livekitRoom,
            status: "success"
          }
        });
        reply?.({ ok: true, token: voice.token, serverUrl: voice.serverUrl });
      } catch (err) {
        const configError = err instanceof GameVoiceConfigError;
        logger.warn({
          correlationId: socket.data.correlationId,
          userId,
          sessionId,
          protocol: "socket",
          message: "Game voice token denied",
          context: {
            event: "GAME_VOICE_TOKEN_DENIED",
            reason: configError ? "server_config" : "token_generation_failed",
            status: "failed"
          }
        });
        reply?.({
          ok: false,
          error: {
            code: configError ? "SERVER_CONFIG" : "VOICE_TOKEN_FAILED",
            message: configError
              ? "Voice chat is not configured."
              : "Could not connect voice chat."
          }
        });
      }
    }
  );

  socket.on(
    "JOIN_ROOM",
    async (
      payload: {
        sessionId: string;
        invitationCode?: string;
        participationMode?: "player" | "observer";
      },
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId = payload?.sessionId;
      const reply = wrapAck("JOIN_ROOM", started, sessionId, ack);
      if (!sessionId) {
        reply?.({ ok: false, error: { code: "BAD_REQUEST", message: "sessionId required" } });
        return;
      }
      try {
        const prevSessionId = socket.data.sessionId as string | undefined;
        if (prevSessionId && prevSessionId !== sessionId) {
          await handleLeave(prevSessionId);
        }
        await roomMembership.run(sessionId, joinRoom);
      } catch (error) {
        logger.warn({ message: "Room join failed", sessionId, err: logError(error) });
        reply?.({ ok: false, error: { code: "JOIN_FAILED", message: "לא ניתן להצטרף כרגע. אפשר לנסות שוב" } });
      }

      async function joinRoom() {
        if (!socket.connected) return;
        if (!supabaseAdmin) {
          reply?.({ ok: false, error: { code: "SERVER_CONFIG", message: "Supabase not configured" } });
          return;
        }
        const columns = "id, game_id, classroom_id, gender, player_ids, player_names, host_id, status, game_state, is_open, invitation_code, peak_player_count, games ( game_url, min_players )";
        const scopedSession = <Fields extends string>(fields: Fields) => supabaseAdmin!
          .from("game_sessions").select(fields).eq("id", sessionId).maybeSingle();
        const result = await scopedSession(`native_round, game_pending_completions(round_id), ${columns}`);
        const { data: session, error } =
          ["42703", "PGRST200", "PGRST204"].includes(result.error?.code ?? "")
            ? await scopedSession(columns)
            : result;
        if (error || !session) {
          reply?.({ ok: false, error: { code: "NOT_FOUND", message: "Session not found" } });
          return;
        }
        const gameRow = (session as { games?: { game_url?: string; min_players?: number } | null })
          .games;
        const gameKey = gameRow?.game_url ?? "";
        const gameModule = getGameModule(gameKey);
        if (!gameModule) {
          reply?.({
            ok: false,
            error: { code: "GAME_UNSUPPORTED", message: `No module for game '${gameKey}'` }
          });
          return;
        }
        const role = socket.data.role as string;
        const requestedTeacherPlayer =
          role === "teacher" && payload?.participationMode === "player";
        if ((requestedTeacherPlayer || !isGameInspectorRole(role)) && session.gender && session.gender !== "all" && (session.gender as string) !== gender) {
          reply?.({
            ok: false,
            error: { code: "GENDER_MISMATCH", message: "Wrong gender partition" }
          });
          return;
        }
        const sess = session as { status?: string; game_state?: unknown };
        const existingRoom = getRoom(sessionId);
        const round = "native_round" in session && typeof session.native_round === "string"
          ? session.native_round : undefined;
        const playerIds = ((session.player_ids as string[]) ?? []).map(String);
        const playerNames = ((session.player_names as string[]) ?? []).map(String);
        const hostId = session.host_id ? String(session.host_id) : null;
        const isOpen = (session as { is_open?: boolean }).is_open !== false;
        const classroomId = session.classroom_id ? String(session.classroom_id) : null;
        const classroomRoomCode =
          gameKey === "drawing" && classroomId && String(session.invitation_code ?? "").startsWith("class-draw-")
            ? String(session.invitation_code).slice("class-draw-".length)
            : null;
        let drawingContext: DrawingRoomContext | undefined = gameKey === "drawing"
          ? { boardMode: "game" }
          : undefined;
        if (classroomRoomCode) {
          let policy: ClassroomDrawingPolicy = {
            expiresAt: 0,
            classroomId: "unknown",
            allowWhiteboardDraw: false,
            whiteboardOverrides: {},
            delegateParticipantKeys: {},
            delegateIds: {},
            active: false
          };
          try {
            policy = await loadClassroomDrawingPolicy(classroomRoomCode, classroomId ?? undefined);
          } catch (err) {
            logger.warn({
              message: "Classroom drawing policy load failed",
              sessionId,
              err: logError(err)
            });
          }
          const delegate = socket.data.classroomDelegate as
            | { roomCode: string; identity: string }
            | undefined;
          const boardCapability = socket.data.classroomBoardCapability;
          const hasMatchingBoardCapability = matchesClassroomBoardCapability(
            boardCapability,
            { classroomId: policy.classroomId, roomCode: classroomRoomCode },
            userId
          );
          if (!policy.active || (!hasMatchingBoardCapability && !delegate)) {
            reply?.({
              ok: false,
              error: { code: "CLASSROOM_ACCESS_REQUIRED", message: "נדרשת כניסה דרך הכיתה" }
            });
            return;
          }
          socket.data.classroomDrawing = {
            sessionId,
            classroomId: policy.classroomId,
            roomCode: classroomRoomCode,
            isHost:
              role === "teacher" ||
              role === "admin" ||
              hostId === userId ||
              (hasMatchingBoardCapability && boardCapability?.isHost === true && boardCapability?.role !== "classroom_delegate") ||
              (delegate?.roomCode === classroomRoomCode && delegate.identity === userId)
            ,isStaffHost:
              role === "teacher" ||
              role === "admin" ||
              hostId === userId ||
              (hasMatchingBoardCapability && boardCapability?.isHost === true && boardCapability?.role !== "classroom_delegate")
          };
          drawingContext = {
            boardMode: "classroom",
            classroomId: policy.classroomId,
            roomCode: classroomRoomCode
          };
          logger.info({
            correlationId: socket.data.correlationId,
            userId,
            sessionId,
            protocol: "socket",
            message: "Drawing board context resolved",
            context: {
              event: "DRAWING_BOARD_CONTEXT_RESOLVED",
              component: "drawing-board",
              boardMode: "classroom",
              classroomId: policy.classroomId,
              roomCode: classroomRoomCode,
              isHost: socket.data.classroomDrawing.isHost,
              allowWhiteboardDraw: policy.allowWhiteboardDraw,
              isDelegate: Boolean(socket.data.classroomDelegate)
            }
          });
        } else {
          if (socket.data.classroomBoardCapability) {
            reply?.({
              ok: false,
              error: { code: "CLASSROOM_SCOPE_MISMATCH", message: "Classroom capability cannot join a game" }
            });
            return;
          }
          socket.data.classroomDrawing = undefined;
          if (gameKey === "drawing") {
            logger.info({
              correlationId: socket.data.correlationId,
              userId,
              sessionId,
              protocol: "socket",
              message: "Drawing board context resolved",
              context: {
                event: "DRAWING_BOARD_CONTEXT_RESOLVED",
                component: "drawing-board",
                boardMode: "game"
              }
            });
          }
        }
        if (
          !isOpen &&
          (requestedTeacherPlayer || !isGameInspectorRole(role)) &&
          !playerIds.includes(userId) &&
          hostId !== userId
        ) {
          const invited = await canJoinClosedSession({
            supabase: supabaseAdmin,
            sessionId,
            userId,
            sessionInvitationCode: String(
              (session as { invitation_code?: string }).invitation_code ?? ""
            ),
            invitationCode: payload?.invitationCode
          });
          if (!invited) {
            reply?.({
              ok: false,
              error: {
                code: "SESSION_CLOSED",
                message: "החדר סגור — נדרשת הזמנה"
              }
            });
            return;
          }
        }
        if (sess.status === "paused" && !playerIds.includes(userId) && !classroomRoomCode) {
          reply?.({
            ok: false,
            error: {
              code: "NOT_IN_ROSTER",
              message: "רק שחקני המשחק המקורי יכולים להמשיך משחק מושהה"
            }
          });
          return;
        }
        // A restarted service can see a committed outbox entry before the sweep.
        type PendingRound = { round_id: string | null };
        const related = "game_pending_completions" in session
          ? session.game_pending_completions as PendingRound | PendingRound[] | null : null;
        const queued = Array.isArray(related) ? related[0] : related;
        if (!existingRoom && (pendingCompletions.has(sessionId) || (queued && (!queued.round_id || queued.round_id === round)))) {
          reply?.({ ok: false, error: savingResultError });
          return;
        }
        if (sess.status === "completed" || (existingRoom?.gameKey === "chess" &&
            (finishExpiredChess(existingRoom) || existingRoom.module.isTerminal(existingRoom.state)))) {
          reply?.({
            ok: false,
            error: {
              code: "SESSION_COMPLETED",
              message: "המשחק כבר הסתיים"
            }
          });
          return;
        }
        if (!socket.connected) return;
        const resumedState =
          sess.game_state != null && (sess.status === "paused" || gameKey === "drawing")
            ? sess.game_state
            : undefined;
        const room = getOrCreateRoom(sessionId, {
          gameId: session.game_id as string,
          round,
          gameKey,
          drawingContext,
          module: gameModule,
          gender: (session.gender as "boy" | "girl" | "all") || gender,
          hostId,
          minPlayers: gameRow?.min_players ?? gameModule.minPlayers,
          roster: playerIds.map((id, i) => ({
            userId: id,
            displayName: playerNames[i] ?? "שחקן"
          })),
          paused: sess.status === "paused",
          peakPlayerCount: (session as any).peak_player_count ?? 0,
          resumedState
        });
        if (!existingRoom) {
          stats.onRoomCreated(sessionId, gameKey);
        }
        // Staff inspection stays seatless. A teacher may explicitly request a
        // real player seat from the playground, while classroom drawing keeps
        // its established teacher-authority path.
        const staffShouldObserve =
          isGameInspectorRole(role) && (!requestedTeacherPlayer || Boolean(classroomRoomCode));
        if (staffShouldObserve) {
          attachSpectator(room, userId, displayName);
          socket.data.sessionId = sessionId;
          socket.data.isSpectator = true;
          await socket.join(`session:${sessionId}`);
          if (gameKey === "drawing") {
            serveCanonicalDrawing(room, "teacher-spectator-join");
          }
          emitSnapshot(room);
          const spectateAck = wrapAck("SPECTATE", started, sessionId, ack);
          spectateAck?.({ ok: true, spectator: true });
          return;
        }
        const returning = room.chessAbsence?.userId === userId ? room.chessAbsence : undefined;
        const wasActiveBeforeJoin = room.hasBeenActive;
        const playerCountBeforeJoin = room.players.size;
        const alreadySeated = room.players.has(userId);
        const alreadyRostered = room.roster.some((player) => player.userId === userId);
        const previousHostId = room.hostId;
        const assigned = assignPlayer(room, userId, displayName, {
          isTeacher: requestedTeacherPlayer
        });
        if ("error" in assigned) {
          if (assigned.error.code === "ROOM_FULL" && requestedTeacherPlayer) {
            attachSpectator(room, userId, displayName);
            socket.data.sessionId = sessionId;
            socket.data.isSpectator = true;
            await socket.join(`session:${sessionId}`);
            if (gameKey === "drawing") {
              serveCanonicalDrawing(room, "teacher-spectator-join");
            }
            emitSnapshot(room);
            reply?.({ ok: true, spectator: true, fallbackReason: "ROOM_FULL" });
            return;
          }
          // Children who overflow an otherwise joinable shared game retain the
          // established child-spectator path. Other failures remain rejections.
          if (assigned.error.code === "ROOM_FULL" && role === "kid") {
            attachSpectator(room, userId, displayName, { childSpectator: true });
            socket.data.sessionId = sessionId;
            socket.data.isSpectator = true;
            try {
              await persistChildSpectators(room);
            } catch (error) {
              removeSpectatorFromRoom(sessionId, userId);
              socket.data.sessionId = undefined;
              socket.data.isSpectator = false;
              reply?.({
                ok: false,
                error: {
                  code: "PERSIST_FAILED",
                  message: error instanceof Error ? error.message : "לא ניתן לחבר צופה לצ׳אט"
                }
              });
              return;
            }
            await socket.join(`session:${sessionId}`);
            if (gameKey === "drawing") {
              serveCanonicalDrawing(room, "child-spectator-join");
            }
            emitSnapshot(room);
            reply?.({ ok: true, spectator: true });
            return;
          }
          reply?.({ ok: false, error: assigned.error });
          return;
        }
        const returnTiming = returning && chessTiming(room, userId);
        if (returning) {
          room.chessAbsence = undefined;
          armChess(room);
        }
        if (room.paused && classroomRoomCode) {
          await resumeRoom(room);
        }
        socket.data.isSpectator = false;
        socket.data.sessionId = sessionId;
        await socket.join(`session:${sessionId}`);
        try {
          if (!isClassroomDrawingRoom(room)) await persistPlayerJoin({
            supabase: supabaseAdmin,
            sessionId,
            userId,
            displayName,
            ...connectedPayload(room),
            roomStatusIsIdle: isRoomIdle(room),
            peakPlayerCount: room.peakPlayerCount
          });
        } catch (error) {
          if (!alreadySeated) {
            removePlayerFromRoom(sessionId, userId);
            room.hostId = previousHostId;
            if (returning && !room.module.isTerminal(room.state)) {
              room.chessAbsence = returning;
              armChess(room);
            }
            if (!alreadyRostered) room.roster = room.roster.filter((player) => player.userId !== userId);
          }
          if (!wasActiveBeforeJoin) {
            room.hasBeenActive = false;
            room.state = room.module.initialState(connectedPlayers(room));
          }
          await socket.leave(`session:${sessionId}`);
          socket.data.sessionId = undefined;
          emitSnapshot(room);
          const conflict = String((error as { message?: string })?.message).includes("PLAYER_IN_ANOTHER_GAME");
          reply?.({ ok: false, error: { code: conflict ? "PLAYER_IN_ANOTHER_GAME" : "PERSIST_FAILED", message: conflict ? "יש לצאת מהמשחק הנוכחי לפני הכניסה למשחק אחר" : "לא ניתן להצטרף כרגע. אפשר לנסות שוב" } });
          return;
        }
        if (returning) logger.info({ sessionId, protocol: "socket", message: "Chess player returned",
          context: { event: "CHESS_RETURNED", ...returnTiming } });
        if (room.paused && missingPlayers(room).length === 0 && !(await resumeRoom(room))) {
          await leaveRoom(sessionId);
          reply?.({ ok: false, error: completedRoomError });
          return;
        }
        if (socket.connected && gameKey === "drawing") {
          serveCanonicalDrawing(room, "join");
        }
        io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
          sessionId,
          kind: "PLAYER_JOINED",
          player: assigned.player
        });
        if (
          isOpen &&
          playerCountBeforeJoin < room.module.maxPlayers &&
          room.players.size === room.module.maxPlayers
        ) {
          const peers = await io.in(`session:${sessionId}`).fetchSockets();
          for (const peer of peers) {
            if (peer.data.userId === room.hostId) {
              peer.emit("ROOM_EVENT", { sessionId, kind: "ROOM_FULL" });
            }
          }
        }
        emitSnapshot(room);
        reply?.({ ok: true, player: assigned.player });
      }
    }
  );

  socket.on(
    "DRAWING_SYNC_ACK",
    (payload: { sessionId?: string; syncToken?: string }) => {
      const sessionId = payload?.sessionId;
      const room = sessionId ? getRoom(sessionId) : undefined;
      const sync = socket.data.canonicalDrawingSync;
      if (
        !room ||
        !isCanonicalDrawingRoom(room) ||
        !matchesPendingDrawingSync(sync, sessionId, payload?.syncToken)
      ) {
        return;
      }
      sync.acknowledged = true;
      const timerKey = `${socket.id}:${sessionId}`;
      const timer = canonicalDrawingSyncTimers.get(timerKey);
      if (timer) clearTimeout(timer);
      canonicalDrawingSyncTimers.delete(timerKey);
      // Deltas can arrive while a browser is mounting the board and before it
      // has registered its LIVE_DELTA listener. Acknowledge only the exact
      // revision it bound; otherwise provide a fresh canonical replacement.
      // This makes a reload converge even while another player is drawing.
      if (liveCanonicalDrawingState(room).revision !== sync.revision) {
        serveCanonicalDrawing(room, "changed-during-initial-sync");
        return;
      }
      logger.info({
        correlationId: socket.data.correlationId,
        userId,
        sessionId,
        protocol: "socket",
        message: "Canonical drawing sync completed",
        context: {
          ...drawingLogContext(room, drawingSyncPhase(sync.reason)),
          event: drawingSyncPhase(sync.reason) === "initial_sync" ? "DRAWING_INITIAL_SYNC_COMPLETED" : "DRAWING_RECOVERY_SYNC_COMPLETED",
          status: "success",
          reason: sync.reason,
          delayed: Boolean(sync.delayReported),
          attempts: sync.attempts,
          duration_ms: Date.now() - (sync.startedAt ?? Date.now())
        }
      });
    }
  );

  socket.on(
    "LIVE_DELTA",
    async (payload: { sessionId?: string; delta?: unknown }) => {
      const sessionId = payload?.sessionId;
      const delta = payload?.delta;
      const boundSessionId = socket.data.sessionId as string | undefined;
      if (!sessionId || delta === undefined) return;
      if (!boundSessionId || boundSessionId !== sessionId) return;
      const room = getRoom(sessionId);
      if (!room) return;
      if (socket.data.isSpectator === true && !isGameInspectorRole(socket.data.role)) return;
      // Authorized classroom teachers and delegates may intentionally be
      // attached as spectators so they do not consume a drawing-game seat.
      // The classroom policy below remains the authority for their edits.
      if (!room.players.has(userId) && !isCanonicalDrawingRoom(room)) return;

      if (isCanonicalDrawingRoom(room)) {
        const typed = typeof delta === "object" && delta !== null ? delta as Record<string, unknown> : null;
        if (!typed) return;
        if (estimateCanonicalPayloadBytes(typed) > MAX_LIVE_DELTA_BYTES) {
          if (shouldLogDrawingRejection("PAYLOAD_TOO_LARGE")) {
            logger.warn({
              correlationId: socket.data.correlationId,
              userId,
              sessionId,
              protocol: "socket",
              message: "Canonical drawing update rejected for payload size",
              context: {
                ...drawingLogContext(room, "apply_delta"),
                event: "DRAWING_UPDATE_REJECTED",
                status: "failed",
                code: "PAYLOAD_TOO_LARGE"
              }
            });
          }
          socket.emit("LIVE_DELTA_REJECTED", {
            sessionId,
            code: "PAYLOAD_TOO_LARGE"
          });
          serveCanonicalDrawing(room, "payload-too-large");
          return;
        }

        const yjsUpdate = typed.yjsUpdate;
        const yjsAwareness = typed.yjsAwareness;
        const yjsAwarenessRemove = typed.yjsAwarenessRemove;
        const viewport = typed.viewport;
        if (viewport && typeof viewport === "object" && !Array.isArray(viewport)) {
          if (room.drawingContext?.boardMode !== "classroom") return;
          if (!(await canClearDrawing(room))) {
            if (shouldLogDrawingRejection("WHITEBOARD_HOST_REQUIRED")) {
              logger.warn({
                correlationId: socket.data.correlationId,
                userId,
                sessionId,
                protocol: "socket",
                message: "Classroom drawing viewport update denied",
                context: {
                  ...drawingLogContext(room, "viewport_update"),
                  event: "DRAWING_VIEWPORT_REJECTED",
                  status: "failed",
                  code: "WHITEBOARD_HOST_REQUIRED"
                }
              });
            }
            return;
          }
          const candidate = viewport as Record<string, unknown>;
          const scrollX = Number(candidate.scrollX);
          const scrollY = Number(candidate.scrollY);
          const zoom = Number(candidate.zoom);
          if (
            !Number.isFinite(scrollX) || Math.abs(scrollX) > 10_000_000 ||
            !Number.isFinite(scrollY) || Math.abs(scrollY) > 10_000_000 ||
            !Number.isFinite(zoom) || zoom < 0.01 || zoom > 30
          ) {
            if (shouldLogDrawingRejection("INVALID_VIEWPORT")) {
              logger.warn({
                correlationId: socket.data.correlationId,
                userId,
                sessionId,
                protocol: "socket",
                message: "Classroom drawing viewport rejected",
                context: {
                  ...drawingLogContext(room, "viewport_update"),
                  event: "DRAWING_VIEWPORT_REJECTED",
                  status: "failed",
                  code: "INVALID_VIEWPORT"
                }
              });
            }
            return;
          }
          const nextViewport = { scrollX, scrollY, zoom };
          classroomDrawingViewports.set(room.sessionId, nextViewport);
          socket.to(`session:${room.sessionId}`).emit("LIVE_DELTA", {
            from: userId,
            delta: { viewport: nextViewport }
          });
          return;
        }
        if (Array.isArray(yjsAwarenessRemove)) {
          // A clear/recovery gives every socket a new document and token.
          // Do not let teardown or initialization awareness from the old/new
          // browser document leak into the canonical room before that exact
          // document has been bound and acknowledged.
          if (!socket.data.canonicalDrawingSync?.acknowledged) return;
          const knownClientIds = socket.data.canonicalDrawingAwarenessClientIds as number[] | undefined;
          const removedClientIds = yjsAwarenessRemove.filter(
            (clientId): clientId is number =>
              Number.isSafeInteger(clientId) && knownClientIds?.includes(clientId) === true
          );
          if (removedClientIds.length > 0) {
            socket.data.canonicalDrawingAwarenessClientIds = knownClientIds?.filter(
              (clientId) => !removedClientIds.includes(clientId)
            );
            socket.to(`session:${room.sessionId}`).emit("LIVE_DELTA", {
              from: userId,
              delta: { yjsAwarenessRemove: removedClientIds }
            });
          }
          return;
        }
        if (typeof yjsUpdate !== "string" && typeof yjsAwareness !== "string") {
          return;
        }
        if (typeof yjsAwareness === "string" && !socket.data.canonicalDrawingSync?.acknowledged) {
          return;
        }
        if (typeof yjsAwareness === "string" && !(await canEditDrawing(room))) {
          socket.emit("LIVE_DELTA_REJECTED", { sessionId, code: "WHITEBOARD_EDIT_FORBIDDEN" });
          return;
        }

        if (typeof yjsUpdate === "string") {
          if (!(await canEditDrawing(room))) {
            if (shouldLogDrawingRejection("WHITEBOARD_EDIT_FORBIDDEN")) {
              logger.warn({
                correlationId: socket.data.correlationId,
                userId,
                sessionId,
                protocol: "socket",
                message: "Canonical drawing update rejected",
                context: {
                  ...drawingLogContext(room, "apply_delta"),
                  event: "DRAWING_UPDATE_REJECTED",
                  status: "failed",
                  code: "WHITEBOARD_EDIT_FORBIDDEN"
                }
              });
            }
            socket.emit("LIVE_DELTA_REJECTED", {
              sessionId,
              code: "WHITEBOARD_EDIT_FORBIDDEN"
            });
            serveCanonicalDrawing(room, "permission-rejected");
            return;
          }

          const liveState = liveCanonicalDrawingState(room);
          const validationStarted = Date.now();
          const result = applyCanonicalDrawingSocketUpdate(
            liveState,
            socket.data.canonicalDrawingSync,
            sessionId,
            yjsUpdate
          );
          const validationDurationMs = Date.now() - validationStarted;
          if (validationDurationMs >= 25 && shouldLogDrawingRejection("SLOW_VALIDATION")) {
            logger.warn({
              correlationId: socket.data.correlationId,
              userId,
              sessionId,
              protocol: "socket",
              message: "Canonical drawing validation was slow",
              context: {
                ...drawingLogContext(room, "apply_delta"),
                event: "DRAWING_VALIDATION_SLOW",
                status: result.ok ? "success" : "failed",
                duration_ms: validationDurationMs,
                update_bytes: Buffer.byteLength(yjsUpdate, "utf8"),
                revision: liveState.revision
              }
            });
          }
          if (!result.ok) {
            if (result.code === "SYNC_NOT_ACKNOWLEDGED") {
              if (shouldLogDrawingRejection("SYNC_NOT_ACKNOWLEDGED")) {
                logger.warn({
                  correlationId: socket.data.correlationId,
                  userId,
                  sessionId,
                  protocol: "socket",
                  message: "Ignored drawing update before canonical sync acknowledgement",
                  context: {
                    ...drawingLogContext(room, "apply_delta"),
                    event: "DRAWING_UPDATE_REJECTED",
                    status: "failed",
                    code: "SYNC_NOT_ACKNOWLEDGED"
                  }
                });
              }
              serveCanonicalDrawing(room, "update-before-sync");
              return;
            }
            if (shouldLogDrawingRejection(result.code)) {
              logger.warn({
                correlationId: socket.data.correlationId,
                userId,
                sessionId,
                protocol: "socket",
                message: "Canonical drawing Yjs update rejected",
                context: {
                  ...drawingLogContext(room, "apply_delta"),
                  event: "DRAWING_UPDATE_REJECTED",
                  status: "failed",
                  code: result.code
                }
              });
            }
            serveCanonicalDrawing(room, "invalid-update");
            return;
          }
          socket.to(`session:${room.sessionId}`).emit("LIVE_DELTA", {
            from: userId,
            delta: { yjsUpdate }
          });
          return;
        }

        const awarenessClientIds = Array.isArray(typed.yjsAwarenessClientIds)
          ? typed.yjsAwarenessClientIds.filter((clientId): clientId is number => Number.isSafeInteger(clientId))
          : [];
        socket.data.canonicalDrawingAwarenessClientIds = awarenessClientIds;
        socket.to(`session:${room.sessionId}`).emit("LIVE_DELTA", {
          from: userId,
          delta: { yjsAwareness }
        });
        return;
      }

    }
  );

  socket.on(
    "CLASSROOM_WHITEBOARD_POLICY_REFRESH",
    async (payload: { sessionId?: string }, reply?: (result: { ok: boolean; error?: string }) => void) => {
      const started = Date.now();
      const sessionId = payload?.sessionId;
      const classroom = socket.data.classroomDrawing as
        | { sessionId: string; classroomId: string; roomCode: string; isHost: boolean }
        | undefined;
      if (
        !sessionId ||
        socket.data.sessionId !== sessionId ||
        !classroom ||
        classroom.sessionId !== sessionId
      ) {
        reply?.({ ok: false, error: "CLASSROOM_ACCESS_REQUIRED" });
        return;
      }
      try {
        const previousPolicy = classroomDrawingPolicies.get(classroom.roomCode);
        const policy = await loadClassroomDrawingPolicy(classroom.roomCode, classroom.classroomId, true);
        const recipients = await io.in(`session:${sessionId}`).fetchSockets();
        for (const recipient of recipients) {
          const recipientClassroom = recipient.data.classroomDrawing;
          if (!recipientClassroom || recipientClassroom.sessionId !== sessionId) continue;
          const recipientCapability = recipient.data.classroomBoardCapability;
          const recipientKey = recipientCapability?.participantKey;
          const recipientDelegateId = recipient.data.userId?.startsWith("delegate:")
            ? recipient.data.userId.slice("delegate:".length)
            : null;
          const allowed = policy.active && (recipientClassroom.isStaffHost === true ||
            Boolean(recipientKey && policy.delegateParticipantKeys[recipientKey]) ||
            Boolean(recipientDelegateId && policy.delegateIds[recipientDelegateId]) ||
            (typeof (recipientKey ? policy.whiteboardOverrides[recipientKey] : undefined) === "boolean"
              ? policy.whiteboardOverrides[recipientKey!]
              : policy.allowWhiteboardDraw));
          const previouslyAllowed = previousPolicy
            ? recipientClassroom.isStaffHost === true ||
              Boolean(recipientKey && previousPolicy.delegateParticipantKeys[recipientKey]) ||
              Boolean(recipientDelegateId && previousPolicy.delegateIds[recipientDelegateId]) ||
              (typeof (recipientKey ? previousPolicy.whiteboardOverrides[recipientKey] : undefined) === "boolean"
                ? previousPolicy.whiteboardOverrides[recipientKey!]
                : previousPolicy.allowWhiteboardDraw)
            : allowed;
          recipient.emit("CLASSROOM_WHITEBOARD_PERMISSION", { sessionId, allowed });
          if (previouslyAllowed && !allowed) {
            const awarenessClientIds = recipient.data.canonicalDrawingAwarenessClientIds as number[] | undefined;
            if (awarenessClientIds?.length) {
              io.to(`session:${sessionId}`).except(recipient.id).emit("LIVE_DELTA", {
                from: recipient.data.userId,
                delta: { yjsAwarenessRemove: awarenessClientIds }
              });
            }
            recipient.data.canonicalDrawingAwarenessClientIds = undefined;
            const room = getRoom(sessionId);
            if (room) {
              const syncToken = nextCanonicalDrawingSyncToken(recipient.id);
              recipient.data.canonicalDrawingSync = {
                sessionId,
                token: syncToken,
                acknowledged: false,
                revision: liveCanonicalDrawingState(room).revision,
                operationId: `drawing-sync:${recipient.id}:${Date.now()}`,
                startedAt: Date.now(),
                attempts: 1,
                reason: "permission-revoked"
              };
              recipient.emit("DRAWING_SYNC", {
                sessionId,
                yjsUpdate: encodeFullCanonicalDrawingState(liveCanonicalDrawingState(room)),
                syncToken,
                viewport: classroomDrawingViewports.get(sessionId)
              });
            }
          }
        }
        logSocketEvent(logger, stats, "game-server", socket, "CLASSROOM_WHITEBOARD_POLICY_REFRESH", {
          ok: true,
          sessionId,
          durationMs: Date.now() - started
        });
        reply?.({ ok: true });
      } catch (err) {
        logger.warn({
          correlationId: socket.data.correlationId,
          userId,
          sessionId,
          protocol: "socket",
          message: "Classroom whiteboard permission refresh failed",
          err: logError(err),
          context: { event: "CLASSROOM_WHITEBOARD_PERMISSION_REFRESH_FAILED", status: "failed" }
        });
        logSocketEvent(logger, stats, "game-server", socket, "CLASSROOM_WHITEBOARD_POLICY_REFRESH", {
          ok: false,
          code: "POLICY_REFRESH_FAILED",
          sessionId,
          durationMs: Date.now() - started
        });
        reply?.({ ok: false, error: "POLICY_REFRESH_FAILED" });
      }
    }
  );

  socket.on(
    "INTENT_GAME",
    async (
      payload: { sessionId?: string; intent?: unknown },
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId = payload?.sessionId;
      const reply = wrapAck("INTENT", started, sessionId, ack);
      if (!sessionId || payload?.intent === undefined) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId and intent required" }
        });
        return;
      }
      const boundSessionId = socket.data.sessionId as string | undefined;
      if (!boundSessionId || boundSessionId !== sessionId) {
        reply?.({
          ok: false,
          error: { code: "NOT_IN_ROOM", message: "לא בחדר הפעיל" }
        });
        return;
      }
      const room = getRoom(sessionId);
      if (!room) {
        reply?.({ ok: false, error: { code: "NOT_FOUND", message: "Room not loaded" } });
        return;
      }
      if (pendingCompletions.has(sessionId)) {
        reply?.({ ok: false, error: savingResultError });
        return;
      }
      // Child overflow viewers never get a gameplay path. Keep teacher
      // observers out of this guard: classroom drawing has its own existing
      // teacher/delegate authorization in canEditDrawing().
      if (socket.data.isSpectator === true && !isGameInspectorRole(socket.data.role)) {
        reply?.({
          ok: false,
          error: { code: "READ_ONLY", message: "צופים לא יכולים לבצע מהלכים" }
        });
        return;
      }
      if (room.paused) {
        reply?.({
          ok: false,
          error: { code: "GAME_PAUSED", message: "המשחק מושהה" }
        });
        return;
      }
      if (isCurrentStaffObserver() && room.gameKey !== "drawing") {
        reply?.({
          ok: false,
          error: { code: "READ_ONLY", message: "Observers cannot send moves" }
        });
        return;
      }
      const drawingIntent = payload.intent as { type?: string };
      if (isCanonicalDrawingRoom(room)) {
        if (!(await canEditDrawing(room))) {
          reply?.({ ok: false, error: { code: "READ_ONLY", message: "Observers cannot change the board" } });
          return;
        }
        if (drawingIntent.type === "CLEAR_CANVAS") {
          if (!(await canClearDrawing(room))) {
            reply?.({ ok: false, error: { code: "UNAUTHORIZED", message: "Only a classroom host can clear the board" } });
            return;
          }
          const liveState = liveCanonicalDrawingState(room);
          clearCanonicalDrawingState(liveState);
          const snapshot = applyLiveCanonicalSnapshot(room);
          const recipients = await io.in(`session:${sessionId}`).fetchSockets();
          const yjsUpdate = encodeFullCanonicalDrawingState(liveState);
          const awarenessClientIds = [...new Set(recipients.flatMap((recipient) =>
            (recipient.data.canonicalDrawingAwarenessClientIds as number[] | undefined) ?? []
          ))];
          for (const recipient of recipients) {
            // Awareness is scoped to the replaced browser documents. Remove
            // every old cursor before installing the clear document so no
            // phantom pointer remains on a peer.
            if (awarenessClientIds.length > 0) {
              recipient.emit("LIVE_DELTA", {
                from: userId,
                delta: { yjsAwarenessRemove: awarenessClientIds }
              });
            }
            recipient.data.canonicalDrawingAwarenessClientIds = undefined;
            const syncToken = nextCanonicalDrawingSyncToken(recipient.id);
            const operationId = `drawing-sync:${recipient.id}:${Date.now()}`;
            const timerKey = `${recipient.id}:${sessionId}`;
            const priorTimer = canonicalDrawingSyncTimers.get(timerKey);
            if (priorTimer) clearTimeout(priorTimer);
            recipient.data.canonicalDrawingSync = {
              sessionId,
              token: syncToken,
              acknowledged: false,
              revision: liveState.revision,
              operationId,
              startedAt: Date.now(),
              attempts: 1,
              reason: "clear"
            };
            recipient.emit("DRAWING_SYNC", { sessionId, yjsUpdate, syncToken });
            const timer = setTimeout(() => {
              const pending = recipient.data.canonicalDrawingSync;
              if (!pending || !markDrawingSyncDelayed(pending, operationId)) return;
              logger.warn({
                correlationId: recipient.data.correlationId,
                userId: recipient.data.userId,
                sessionId,
                protocol: "socket",
                message: "Canonical drawing recovery sync still awaiting acknowledgment",
                context: {
                  ...drawingLogContext(room, "recovery_sync"),
                  event: "DRAWING_RECOVERY_SYNC_DELAYED",
                  status: "pending",
                  code: "SYNC_ACK_TIMEOUT",
                  reason: "clear",
                  attempts: 1,
                  duration_ms: 15_000
                }
              });
            }, 15_000);
            timer.unref?.();
            canonicalDrawingSyncTimers.set(timerKey, timer);
          }
          await persistCanonicalDrawing(
            room,
            "clear",
            { correlationId: socket.data.correlationId, userId },
            true
          );
          logger.info({
            correlationId: socket.data.correlationId,
            userId,
            sessionId,
            protocol: "socket",
            message: "Canonical drawing board cleared",
            context: {
              ...drawingLogContext(room, "clear"),
              event: "DRAWING_BOARD_CLEARED",
              status: "success",
              revision: liveState.revision,
              clearRevision: liveState.clearRevision
            }
          });
          reply?.({ ok: true, gameState: snapshot });
          return;
        }
      }
      if (room.gameKey === "chess" && (finishExpiredChess(room) || room.module.isTerminal(room.state))) {
        reply?.({ ok: false, error: completedRoomError });
        return;
      }
      const res = applyIntent(room, userId, payload.intent);
      if (!res.ok) {
        reply?.({ ok: false, error: res.error });
        return;
      }
      if (res.outcome && room.chessAbsence) {
        room.rematchClosed = { reason: "left", userId: room.chessAbsence.userId };
        room.chessAbsence = undefined;
      }
      const skipSnapshot = shouldSkipFullSnapshot(room.gameKey, payload.intent);
      if (!skipSnapshot) {
        emitSnapshot(room);
      }
      if (res.outcome) {
        const notifyEnded = () => io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
          sessionId, kind: "GAME_ENDED", outcome: res.outcome
        });
        try {
          if (!(await completeRoomRound(room, res.state, notifyEnded))) {
            reply?.({ ok: false, error: completedRoomError });
            return;
          }
        } catch {
          reply?.({ ok: false, error: savingResultError });
          return;
        }
      }
      reply?.(
        skipSnapshot
          ? { ok: true, gameState: res.state }
          : { ok: true }
      );
    }
  );

  socket.on(
    "STOP_GAME",
    async (
      payload: { sessionId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("STOP_GAME", started, sessionId, ack);
      if (!sessionId) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId required" }
        });
        return;
      }
      const room = getRoom(sessionId);
      if (!room) {
        reply?.({
          ok: false,
          error: { code: "NOT_FOUND", message: "Room not loaded" }
        });
        return;
      }
      if (room.gameKey === "chess" && (finishExpiredChess(room) || room.module.isTerminal(room.state))) {
        reply?.({ ok: false, error: completedRoomError });
        return;
      }
      const guard = canStopGame(room, userId);
      if (!guard.ok) {
        reply?.({ ok: false, error: guard.error });
        return;
      }
      const notifyStopped = () => {
        io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
          sessionId, kind: "GAME_STOPPED", stoppedBy: userId
        });
        if (getRoom(sessionId) === room) { deleteRoom(sessionId); stats.onRoomDeleted(sessionId); }
      };
      if (pendingCompletions.has(sessionId)) {
        reply?.({ ok: false, error: savingResultError });
        return;
      }
      room.paused = true;
      armChess(room);
      try {
        if (!(await completeRoomRound(room, room.state, notifyStopped, userId))) {
          reply?.({ ok: false, error: completedRoomError });
          return;
        }
      } catch {
        reply?.({ ok: false, error: savingResultError });
        return;
      }
      reply?.({ ok: true });
    }
  );

  socket.on(
    "PAUSE_GAME",
    async (
      payload: { sessionId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("PAUSE_GAME", started, sessionId, ack);
      if (!sessionId) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId required" }
        });
        return;
      }
      const room = getRoom(sessionId);
      if (!room) {
        reply?.({
          ok: false,
          error: { code: "NOT_FOUND", message: "Room not loaded" }
        });
        return;
      }
      if (room.gameKey === "chess" && (finishExpiredChess(room) || room.module.isTerminal(room.state))) {
        reply?.({ ok: false, error: completedRoomError });
        return;
      }
      const guard = canStopGame(room, userId);
      if (!guard.ok) {
        reply?.({ ok: false, error: guard.error });
        return;
      }
      const wasPaused = room.paused;
      const beforePause = room.state;
      const remainingMs = freezeChessClock(room);
      const previousRematch = room.rematch;
      room.paused = true;
      armChess(room);
      room.rematch = undefined;
      try {
        if (supabaseAdmin) {
          await persistGamePaused({
            supabase: supabaseAdmin,
            sessionId,
            gameState: room.state,
            ...connectedPayload(room)
          });
        }
      } catch (err) {
        // Do not leave the live room paused when its durable pause failed and
        // the caller is about to receive a failed acknowledgement.
        if (room.gameKey === "chess") room.state = beforePause;
        room.paused = wasPaused;
        armChess(room);
        room.rematch = previousRematch;
        logger.error({
          correlationId: socket.data.correlationId,
          userId,
          sessionId,
          protocol: "socket",
          message: "Game pause persistence failed",
          context: { event: "PAUSE_GAME_PERSIST_FAILED", status: "failed" },
          err: logError(err)
        });
        reply?.({
          ok: false,
          error: { code: "PERSIST_FAILED", message: "Could not pause the game" }
        });
        return;
      }
      room.chessAbsence = undefined;
      logChessClock(sessionId, "manual_pause", remainingMs);
      io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
        sessionId,
        kind: "GAME_PAUSED"
      });
      emitSnapshot(room);
      reply?.({ ok: true });
    }
  );

  socket.on(
    "RESUME_GAME",
    async (
      payload: { sessionId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("RESUME_GAME", started, sessionId, ack);
      if (!sessionId) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId required" }
        });
        return;
      }
      try {
        await roomMembership.run(sessionId, async () => {
          const room = getRoom(sessionId);
          if (!room) {
            reply?.({ ok: false, error: { code: "NOT_FOUND", message: "Room not loaded" } });
            return;
          }
          if (pendingCompletions.has(sessionId)) {
            reply?.({ ok: false, error: savingResultError });
            return;
          }
          const guard = canResumeGame(room, userId);
          if (!guard.ok) {
            reply?.({ ok: false, error: guard.error });
            return;
          }
          if (!(await resumeRoom(room))) {
            reply?.({ ok: false, error: completedRoomError });
            return;
          }
          emitSnapshot(room);
          reply?.({ ok: true });
        });
      } catch (error) {
        logger.warn({ message: "Room resume failed", sessionId, err: logError(error) });
        reply?.({ ok: false, error: { code: "PERSIST_FAILED", message: "לא ניתן להמשיך את המשחק כרגע. אפשר לנסות שוב" } });
      }
    }
  );

  socket.on(
    "REMATCH",
    (
      payload: { sessionId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("REMATCH", started, sessionId, ack);
      if (!sessionId) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId required" }
        });
        return;
      }
      if (isCurrentStaffObserver()) {
        reply?.({
          ok: false,
          error: { code: "READ_ONLY", message: "צופים לא יכולים לבקש משחק חוזר" }
        });
        return;
      }
      const room = getRoom(sessionId);
      if (!room) {
        reply?.({
          ok: false,
          error: { code: "NOT_FOUND", message: "Room not loaded" }
        });
        return;
      }
      if (room.gameKey === "breakout") {
        reply?.({
          ok: false,
          error: { code: "NO_REMATCH", message: "משחק חוזר לא נתמך במשחק זה" }
        });
        return;
      }
      if (!room.players.has(userId)) {
        reply?.({ ok: false, error: { code: "NOT_IN_ROOM", message: "השחקן לא נמצא בחדר" } });
        return;
      }
      if (!room.module.isTerminal(room.state)) {
        reply?.({
          ok: false,
          error: {
            code: "NOT_TERMINAL",
            message: "אפשר לבקש משחק חוזר רק אחרי שהמשחק מסתיים"
          }
        });
        return;
      }
      if (pendingCompletions.has(sessionId)) { reply?.({ ok: false, error: savingResultError }); return; }
      if (room.rematchClosed) { reply?.({ ok: false, error: { code: "REMATCH_CLOSED", message: "המשחק הסתיים — אפשר להזמין למשחק חדש" } }); return; }
      if (room.rematch) {
        if (!room.rematch.starting && room.rematch.eligible.has(userId)) {
          room.rematch.accepted.add(userId);
          room.rematch.refused.delete(userId);
          void settleRematch(room);
          emitSnapshot(room);
        }
        reply?.({ ok: true }); return;
      }
      room.rematch = {
        id: randomUUID(),
        deadline: Date.now() + 30_000,
        eligible: new Set(connectedPlayers(room).map(p => p.userId)),
        grace: {},
        requestedBy: userId,
        accepted: new Set([userId]),
        refused: new Set()
      };
      io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
        sessionId,
        kind: "REMATCH_REQUESTED",
        requestedBy: userId
      });
      const voteId = room.rematch.id;
      setTimeout(() => { if (room.rematch?.id === voteId) void settleRematch(room); }, 30_000).unref();
      emitSnapshot(room);
      reply?.({ ok: true });
    }
  );

  socket.on(
    "REMATCH_RESPONSE",
    async (
      payload: { sessionId?: string; accept?: boolean; requestId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("REMATCH_RESPONSE", started, sessionId, ack);
      if (!sessionId || typeof payload?.accept !== "boolean") {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "חסרים פרטי תגובה למשחק חוזר" }
        });
        return;
      }
      if (isCurrentStaffObserver()) {
        reply?.({
          ok: false,
          error: { code: "READ_ONLY", message: "צופים לא יכולים להשתתף במשחק חוזר" }
        });
        return;
      }
      const room = getRoom(sessionId);
      if (!room) {
        reply?.({
          ok: false,
          error: { code: "NOT_FOUND", message: "Room not loaded" }
        });
        return;
      }
      if (room.gameKey === "breakout") {
        reply?.({
          ok: false,
          error: { code: "NO_REMATCH", message: "משחק חוזר לא נתמך במשחק זה" }
        });
        return;
      }
      if (!room.rematch || room.rematch.starting || !room.module.isTerminal(room.state)) {
        reply?.({
          ok: false,
          error: { code: "NO_REMATCH", message: "אין בקשת משחק חוזר פעילה" }
        });
        return;
      }
      if (!room.rematch.eligible.has(userId) || !room.players.has(userId)) {
        reply?.({
          ok: false,
          error: { code: "NOT_IN_ROOM", message: "השחקן לא נמצא בחדר" }
        });
        return;
      }

      if (payload.requestId !== room.rematch.id) {
        reply?.({ ok: false, error: { code: "STALE_REMATCH", message: "בקשת המשחק החוזר השתנתה" } });
        return;
      }
      if (payload.accept) {
        room.rematch.refused.delete(userId);
        room.rematch.accepted.add(userId);
      } else {
        room.rematch.accepted.delete(userId);
        room.rematch.refused.add(userId);
      }

      await settleRematch(room);
      emitSnapshot(room);
      reply?.({ ok: true });
    }
  );

  socket.on(
    "CHAT_MESSAGE",
    async (
      payload: { sessionId: string; message: string; messageId?: string },
      ack?: (r: unknown) => void
    ) => {
      const sessionId = payload?.sessionId;
      const message = payload?.message;
      const messageId = payload?.messageId;
      if (
        !sessionId || typeof message !== "string" ||
        (messageId !== undefined && (typeof messageId !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(messageId)))
      ) {
        ack?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId and message required" }
        });
        return;
      }
      if (isCurrentStaffObserver()) {
        ack?.({
          ok: false,
          error: { code: "READ_ONLY", message: "Observers cannot chat here" }
        });
        return;
      }
      if (socket.data.sessionId !== sessionId) {
        ack?.({
          ok: false,
          error: { code: "NOT_IN_ROOM", message: "לא בחדר הפעיל" }
        });
        return;
      }
      const room = getRoom(sessionId);
      const canChildSpectatorChat =
        !isGameInspectorRole(socket.data.role) && room?.childSpectatorIds.has(userId) === true;
      if (!room || (!room.players.has(userId) && !canChildSpectatorChat)) {
        ack?.({
          ok: false,
          error: { code: "NOT_IN_ROOM", message: "לא בחדר" }
        });
        return;
      }
      const text = message.trim().slice(0, 500);
      if (!text) {
        ack?.({ ok: false, error: { code: "BAD_REQUEST", message: "empty" } });
        return;
      }
      if (!supabaseAdmin) {
        ack?.({
          ok: false,
          error: { code: "SERVER_CONFIG", message: "Supabase not configured" }
        });
        return;
      }
      const { error: insErr } = await persistSessionChat(supabaseAdmin, {
        ...(messageId !== undefined ? { id: messageId } : {}),
        session_id: sessionId,
        sender_id: userId,
        sender_name: displayName,
        message: text,
        is_system: false
      });
      if (insErr) {
        logger.error({
          correlationId: socket.data.correlationId,
          userId,
          sessionId,
          protocol: "socket",
          message: "Chat message persistence failed",
          context: { event: "CHAT_MESSAGE_PERSIST_FAILED", status: "failed" },
          err: logError(insErr)
        });
        ack?.({ ok: false, error: { code: "PERSIST_FAILED", message: "message_not_saved" } });
        return;
      }
      // Chat UI uses Supabase + Realtime only (stays in sync with teacher moderation).
      ack?.({ ok: true });
    }
  );

  function handleLeave(sessionId: string, departure: ChessDeparture = "explicit") {
    return roomMembership.run(sessionId, () => leaveRoom(sessionId, departure));
  }

  async function leaveRoom(sessionId: string, departure: ChessDeparture = "unknown") {
    if (!userId || socket.data.sessionId !== sessionId) return;
    const awarenessClientIds = [
      ...(socket.data.canonicalDrawingAwarenessClientIds ?? [])
    ];
    if (awarenessClientIds?.length) {
      socket.to(`session:${sessionId}`).emit("LIVE_DELTA", {
        from: userId,
        delta: { yjsAwarenessRemove: [...new Set(awarenessClientIds)] }
      });
      socket.data.canonicalDrawingAwarenessClientIds = undefined;
    }
    if (await hasConcurrentPlayerSocket(sessionId)) {
      await socket.leave(`session:${sessionId}`);
      if (socket.data.sessionId === sessionId) {
        socket.data.sessionId = undefined;
      }
      return;
    }
    if (socket.data.isSpectator) {
      const spectatorRoom = getRoom(sessionId);
      const isClassroomSpectator = spectatorRoom?.drawingContext?.boardMode === "classroom";
      const wasChildSpectator = spectatorRoom?.childSpectatorIds.has(userId) === true;
      if (spectatorRoom && isClassroomSpectator) {
        await persistCanonicalDrawing(
          spectatorRoom,
          "teacher-spectator-leave",
          { correlationId: socket.data.correlationId, userId },
          true
        ).catch(() => {});
      }
      removeSpectatorFromRoom(sessionId, userId);
      if (wasChildSpectator && supabaseAdmin) {
        await persistChildSpectatorPresence({
          supabase: supabaseAdmin,
          sessionId,
          userIds: spectatorRoom ? Array.from(spectatorRoom.childSpectatorIds) : []
        }).catch((error) => {
          logger.warn({
            userId,
            sessionId,
            protocol: "socket",
            message: "Child spectator presence cleanup failed",
            err: logError(error)
          });
        });
      }
      const room = getRoom(sessionId);
      if (room) emitSnapshot(room);
      if (!room && isClassroomSpectator) {
        const liveState = canonicalDrawingLiveStates.get(sessionId);
        if (liveState) destroyCanonicalDrawingState(liveState);
        canonicalDrawingLiveStates.delete(sessionId);
        classroomDrawingViewports.delete(sessionId);
      }
      await socket.leave(`session:${sessionId}`);
      if (socket.data.sessionId === sessionId) {
        socket.data.sessionId = undefined;
      }
      socket.data.isSpectator = false;
      return;
    }
    const before = getRoom(sessionId);
    if (before) finishExpiredChess(before);
    const classroomHostId = before && preservesHostOnDisconnect(before)
      ? before.hostId
      : undefined;
    if (before && isCanonicalDrawingRoom(before)) {
      await persistCanonicalDrawing(
        before,
        "last-socket-leave",
        { correlationId: socket.data.correlationId, userId },
        true
      ).catch(() => {});
    }
    if (before && before.module.isTerminal(before.state) && !before.rematchClosed) {
      if (before.rematch) before.rematch.refused.add(userId);
      else before.rematchClosed = { reason: 'left', userId };
    }
    const priorAbsence = before?.chessAbsence;
    const departureTiming = before && chessTiming(before, userId);
    const result = removePlayerFromRoom(sessionId, userId, departure !== "server", departure);
    if (departureTiming && !before?.chessAbsence) {
      logger.info({ sessionId, protocol: "socket", message: "Timed chess player left without reservation",
        context: { event: "CHESS_DEPARTURE", departure, ...departureTiming,
          ...(priorAbsence && { priorAbsenceMs: Math.max(0, Date.now() - (priorAbsence.until - CHESS_RETURN_MS)) }) } });
    }
    const afterLeave = getRoom(sessionId);
    if (afterLeave && before?.module.isTerminal(before.state)) { await settleRematch(afterLeave); emitSnapshot(afterLeave); }
    if (classroomHostId) {
      // The drawing room is an implementation detail of the persistent
      // classroom. Do not transfer its database host to a student merely
      // because the teacher refreshed or temporarily disconnected.
      result.newHostId = undefined;
      const remainingRoom = getRoom(sessionId);
      if (remainingRoom) remainingRoom.hostId = classroomHostId;
    }
    if (result.roomDeleted) {
      stats.onRoomDeleted(sessionId);
      const liveState = canonicalDrawingLiveStates.get(sessionId);
      if (liveState) destroyCanonicalDrawingState(liveState);
      canonicalDrawingLiveStates.delete(sessionId);
      classroomDrawingViewports.delete(sessionId);
    }
    const room = getRoom(sessionId);
    const classroomOwnedBoard = (before ?? room)?.drawingContext?.boardMode === "classroom";
    if (before?.chessAbsence?.userId === userId) {
      logger.info({ sessionId, protocol: "socket", message: "Chess return window opened",
        context: { event: "CHESS_RETURN_PENDING", departure, ...departureTiming } });
      emitSnapshot(before);
    }
    const shouldPause = before && !before.chessAbsence && !before.paused && before.hasBeenActive &&
      !before.module.isTerminal(before.state) && before.players.size < before.minPlayers;
    if (before && shouldPause) {
      logChessClock(sessionId, "auto_pause", freezeChessClock(before));
      before.paused = true;
      armChess(before);
      before.rematch = undefined;
    }
    if (supabaseAdmin && !classroomOwnedBoard) {
      const connected = room
        ? connectedPayload(room)
        : { connectedPlayerIds: [], connectedPlayerNames: [] };
      await persistPlayerLeave({
        supabase: supabaseAdmin,
        sessionId,
        result,
        unstarted: before ? !before.hasBeenActive : false,
        ...connected,
        gameState: before?.state,
        peakPlayerCount: before?.peakPlayerCount
      });
      if (room && shouldPause) {
        await persistGamePaused({
          supabase: supabaseAdmin,
          sessionId,
          gameState: room.state,
          ...connected
        });
      }
    }
    if (room && shouldPause) {
      io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
        sessionId,
        kind: "GAME_PAUSED"
      });
    }
    if (result.newHostId) {
      io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
        sessionId,
        kind: "HOST_LEFT",
        newHostId: result.newHostId
      });
    }
    io.to(`session:${sessionId}`).emit("ROOM_EVENT", {
      sessionId,
      kind: "PLAYER_LEFT",
      player: { userId, displayName }
    });
    if (room) { await settleRematch(room); emitSnapshot(room); }
    await socket.leave(`session:${sessionId}`);
    if (socket.data.sessionId === sessionId) {
      socket.data.sessionId = undefined;
    }
  }

  socket.on(
    "LEAVE_ROOM",
    async (
      payload: { sessionId?: string } | undefined,
      ack?: (r: unknown) => void
    ) => {
      const started = Date.now();
      const sessionId =
        payload?.sessionId ?? (socket.data.sessionId as string | undefined);
      const reply = wrapAck("LEAVE_ROOM", started, sessionId, ack);
      if (!sessionId) {
        reply?.({
          ok: false,
          error: { code: "BAD_REQUEST", message: "sessionId required" }
        });
        return;
      }
      await handleLeave(sessionId);
      reply?.({ ok: true });
    }
  );

  socket.on("disconnect", (reason) => {
    const pendingSync = socket.data.canonicalDrawingSync;
    if (pendingSync && !pendingSync.acknowledged) {
      const pendingRoom = getRoom(pendingSync.sessionId);
      if (pendingRoom && isCanonicalDrawingRoom(pendingRoom)) {
        const phase = drawingSyncPhase(pendingSync.reason);
        logger.warn({
          correlationId: socket.data.correlationId,
          userId,
          sessionId: pendingSync.sessionId,
          protocol: "socket",
          message: "Canonical drawing sync interrupted by disconnect",
          context: {
            ...drawingLogContext(pendingRoom, phase),
            event: phase === "initial_sync" ? "DRAWING_INITIAL_SYNC_FAILED" : "DRAWING_RECOVERY_SYNC_FAILED",
            status: "failed",
            code: "DISCONNECTED_BEFORE_ACK",
            delayed: Boolean(pendingSync.delayReported),
            reason: pendingSync.reason,
            duration_ms: Date.now() - (pendingSync.startedAt ?? Date.now())
          }
        });
      }
      const timer = canonicalDrawingSyncTimers.get(`${socket.id}:${pendingSync.sessionId}`);
      if (timer) clearTimeout(timer);
      canonicalDrawingSyncTimers.delete(`${socket.id}:${pendingSync.sessionId}`);
    }
    const sessionId = socket.data.sessionId as string | undefined;
    if (sessionId && userId) {
      // School access revocations and server shutdowns are forced departures.
      observeBackgroundTask(logger, handleLeave(sessionId, chessDeparture(reason)), "SOCKET_DISCONNECT_LEAVE_FAILED", { sessionId });
    }
  });
});

/**
 * Recess-end sweep runs every 30s. The logic lives in recessSweep.ts so
 * it is unit-testable; here we only inject runtime dependencies and wire
 * the timer.
 */
const RECESS_TICK_MS = 30_000;
const recessSweepState = createRecessSweepState();
const recessTimer = setInterval(() => {
  void recessEndSweep(recessSweepState, {
    io,
    isKidAllowed: (grade, gender) => isProfileWithinRecess({ grade, gender }),
    async refreshProfiles(ids) {
      if (!supabaseAdmin) throw new Error("School profile service unavailable");
      if (!ids.length) return new Map();
      const [profiles, admins] = await Promise.all([
        supabaseAdmin.from("kid_profiles").select("id, role, is_active, grade, gender").in("id", ids),
        supabaseAdmin.from("admin_profiles").select("id").in("id", ids),
      ]);
      if (profiles.error || admins.error) throw profiles.error ?? admins.error;
      const byId = new Map((profiles.data ?? []).map((profile) => [profile.id, profile]));
      for (const admin of admins.data ?? [])
        if (!byId.get(admin.id)?.is_active)
          byId.set(admin.id, { id: admin.id, role: "admin", is_active: true, grade: null, gender: "boy" });
      return byId;
    },
    invalidateAuth: invalidateCachedAuth,
    logError: (message, err) =>
      logger.error({
        message,
        err: logError(err)
      })
  });
}, RECESS_TICK_MS);
recessTimer.unref?.();

const GAME_SAVE_CLEANUP_TICK_MS = 60_000;
const sweepCompletions = supabaseAdmin && createCompletionSweep(supabaseAdmin);
const completionRetry = setInterval(() => {
  const ids = pendingCompletions.ids();
  if (sweepCompletions) {
    observeBackgroundTask(logger, sweepCompletions(ids.length > 0), "DURABLE_COMPLETION_RETRY_FAILED");
  }
  for (const id of ids) observeBackgroundTask(logger, pendingCompletions.flush(id), "COMPLETION_RETRY_FAILED", { sessionId: id });
}, 5000);
completionRetry.unref();
// Renew admission leases even while a turn-based room has no moves.
const admissionHeartbeat = setInterval(() => {
  if (!supabaseAdmin) return;
  for (const room of listRooms()) {
    observeBackgroundTask(logger, roomMembership.run(room.sessionId, async () => {
      const current = getRoom(room.sessionId);
      if (current && supabaseAdmin) await persistAdmissionHeartbeat(supabaseAdmin, current);
    }), "ADMISSION_HEARTBEAT_FAILED", {
      sessionId: room.sessionId
    });
  }
}, 30_000);
admissionHeartbeat.unref();
const challengeCleanupTimer = setInterval(() => {
  if (!supabaseAdmin) return;
  observeBackgroundTask(logger, (async () => {
    const { error } = await supabaseAdmin.rpc("cleanup_game_challenges");
    if (error) throw error;
  })(), "CHALLENGE_CLEANUP_FAILED");
}, 60_000);
challengeCleanupTimer.unref();
// Share the existing scheduler. One daily request per process, with a bounded
// retry and a database lock for rolling deploys. 02:00 UTC is after local midnight.
let nextAnalyticsRun = 0;
const cleanupTimer = setInterval(() => {
  if (!supabaseAdmin) return;
  const now = Date.now();
  if (now >= nextAnalyticsRun) {
    nextAnalyticsRun = now + 60 * 60_000;
    observeBackgroundTask(logger, (async () => {
      const { error } = await supabaseAdmin.rpc("maintain_playground_analytics");
      if (error) throw error;
      const tomorrow = new Date(now);
      tomorrow.setUTCHours(26, 0, 0, 0);
      nextAnalyticsRun = tomorrow.getTime();
    })(), "PLAYGROUND_ANALYTICS_MAINTENANCE_FAILED");
  }
  observeBackgroundTask(
    logger,
    cleanupGameSaves(supabaseAdmin),
    "GAME_SAVE_CLEANUP_FAILED"
  );
}, GAME_SAVE_CLEANUP_TICK_MS);
cleanupTimer.unref?.();

server.listen(PORT, () => {
  logger.info({ message: "game-server listening", protocol: "http", context: { event: "SERVICE_LISTENING", port: PORT } });
});

installProcessLifecycle({
  logger,
  shutdown: async () => {
    clearInterval(recessTimer);
    clearInterval(cleanupTimer);
    clearInterval(challengeCleanupTimer);
    clearInterval(admissionHeartbeat);
    clearInterval(completionRetry);
    if (supabaseAdmin) {
      await Promise.allSettled(pendingCompletions.ids().map(id => pendingCompletions.flush(id)));
      const flushes = await Promise.allSettled(listRooms().map(async (room) => {
        // The persistence helper is a no-op for rooms without canonical
        // drawing state, so the shutdown path does not need socket-local
        // drawing predicates.
        await persistCanonicalDrawing(room, "shutdown", {}, true);
      }));
      const failed = flushes.filter((result) => result.status === "rejected").length;
      if (failed) logger.error({ message: "Shutdown persistence flush incomplete", context: { event: "SHUTDOWN_FLUSH_FAILED", failedRooms: failed } });
    }
    await new Promise<void>((resolve) => io.close(() => resolve()));
  }
});
