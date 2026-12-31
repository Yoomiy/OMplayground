import type { ChessState } from "@playground/game-logic";
import type { Room } from "./room";

export const CHESS_RETURN_MS = 90_000;

export function timedChess(room: Room<unknown>) {
  if (room.gameKey !== "chess" || room.paused || !room.hasBeenActive) return;
  const state = room.state as ChessState;
  if (state.status === "playing" && state.timeControl?.mode === "timed" && state.clocks)
    return state;
}

function nextDeadline(room: Room<unknown>) {
  const state = timedChess(room);
  if (!state?.clocks || !room.players.size) return;
  const flag = state.lastTickAt == null ? Infinity : state.lastTickAt + state.clocks[state.next];
  const absence = room.chessAbsence;
  if (absence && absence.until < flag)
    return { at: absence.until, reason: "abandonment" as const, loser: absence.seat };
  if (Number.isFinite(flag))
    return { at: flag, reason: "timeout" as const, loser: state.next };
}

// Resolve the earliest deadline even when the event loop processes both late.
export function adjudicateChess(room: Room<unknown>, now = Date.now()) {
  const due = nextDeadline(room);
  if (!due || now < due.at) return;
  const state = room.state as ChessState;
  const timing = room.chessAbsence && chessTiming(room, room.chessAbsence.userId, due.at);
  const winner = due.loser === "w" ? "b" : "w";
  const elapsed = state.lastTickAt == null ? 0 : Math.max(0, due.at - state.lastTickAt);
  const clocks = { ...state.clocks! };
  clocks[state.next] = Math.max(0, clocks[state.next] - elapsed);
  room.state = {
    ...state, status: "won", winner, lastTickAt: null, clocks, drawOfferFrom: null,
    timeoutWinner: due.reason === "timeout" ? winner : null,
    abandoned: due.reason === "abandonment"
  };
  room.chessAbsence = undefined;
  return { reason: due.reason, winner, timing };
}

const timers = new WeakMap<Room<unknown>, ReturnType<typeof setTimeout>>();

// One wakeup per running room. Moves and pauses replace the previous wakeup.
export function scheduleChess(room: Room<unknown>, wake: () => void) {
  if (room.gameKey !== "chess") return;
  clearTimeout(timers.get(room));
  timers.delete(room);
  const due = nextDeadline(room);
  if (!due) return;
  const timer = setTimeout(() => {
    if (timers.get(room) !== timer) return;
    timers.delete(room);
    wake();
  }, Math.max(0, Math.min(2_147_483_647, due.at - Date.now())));
  timer.unref();
  timers.set(room, timer);
}

export function chessDeparture(reason: string) {
  if (reason === "server namespace disconnect" || reason === "server shutting down") return "server";
  if (reason === "client namespace disconnect") return "client";
  if (reason === "ping timeout" || reason === "transport error" || reason === "transport close") return "transport";
  return "unknown";
}
export type ChessDeparture = ReturnType<typeof chessDeparture> | "explicit";

export function chessTiming(room: Room<unknown>, userId: string, now = Date.now()) {
  const state = timedChess(room);
  const seat = state?.seats?.[userId];
  if (!seat || !state?.clocks) return;
  const playerTurn = state.next === seat;
  const elapsed = playerTurn && state.lastTickAt != null ? Math.max(0, now - state.lastTickAt) : 0;
  const absent = room.chessAbsence;
  return {
    playerTurn, remainingMs: Math.max(0, state.clocks[seat] - elapsed),
    ...(absent?.userId === userId ? {
      departure: absent.departure,
      disconnectedMs: Math.max(0, now - (absent.until - CHESS_RETURN_MS)),
    } : {}),
  };
}
