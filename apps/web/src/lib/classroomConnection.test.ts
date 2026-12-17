import { EventEmitter } from "node:events";
import { DisconnectReason, RoomEvent, type Room } from "livekit-client";
import { expect, it, vi } from "vitest";
import { classroomDisconnectMessage, observeClassroomConnection } from "./classroomConnection";

function fixture() {
  const room = new EventEmitter();
  const callbacks = {
    current: vi.fn(() => true), reconnecting: vi.fn(), recovered: vi.fn(), disconnected: vi.fn()
  };
  observeClassroomConnection(room as unknown as Room, callbacks);
  return { room, ...callbacks };
}

it.each([RoomEvent.SignalReconnecting, RoomEvent.Reconnecting])("keeps the room through %s", event => {
  const f = fixture();
  f.room.emit(event);
  expect(f.reconnecting).toHaveBeenCalledWith(true);
  expect(f.disconnected).not.toHaveBeenCalled();
  f.room.emit(RoomEvent.Reconnected);
  expect(f.reconnecting).toHaveBeenLastCalledWith(false);
  expect(f.recovered).toHaveBeenCalledOnce();
});

it("forwards terminal disconnects and ignores callbacks from a previous room", () => {
  const f = fixture();
  f.room.emit(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY);
  expect(f.disconnected).toHaveBeenCalledWith(DisconnectReason.DUPLICATE_IDENTITY);
  expect(classroomDisconnectMessage(DisconnectReason.DUPLICATE_IDENTITY)).toContain("חלון אחר");
  f.current.mockReturnValue(false);
  f.room.emit(RoomEvent.Reconnected);
  f.room.emit(RoomEvent.Disconnected, DisconnectReason.ROOM_DELETED);
  expect(f.disconnected).toHaveBeenCalledOnce();
  expect(f.recovered).not.toHaveBeenCalled();
});
