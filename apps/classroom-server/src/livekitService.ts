import {
  AccessToken,
  DataPacket_Kind,
  RoomServiceClient,
  TrackSource,
} from "livekit-server-sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSchoolIdentity } from "./schoolIdentity";
import { createLogger, logError } from "@playground/observability";
import type { ClassroomSecurityIdentity } from "./classroomSecurity";
import {
  classroomParticipantKeyFromMetadata,
  isClassroomParticipantBlocked,
  readGuestFingerprint,
  ClassroomGuestFingerprintBans,
  type ClassroomParticipantBlockTarget,
} from "./classroomParticipantBlocks";

const logger = createLogger("classroom-server");

function getRoomServiceClient(): RoomServiceClient | null {
  const host = process.env.LIVEKIT_URL?.trim();
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  if (!host || !apiKey || !apiSecret) return null;

  const httpHost = host.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
  return new RoomServiceClient(httpHost, apiKey, apiSecret, { requestTimeout: 5 });
}

function classroomLiveKitRoom(roomCode: string): string {
  return `classroom-${roomCode}`;
}

/** Report only classroom media; game rooms can share this SFU project. */
export async function classroomVoiceStats() {
  const client = getRoomServiceClient();
  if (!client) return undefined;
  try {
    const rooms = (await client.listRooms()).filter((room) =>
      room.name.startsWith("classroom-"),
    );
    return {
      activeRooms: rooms.length,
      totalParticipants: rooms.reduce(
        (sum, room) => sum + room.numParticipants,
        0,
      ),
    };
  } catch {
    return undefined;
  }
}

const HOST_PUBLISH_SOURCES = [TrackSource.MICROPHONE, TrackSource.CAMERA];

export function classroomParticipantPublishSources(
  settings: Record<string, unknown>,
): TrackSource[] {
  const sources: TrackSource[] = [];
  if (settings.allowStudentMic !== false) sources.push(TrackSource.MICROPHONE);
  if (settings.allowStudentCam !== false) sources.push(TrackSource.CAMERA);
  return sources;
}

function addPresenterPublishSources(
  sources: TrackSource[],
  isPresenter: boolean,
): TrackSource[] {
  const next = [...sources];
  if (isPresenter)
    next.push(TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO);
  return next;
}

export function classroomPublishSourcesForRole(
  settings: Record<string, unknown>,
  isHost: boolean,
  isPresenter: boolean,
): TrackSource[] {
  return addPresenterPublishSources(
    isHost
      ? HOST_PUBLISH_SOURCES
      : classroomParticipantPublishSources(settings),
    isPresenter,
  );
}

async function classroomWhiteboardAllowed(
  supabaseAdmin: SupabaseClient,
  classroomId: string,
  participantKey: string,
  baseline: boolean,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("classroom_whiteboard_permissions")
    .select("allowed")
    .eq("classroom_id", classroomId)
    .eq("participant_key", participantKey)
    .maybeSingle();
  if (error) throw error;
  return typeof data?.allowed === "boolean" ? data.allowed : baseline;
}

function liveKitRoomMissing(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "not_found";
}

export async function deleteLiveKitRoom(roomCode: string, retryable = false): Promise<boolean> {
  try {
    const roomService = getRoomServiceClient();
    if (!roomService) {
      if (retryable) throw new Error("LiveKit room service unavailable");
      return false;
    }
    await roomService.deleteRoom(classroomLiveKitRoom(roomCode));
    return true;
  } catch (err: unknown) {
    if (retryable && liveKitRoomMissing(err)) return true;
    if (retryable) throw err;
    logger.warn({
      protocol: "webrtc",
      err: logError(err),
      message: "LiveKit classroom room cleanup failed",
      context: { event: "CLASSROOM_LIVEKIT_ROOM_CLEANUP_FAILED", roomCode },
    });
    return false;
  }
}

/**
 * Disconnect every current classroom attendee and revoke their tokens before
 * deleting the room. Deleting a room drops the current connection, but does
 * not invalidate a token that could otherwise be used to reconnect while it
 * is still valid.
 */
export async function evictClassroomParticipants(
  roomCode: string,
  retryable = false,
): Promise<number> {
  try {
    const roomService = getRoomServiceClient();
    if (!roomService) {
      if (retryable) throw new Error("LiveKit room service unavailable");
      return 0;
    }

    const roomName = classroomLiveKitRoom(roomCode);
    const participants = await roomService.listParticipants(roomName);
    if (participants.length === 0) return 0;

    const revokeTokenTs = BigInt(Math.floor(Date.now() / 1000));
    const results = await Promise.allSettled(
      participants.map((participant) =>
        roomService.removeParticipant(roomName, participant.identity, {
          revokeTokenTs,
        }),
      ),
    );
    const evictedCount = results.filter(
      (result) => result.status === "fulfilled",
    ).length;
    const failedCount = results.length - evictedCount;
    if (failedCount > 0) {
      if (retryable) throw new Error("LiveKit participant eviction incomplete");
      logger.warn({
        protocol: "webrtc",
        message: "Some classroom participants could not be evicted",
        context: {
          event: "CLASSROOM_PARTICIPANT_EVICTION_PARTIAL_FAILURE",
          roomCode,
          evictedCount,
          failedCount,
        },
      });
    }
    return evictedCount;
  } catch (err: unknown) {
    if (retryable && liveKitRoomMissing(err)) return 0;
    if (retryable) throw err;
    logger.warn({
      protocol: "webrtc",
      err: logError(err),
      message: "LiveKit classroom participant eviction failed",
      context: { event: "CLASSROOM_PARTICIPANT_EVICTION_FAILED", roomCode },
    });
    return 0;
  }
}

export async function classroomDelegateCandidate(
  roomCode: string,
  participantIdentity: string,
): Promise<{ displayName: string; participantKey: string }> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }

  const roomName = classroomLiveKitRoom(roomCode);
  const participant = await roomService.getParticipant(
    roomName,
    participantIdentity,
  );
  let metadata: Record<string, unknown> = {};
  try {
    metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
  } catch {
    metadata = {};
  }

  const participantKey = classroomParticipantKeyFromMetadata(
    metadata,
    participant.identity,
  );
  if (!participantKey)
    throw new LiveKitTokenError(
      "session_not_found",
      "Classroom participant identity is unavailable.",
    );
  return {
    displayName: participant.name || participantIdentity,
    participantKey,
  };
}

export async function promoteClassroomParticipant(
  roomCode: string,
  participantIdentity: string,
  delegateId: string,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }

  const roomName = classroomLiveKitRoom(roomCode);
  const participant = await roomService.getParticipant(
    roomName,
    participantIdentity,
  );
  let metadata: Record<string, unknown> = {};
  try {
    metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
  } catch {
    metadata = {};
  }

  const isPresenter = metadata.isPresenter === true;
  await roomService.updateParticipant(roomName, participantIdentity, {
    metadata: JSON.stringify({
      ...metadata,
      isHost: true,
      classroomHostKind: "delegate",
      classroomDelegateId: delegateId,
    }),
    permission: {
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
      canPublishSources: addPresenterPublishSources(
        HOST_PUBLISH_SOURCES,
        isPresenter,
      ),
      canUpdateMetadata: false,
    },
  });
}

export async function demoteClassroomDelegateParticipant(
  roomCode: string,
  delegateId: string,
  settings: Record<string, unknown>,
): Promise<boolean> {
  const roomService = getRoomServiceClient();
  if (!roomService)
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  const roomName = classroomLiveKitRoom(roomCode);
  const participants = await roomService.listParticipants(roomName);
  const target = participants.find((participant) => {
    if (participant.identity === `delegate:${delegateId}`) return true;
    try {
      return (
        JSON.parse(participant.metadata || "{}").classroomDelegateId ===
        delegateId
      );
    } catch {
      return false;
    }
  });
  if (!target) return false;
  let metadata: Record<string, unknown> = {};
  try {
    metadata = target.metadata ? JSON.parse(target.metadata) : {};
  } catch {}
  const {
    classroomHostKind: _hostKind,
    classroomDelegateId: _delegateId,
    ...ordinaryMetadata
  } = metadata;
  const isPresenter = metadata.isPresenter === true;
  await roomService.updateParticipant(roomName, target.identity, {
    metadata: JSON.stringify({ ...ordinaryMetadata, isHost: false }),
    permission: {
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
      canPublishSources: classroomPublishSourcesForRole(
        settings,
        false,
        isPresenter,
      ),
      canUpdateMetadata: false,
    },
  });
  return true;
}

export async function sendClassroomDelegateEnrollment(
  roomCode: string,
  participantIdentity: string,
  enrollmentCode: string,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const payload = new TextEncoder().encode(
    JSON.stringify({
      type: "CLASSROOM_DELEGATE_ENROLLMENT",
      roomCode,
      enrollmentCode,
    }),
  );
  await roomService.sendData(
    classroomLiveKitRoom(roomCode),
    payload,
    DataPacket_Kind.RELIABLE,
    {
      destinationIdentities: [participantIdentity],
      topic: "classroom-delegate-enrollment",
    },
  );
}

export async function broadcastClassroomData(
  roomCode: string,
  message: Record<string, unknown>,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  await roomService.sendData(
    classroomLiveKitRoom(roomCode),
    new TextEncoder().encode(JSON.stringify(message)),
    DataPacket_Kind.RELIABLE,
    { topic: "classroom-presentation" },
  );
}

/** Only for notifications whose authoritative state is already persisted. */
export async function notifyClassroomIfOccupied(
  roomCode: string,
  message: Record<string, unknown>,
): Promise<"sent" | "empty"> {
  try {
    await broadcastClassroomData(roomCode, message);
    return "sent";
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "unavailable" && code !== "not_found") throw error;
    const client = getRoomServiceClient();
    if (!client) throw error;
    const name = classroomLiveKitRoom(roomCode);
    // Never infer an empty room from a timeout alone. Preserve the original
    // failure when the follow-up lookup itself cannot reach LiveKit.
    const rooms = await client.listRooms([name]).catch(() => null);
    if (!rooms) throw error;
    const room = rooms.find((candidate) => candidate.name === name);
    if (!room) return "empty";
    if (room.numParticipants === 0) {
      const participants = await client.listParticipants(name).catch(() => null);
      if (participants?.length === 0) return "empty";
    }
    throw error;
  }
}

export async function sendClassroomDataToParticipant(
  roomCode: string,
  participantIdentity: string,
  message: Record<string, unknown>,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  await roomService.sendData(
    classroomLiveKitRoom(roomCode),
    new TextEncoder().encode(JSON.stringify(message)),
    DataPacket_Kind.RELIABLE,
    {
      destinationIdentities: [participantIdentity],
      topic: "classroom-presentation",
    },
  );
}

export async function listClassroomParticipants(roomCode: string): Promise<
  Array<{
    identity: string;
    name: string;
    isHost: boolean;
    attendanceRole: string;
  }>
> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const participants = await roomService.listParticipants(
    classroomLiveKitRoom(roomCode),
  );
  return participants.map((participant) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
    } catch {}
    return {
      identity: participant.identity,
      name: participant.name || participant.identity,
      isHost: metadata.isHost === true,
      attendanceRole:
        typeof metadata.attendanceRole === "string"
          ? metadata.attendanceRole
          : "participant",
    };
  });
}

export type ClassroomLiveAttendance = {
  roomSid: string;
  startedAt: string;
  participants: Array<{
    sid: string;
    identity: string;
    name: string;
    metadata: string;
    joinedAt: string;
  }>;
};

function liveKitTimestamp(
  milliseconds: bigint | number | undefined,
  seconds: bigint | number | undefined,
): string {
  const millisecondsValue = Number(milliseconds);
  if (Number.isFinite(millisecondsValue) && millisecondsValue > 0)
    return new Date(millisecondsValue).toISOString();
  const secondsValue = Number(seconds);
  if (Number.isFinite(secondsValue) && secondsValue > 0)
    return new Date(secondsValue * 1000).toISOString();
  return new Date().toISOString();
}

/**
 * A missing map entry means LiveKit could not read that existing room and the
 * caller must leave its stored attendance untouched. A null entry means the
 * room was definitively absent.
 */
export async function getClassroomsLiveAttendance(
  roomCodes: string[],
): Promise<Map<string, ClassroomLiveAttendance | null>> {
  const roomService = getRoomServiceClient();
  if (!roomService)
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  const uniqueCodes = [...new Set(roomCodes)];
  const roomCodeByName = new Map(
    uniqueCodes.map((roomCode) => [classroomLiveKitRoom(roomCode), roomCode]),
  );
  const result = new Map<string, ClassroomLiveAttendance | null>(
    uniqueCodes.map((roomCode) => [roomCode, null]),
  );
  const rooms = await roomService.listRooms([...roomCodeByName.keys()]);
  for (let offset = 0; offset < rooms.length; offset += 8) {
    await Promise.all(
      rooms.slice(offset, offset + 8).map(async (room) => {
        const roomCode = roomCodeByName.get(room.name);
        if (!roomCode) return;
        try {
          const participants = await roomService.listParticipants(room.name);
          result.set(roomCode, {
            roomSid: room.sid,
            startedAt: liveKitTimestamp(room.creationTimeMs, room.creationTime),
            participants: participants.map((participant) => ({
              sid: participant.sid,
              identity: participant.identity,
              name: participant.name || participant.identity,
              metadata: participant.metadata,
              joinedAt: liveKitTimestamp(
                participant.joinedAtMs,
                participant.joinedAt,
              ),
            })),
          });
        } catch (err) {
          result.delete(roomCode);
          logger.warn({
            protocol: "webrtc",
            err: logError(err),
            message: "LiveKit classroom attendance snapshot failed",
            context: {
              event: "CLASSROOM_ATTENDANCE_SNAPSHOT_FAILED",
              roomCode,
            },
          });
        }
      }),
    );
  }
  return result;
}

export async function getClassroomLiveAttendance(
  roomCode: string,
): Promise<ClassroomLiveAttendance | null> {
  const snapshots = await getClassroomsLiveAttendance([roomCode]);
  if (!snapshots.has(roomCode))
    throw new Error("LiveKit classroom snapshot unavailable");
  return snapshots.get(roomCode) ?? null;
}

export async function removeClassroomParticipant(
  roomCode: string,
  participantIdentity: string,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  await roomService.removeParticipant(
    classroomLiveKitRoom(roomCode),
    participantIdentity,
    {
      revokeTokenTs: BigInt(Math.floor(Date.now() / 1000)),
    },
  );
}

export async function getClassroomParticipantBlockTarget(
  roomCode: string,
  participantIdentity: string,
): Promise<ClassroomParticipantBlockTarget> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const participant = await roomService.getParticipant(
    classroomLiveKitRoom(roomCode),
    participantIdentity,
  );
  let metadata: Record<string, unknown> = {};
  try {
    metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
  } catch {
    metadata = {};
  }
  if (metadata.isHost === true) {
    throw new Error("cannot_block_classroom_host");
  }
  const participantKey = classroomParticipantKeyFromMetadata(
    metadata,
    participant.identity,
  );
  if (!participantKey) {
    throw new Error("participant_admission_key_missing");
  }
  return {
    participantKey,
    identity: participant.identity,
    displayName: participant.name || participant.identity,
    ...(participantKey.startsWith("guest:") && readGuestFingerprint(metadata.guestFingerprint)
      ? { guestFingerprint: readGuestFingerprint(metadata.guestFingerprint) } : {}),
  };
}

export async function setClassroomWhiteboardPermission(
  supabaseAdmin: SupabaseClient,
  classroom: { id: string; room_code: string },
  participantIdentity: string,
  allowed: boolean,
): Promise<{ participantKey: string; identity: string; allowed: boolean }> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const roomName = classroomLiveKitRoom(classroom.room_code);
  const participant = await roomService.getParticipant(
    roomName,
    participantIdentity,
  );
  let metadata: Record<string, unknown> = {};
  try {
    metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
  } catch {}
  if (metadata.isHost === true)
    throw new Error("cannot_restrict_classroom_host");
  const participantKey = classroomParticipantKeyFromMetadata(
    metadata,
    participant.identity,
  );
  if (!participantKey) throw new Error("participant_permission_key_missing");

  const { error } = await supabaseAdmin
    .from("classroom_whiteboard_permissions")
    .upsert(
      {
        classroom_id: classroom.id,
        participant_key: participantKey,
        participant_identity: participant.identity,
        display_name: participant.name || participant.identity,
        allowed,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "classroom_id,participant_key" },
    );
  if (error) throw error;

  await roomService.updateParticipant(roomName, participant.identity, {
    metadata: JSON.stringify({ ...metadata, canDrawWhiteboard: allowed }),
  });
  await broadcastClassroomData(classroom.room_code, {
    type: "WHITEBOARD_PERMISSION_CHANGED",
    targetIdentity: participant.identity,
    allowed,
  });
  return { participantKey, identity: participant.identity, allowed };
}

export async function syncClassroomParticipantPermissions(
  roomCode: string,
  settings: Record<string, unknown>,
  supabaseAdmin?: SupabaseClient,
  classroomId?: string,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const roomName = classroomLiveKitRoom(roomCode);
  const participants = await roomService.listParticipants(roomName);
  const participantRows = participants.map((participant) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
    } catch {}
    return {
      participant,
      metadata,
      participantKey: classroomParticipantKeyFromMetadata(
        metadata,
        participant.identity,
      ),
    };
  });
  const overrideByKey = new Map<string, boolean>();
  const participantKeys = participantRows.flatMap(({ participantKey }) =>
    participantKey ? [participantKey] : [],
  );
  if (supabaseAdmin && classroomId && participantKeys.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("classroom_whiteboard_permissions")
      .select("participant_key, allowed")
      .eq("classroom_id", classroomId)
      .in("participant_key", participantKeys);
    if (error) throw error;
    for (const row of data ?? [])
      overrideByKey.set(String(row.participant_key), row.allowed === true);
  }
  const baseline = settings.allowWhiteboardDraw === true;
  await Promise.all(
    participantRows.map(async ({ participant, metadata, participantKey }) => {
      if (metadata.isHost === true) return;
      const isPresenter = metadata.isPresenter === true;
      const sources = classroomPublishSourcesForRole(
        settings,
        false,
        isPresenter,
      );
      const canDrawWhiteboard =
        participantKey && overrideByKey.has(participantKey)
          ? overrideByKey.get(participantKey) === true
          : baseline;
      await roomService.updateParticipant(roomName, participant.identity, {
        metadata: JSON.stringify({ ...metadata, canDrawWhiteboard }),
        permission: {
          canSubscribe: true,
          canPublish: true,
          canPublishData: true,
          canPublishSources: sources,
          canUpdateMetadata: false,
        },
      });
    }),
  );
}

export async function syncClassroomPresenterPermissions(
  roomCode: string,
  settings: Record<string, unknown>,
  previousIdentity: string | null,
  presenterIdentity: string | null,
): Promise<void> {
  const roomService = getRoomServiceClient();
  if (!roomService) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }
  const updateIdentity = async (identity: string) => {
    let participant;
    try {
      participant = await roomService.getParticipant(
        classroomLiveKitRoom(roomCode),
        identity,
      );
    } catch {
      return;
    }
    let metadata: Record<string, unknown> = {};
    try {
      metadata = participant.metadata ? JSON.parse(participant.metadata) : {};
    } catch {}
    const isHost = metadata.isHost === true;
    const isPresenter = identity === presenterIdentity;
    const sources = classroomPublishSourcesForRole(
      settings,
      isHost,
      isPresenter,
    );
    await roomService.updateParticipant(
      classroomLiveKitRoom(roomCode),
      identity,
      {
        metadata: JSON.stringify({ ...metadata, isPresenter }),
        permission: {
          canSubscribe: true,
          canPublish: true,
          canPublishData: true,
          canPublishSources: sources,
          canUpdateMetadata: false,
        },
      },
    );
  };
  // Revoke the old presenter's screen source before granting it to the next
  // presenter so there is never a server-authorized overlap window.
  if (previousIdentity && previousIdentity !== presenterIdentity)
    await updateIdentity(previousIdentity);
  if (presenterIdentity) await updateIdentity(presenterIdentity);
}

export type LiveKitDenialReason =
  | "unauthorized"
  | "profile_inactive"
  | "session_not_found"
  | "gender_mismatch"
  | "paused_roster_block"
  | "roster_block"
  | "session_completed"
  | "classroom_blocked"
  | "server_config";

export class LiveKitTokenError extends Error {
  readonly reason: LiveKitDenialReason;

  constructor(reason: LiveKitDenialReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface LiveKitTokenResult {
  token: string;
  serverUrl: string;
  livekitRoom: string;
  userId: string;
}

export interface GenerateClassroomTokenArgs {
  supabaseAdmin: SupabaseClient;
  roomCode: string;
  displayName: string;
  accessToken?: string;
  requireAccount?: boolean;
  spectateMode?: "invisible" | "visible";
  delegate?: { id: string; displayName: string } | null;
  presenterIdentityOverride?: string;
  guestAttendanceKey?: string | null;
  guestFingerprint?: string;
  guestFingerprintBans?: ClassroomGuestFingerprintBans;
  admissionId?: string;
  onSecurityIdentity?: (identity: ClassroomSecurityIdentity) => void;
}

export async function generateClassroomToken(
  args: GenerateClassroomTokenArgs,
): Promise<
  LiveKitTokenResult & {
    isHost: boolean;
    role: string;
    isDelegate: boolean;
    canPublishMicrophone: boolean;
    canPublishCamera: boolean;
    canPublishScreenShare: boolean;
    canDrawWhiteboard: boolean;
    attendanceKey: string;
    attendanceRole: string;
    displayName: string;
    isHidden: boolean;
  }
> {
  const {
    supabaseAdmin,
    roomCode,
    displayName,
    accessToken,
    requireAccount,
    spectateMode,
    delegate,
    presenterIdentityOverride,
    guestAttendanceKey,
  } = args;
  const serverUrl = process.env.LIVEKIT_URL?.trim() ?? "";
  const apiKey = process.env.LIVEKIT_API_KEY?.trim() ?? "";
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim() ?? "";
  if (!serverUrl || !apiKey || !apiSecret) {
    throw new LiveKitTokenError(
      "server_config",
      "LiveKit is not configured on the server.",
    );
  }

  const { data: classroom, error: classroomError } = await supabaseAdmin
    .from("classroom_sessions")
    .select("id, room_code, teacher_id, teacher_name, status, settings")
    .eq("room_code", roomCode)
    .maybeSingle();
  if (classroomError) throw classroomError;

  if (!classroom || classroom.status !== "active") {
    throw new LiveKitTokenError(
      "session_completed",
      "Classroom session not active.",
    );
  }

  let profile: any = null;
  if (accessToken) {
    try {
      profile = await getSchoolIdentity(supabaseAdmin, accessToken);
    } catch {
      profile = null;
    }
  }
  if (requireAccount && !profile) {
    throw new LiveKitTokenError(
      "unauthorized",
      "לא ניתן להצטרף לכיתה עם החשבון הזה. בדקו שהחשבון פעיל ונסו שוב.",
    );
  }

  const livekitRoom = classroomLiveKitRoom(roomCode);
  const isAdmin = profile?.role === "admin";
  const isTeacher = profile?.role === "teacher" || isAdmin;
  const isCreatorTeacher = profile && classroom.teacher_id === profile.userId;
  const isDelegate = Boolean(delegate);
  const isHost = isTeacher || isCreatorTeacher || isAdmin || isDelegate;
  const role = isDelegate ? "classroom_delegate" : (profile?.role ?? "student");
  const finalDisplayName =
    (delegate?.displayName ?? profile?.full_name ?? displayName ?? "משתתף")
      .trim()
      .slice(0, 80) || "משתתף";
  const identity = delegate
    ? `delegate:${delegate.id}`
    : (profile?.userId ??
      presenterIdentityOverride ??
      `guest-${Math.random().toString(36).substring(2, 9)}`);
  const settings =
    classroom.settings && typeof classroom.settings === "object"
      ? (classroom.settings as Record<string, unknown>)
      : {};
  const isPresenter = settings.presentationPresenterIdentity === identity;

  const isHidden = isAdmin && spectateMode === "invisible";
  const attendanceKey = delegate
    ? `delegate:${delegate.id}`
    : profile?.userId
      ? `user:${profile.userId}`
      : (guestAttendanceKey ?? `guest:${roomCode}:${identity}`);
  const attendanceRole = isHidden
    ? "hidden"
    : isCreatorTeacher
      ? "host"
      : isDelegate || isTeacher
        ? "cohost"
        : "participant";
  // A valid school account always uses its account rules, even on a banned
  // guest's device. Do not query fingerprint bans for accounts or delegates.
  const guestFingerprint = !profile && !delegate
    ? readGuestFingerprint(args.guestFingerprint) : undefined;
  args.onSecurityIdentity?.({
    accountId: profile?.userId,
    participantIdentity: identity,
    participantKey: attendanceKey,
    authenticationMethod: isDelegate
      ? "delegate"
      : profile
        ? "account"
        : "guest",
    accountTokenOutcome: accessToken
      ? profile
        ? "accepted"
        : "unverified"
      : "absent",
    role,
    isHost,
  });
  if (!isHost) {
    let isBlocked: boolean;
    try {
      isBlocked = await isClassroomParticipantBlocked(
        supabaseAdmin,
        classroom.id,
        attendanceKey,
      );
      if (!isBlocked && !profile && !delegate && guestFingerprint) {
        const fingerprints = await (args.guestFingerprintBans ??
          new ClassroomGuestFingerprintBans(supabaseAdmin)).forRoom(classroom.id);
        if (fingerprints.size > 0) {
          isBlocked = fingerprints.has(guestFingerprint);
        }
      }
    } catch (error) {
      if (error instanceof LiveKitTokenError) throw error;
      logger.error({
        protocol: "http",
        message: "Classroom participant admission check failed",
        context: {
          event: "CLASSROOM_PARTICIPANT_BLOCK_CHECK_FAILED",
          roomCode,
        },
        err: logError(error),
      });
      throw new LiveKitTokenError(
        "server_config",
        "לא ניתן לבדוק כרגע את הרשאת הכניסה לכיתה.",
      );
    }
    if (isBlocked) {
      throw new LiveKitTokenError(
        "classroom_blocked",
        "הוצאת מהכיתה ולא ניתן להצטרף אליה שוב.",
      );
    }
  }
  const publishSources = isHidden
    ? []
    : classroomPublishSourcesForRole(settings, isHost, isPresenter);
  const canDrawWhiteboard =
    isHost ||
    (await classroomWhiteboardAllowed(
      supabaseAdmin,
      classroom.id,
      attendanceKey,
      settings.allowWhiteboardDraw === true,
    ));

  const at = new AccessToken(apiKey, apiSecret, {
    identity,
    name: finalDisplayName,
    ttl: "4h",
    metadata: JSON.stringify({
      role,
      isHost,
      isPresenter,
      hidden: isHidden,
      spectateMode: spectateMode ?? "none",
      attendanceKey,
      attendanceRole,
      admissionId: args.admissionId,
      classroomHostKind: isDelegate ? "delegate" : isHost ? "staff" : undefined,
      classroomDelegateId: delegate?.id,
      canDrawWhiteboard,
      ...(guestFingerprint ? { guestFingerprint } : {}),
    }),
  });

  at.addGrant({
    roomJoin: true,
    room: livekitRoom,
    canPublish: !isHidden,
    canPublishSources: publishSources,
    canSubscribe: true,
    canPublishData: true,
    canUpdateOwnMetadata: false,
    roomAdmin: isHost,
    hidden: isHidden,
  });

  const token = await at.toJwt();
  return {
    token,
    serverUrl,
    livekitRoom,
    userId: identity,
    isHost,
    role,
    isDelegate,
    canPublishMicrophone: publishSources.includes(TrackSource.MICROPHONE),
    canPublishCamera: publishSources.includes(TrackSource.CAMERA),
    canPublishScreenShare: publishSources.includes(TrackSource.SCREEN_SHARE),
    canDrawWhiteboard,
    attendanceKey,
    attendanceRole,
    displayName: finalDisplayName,
    isHidden,
  };
}
