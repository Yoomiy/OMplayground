import { listRooms, type Room } from "./room";

export interface RecessSocketData {
  role?: string;
  grade?: string | null;
  gender?: "boy" | "girl";
  userId?: string;
}

export interface RecessIoShape {
  in(room: string): {
    fetchSockets(): Promise<{
      data: RecessSocketData;
      emit(event: string, payload: unknown): unknown;
      disconnect(close: boolean): void;
    }[]>;
  };
}

export interface RecessEndSweepDeps {
  io: RecessIoShape;
  isKidAllowed: (grade: string, gender: "boy" | "girl") => Promise<boolean>;
  invalidateAuth?: (userId: string) => void;
  refreshProfiles?: (userIds: string[]) => Promise<ReadonlyMap<string, {
    role: string; is_active: boolean; grade: string | null; gender: string;
  }>>;
  rooms?: () => Room<unknown>[];
  logError?: (message: string, err: unknown) => void;
}

export interface RecessSweepState {}

export function createRecessSweepState(): RecessSweepState {
  return {};
}

/** Class schedules may differ in one room, so evict only the affected kid. */
export async function recessEndSweep(
  _state: RecessSweepState,
  deps: RecessEndSweepDeps
): Promise<{ evictedUserIds: string[] }> {
  const evictedUserIds: string[] = [];
  for (const room of (deps.rooms ?? listRooms)()) {
    if (room.drawingContext?.boardMode === "classroom") continue;
    const sockets = await deps.io.in(`session:${room.sessionId}`).fetchSockets();
    let profiles;
    if (deps.refreshProfiles) {
      const ids = [...new Set(sockets.flatMap(({ data }) =>
        data.userId ? [data.userId] : []))];
      try {
        profiles = await deps.refreshProfiles(ids);
      } catch (error) {
        deps.logError?.("game access sweep failed to refresh profiles", error);
      }
    }
    for (const socket of sockets) {
      const { role, userId } = socket.data;
      const profile = userId ? profiles?.get(userId) : undefined;
      const authorityChanged = profile &&
        (profile.role !== role || profile.grade !== socket.data.grade || profile.gender !== socket.data.gender);
      try {
        if (profiles && userId && (!profile || !profile.is_active || authorityChanged)) {
          deps.invalidateAuth?.(userId);
          socket.emit("ROOM_EVENT", { sessionId: room.sessionId, kind: "ACCESS_REVOKED" });
        } else {
          const grade = profile ? profile.grade : socket.data.grade;
          const gender = profile ? profile.gender : socket.data.gender;
          if ((profile?.role ?? role) !== "kid") continue;
          if (grade && (gender === "boy" || gender === "girl") && await deps.isKidAllowed(grade, gender)) continue;
          socket.emit("ROOM_EVENT", { sessionId: room.sessionId, kind: "RECESS_ENDED" });
        }
        socket.disconnect(true);
        if (userId) evictedUserIds.push(userId);
      } catch (error) {
        deps.logError?.("recess sweep failed to evaluate class schedule", error);
      }
    }
  }
  return { evictedUserIds };
}
