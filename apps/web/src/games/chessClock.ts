import { serverClock } from "@/lib/serverClock";

export function chessTimeRemaining(serverMs: number, lastTickAt: number, started: number) {
  const now = serverClock.now();
  // Until synchronized, tick from the received balance. A fast wall clock
  // must never trigger a timeout check immediately on joining a game.
  const elapsed = now === undefined ? performance.now() - started : now - lastTickAt;
  return Math.max(0, serverMs - Math.max(0, elapsed));
}
