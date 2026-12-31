import { chessModule } from "@playground/game-logic";
import { adjudicateChess, scheduleChess, chessTiming, chessDeparture } from "./chessDeadlines";
import { applyIntent, assignPlayer, deleteRoom, freezeChessClock, getOrCreateRoom,
  removePlayerFromRoom, restartChessClock } from "./room";

const id = "chess-deadline";
function game(ms = 180000) {
  const room = getOrCreateRoom(id, {
    gameId: "chess", gameKey: "chess", module: chessModule, gender: "boy", hostId: "white"
  });
  assignPlayer(room, "white", "White");
  assignPlayer(room, "black", "Black");
  if (ms) expect(applyIntent(room, "white", {
    type: "set_time_control", timeControl: { mode: "timed", initialMs: ms }
  }).ok).toBe(true);
  return room;
}
beforeEach(() => { jest.useFakeTimers().setSystemTime(1000000); });
afterEach(() => { deleteRoom(id); jest.useRealTimers(); });

test("a disconnected host retains the seat, Black moves and the host returns to the new position", () => {
  const room = game();
  expect(applyIntent(room, "white", { from: "e2", to: "e4" }).ok).toBe(true);
  expect(removePlayerFromRoom(id, "white", true).newHostId).toBeUndefined();
  expect(room.hostId).toBe("white");
  expect(assignPlayer(room, "other", "Other")).toMatchObject({ error: { code: "ROOM_FULL" } });
  const expired = jest.fn();
  scheduleChess(room, expired);
  jest.advanceTimersByTime(5000);
  expect(applyIntent(room, "black", { from: "e7", to: "e5" }).ok).toBe(true);
  expect(room.state.clocks?.b).toBe(175000);
  scheduleChess(room, expired);
  jest.advanceTimersByTime(84000);
  expect(assignPlayer(room, "white", "White")).toHaveProperty("player");
  room.chessAbsence = undefined;
  scheduleChess(room, expired);
  jest.advanceTimersByTime(2000);
  expect(expired).not.toHaveBeenCalled();
  expect(room.state.history).toHaveLength(2);
  expect(room.state.next).toBe("w");
  expect(applyIntent(room, "white", { type: "check_timeout" }).ok).toBe(true);
  expect(room.state.clocks?.w).toBe(94000);
});

test("abandonment before the first move works without client actions", () => {
  const room = game();
  removePlayerFromRoom(id, "black", true);
  const wake = jest.fn(() => adjudicateChess(room));
  scheduleChess(room, wake);
  jest.advanceTimersByTime(89999);
  expect(wake).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(wake).toHaveReturnedWith(expect.objectContaining({ winner: "w", reason: "abandonment",
    timing: { remainingMs: 180000, playerTurn: false, disconnectedMs: 90000, departure: "unknown" } }));
  expect(room.state).toMatchObject({ status: "won", abandoned: true, timeoutWinner: null });
  expect(adjudicateChess(room)).toBeUndefined();
});

test.each([60000, 90000, 180000])("earlier deadline wins even if both passed, clock %i", ms => {
  const room = game(ms);
  applyIntent(room, "white", { from: "e2", to: "e4" });
  removePlayerFromRoom(id, "white", true);
  jest.advanceTimersByTime(181000);
  expect(adjudicateChess(room)).toMatchObject(ms <= 90000
    ? { winner: "w", reason: "timeout" } : { winner: "b", reason: "abandonment" });
  expect(room.state.clocks?.b).toBe(Math.max(0, ms - 90000));
});

test("server flags an active clock without a client check, including after pause and resume", () => {
  const room = game(60000);
  applyIntent(room, "white", { from: "e2", to: "e4" });
  const wake = jest.fn(() => adjudicateChess(room));
  scheduleChess(room, wake);
  jest.advanceTimersByTime(5000);
  freezeChessClock(room);
  room.paused = true;
  scheduleChess(room, wake);
  jest.advanceTimersByTime(90000);
  expect(wake).not.toHaveBeenCalled();
  restartChessClock(room);
  room.paused = false;
  scheduleChess(room, wake);
  jest.advanceTimersByTime(55000);
  expect(wake).toHaveReturnedWith({ winner: "w", reason: "timeout" });
  expect(room.state.timeoutWinner).toBe("w");
});

test("both gone cancels abandonment and allows the remaining time to be saved", () => {
  const room = game();
  applyIntent(room, "white", { from: "e2", to: "e4" });
  removePlayerFromRoom(id, "white", true);
  const wake = jest.fn();
  scheduleChess(room, wake);
  jest.advanceTimersByTime(35000);
  expect(removePlayerFromRoom(id, "black", true).roomEmpty).toBe(true);
  expect(room.chessAbsence).toBeUndefined();
  freezeChessClock(room);
  scheduleChess(room, wake);
  jest.advanceTimersByTime(180000);
  expect(wake).not.toHaveBeenCalled();
  expect(room.state.clocks?.b).toBe(145000);
});

test.each([[0, true], [60000, false]] as const)("untimed play or forced departure opens no reservation (%i, %s)", (ms, allowed) => {
  const room = game(ms);
  removePlayerFromRoom(id, "white", allowed);
  expect(room.chessAbsence).toBeUndefined();
  expect(room.hostId).toBe("black");
});

test("measures the absent player's live clock across an opponent move without ticking state", () => {
  const room = game();
  expect(chessTiming(room, "black")).toEqual({ playerTurn: false, remainingMs: 180000 });
  removePlayerFromRoom(id, "black", true, chessDeparture("ping timeout"));
  jest.advanceTimersByTime(5000);
  applyIntent(room, "white", { from: "e2", to: "e4" });
  jest.advanceTimersByTime(7000);
  expect(chessTiming(room, "black")).toEqual({
    playerTurn: true, remainingMs: 173000, disconnectedMs: 12000, departure: "transport",
  });
  expect(room.state.clocks?.b).toBe(180000);
  expect(chessDeparture("server namespace disconnect")).toBe("server");
  expect(chessDeparture("client namespace disconnect")).toBe("client");
  expect(chessDeparture("other")).toBe("unknown");
});
