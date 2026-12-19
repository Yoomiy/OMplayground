// Every producer uses these states. SQL admission and dashboard labels are contract-tested.
export const playgroundStates = [
  "home",
  "inbox",
  "profile",
  "loading",
  "failed",
  "waiting",
  "playing",
  "watching",
  "paused",
  "finished",
  "away",
  "exit",
] as const;
export type PlaygroundState = (typeof playgroundStates)[number];
export type RoomActivity = Extract<
  PlaygroundState,
  | "failed"
  | "loading"
  | "waiting"
  | "playing"
  | "watching"
  | "paused"
  | "finished"
>;
export type ActivitySample = {
  state: PlaygroundState;
  room?: string;
  game?: string;
  boundary?: boolean;
};
export function roomActivity(view: {
  observer: boolean;
  paused: boolean;
  waiting: boolean;
  ended: boolean;
}): RoomActivity {
  return view.ended
    ? "finished"
    : view.observer
      ? "watching"
      : view.paused
        ? "paused"
        : view.waiting
          ? "waiting"
          : "playing";
}
