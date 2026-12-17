import { DisconnectReason, RoomEvent, type Room } from "livekit-client";

// LiveKit owns transient retries. Only its terminal disconnect releases the join UI.
export function observeClassroomConnection(room: Room, callbacks: {
  current: () => boolean;
  reconnecting: (active: boolean) => void;
  recovered: () => void;
  disconnected: (reason?: DisconnectReason) => void;
}) {
  const interrupted = () => {
    if (callbacks.current()) callbacks.reconnecting(true);
  };
  room.on(RoomEvent.SignalReconnecting, interrupted);
  room.on(RoomEvent.Reconnecting, interrupted);
  room.on(RoomEvent.Reconnected, () => {
    if (!callbacks.current()) return;
    callbacks.reconnecting(false);
    callbacks.recovered();
  });
  room.on(RoomEvent.Disconnected, reason => {
    if (!callbacks.current()) return;
    callbacks.reconnecting(false);
    callbacks.disconnected(reason);
  });
}

export function classroomDisconnectMessage(reason?: DisconnectReason) {
  return reason === DisconnectReason.DUPLICATE_IDENTITY
    ? "החשבון מחובר לכיתה בחלון אחר. סגרו אותו לפני הצטרפות מחדש."
    : "החיבור לכיתה נותק. בדקו את החיבור ונסו להצטרף מחדש.";
}
