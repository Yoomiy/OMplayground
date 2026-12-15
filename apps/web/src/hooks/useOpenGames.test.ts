import { afterEach, expect, it, vi } from "vitest";
import { applyOpenGameUpdate, type OpenGameRow } from "./useOpenGames";
import { freshSessionPresence } from "@/lib/sessionPresence";

vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/utils/telemetry", () => ({ reportCaughtError: vi.fn() }));

const time = (seconds: number) => new Date(seconds * 1000).toISOString();
const room: OpenGameRow = {
  id: "room", game_id: "world", host_id: "host", host_name: "Host",
  player_ids: ["host"], player_names: ["Host"], connected_player_names: ["Host"],
  status: "playing", is_open: true, gender: "boy", host_grade: null,
  games: { name_he: "Test", game_url: "minecraft", max_players: 10 },
  created_at: time(0), last_activity: time(0), voxel_presence_expires_at: time(15),
};
const renewal = (at: number) => ({ ...room, last_activity: time(at), voxel_presence_expires_at: time(at + 15) });
afterEach(() => { vi.useRealTimers(); });

it("keeps an unchanged roster visible through the first expiry and expires it after missed renewals", () => {
  vi.useFakeTimers();
  let rows = [room];
  for (let second = 1; second <= 35; second++) {
    vi.setSystemTime(second * 1000);
    if (second <= 20 && second % 5 === 0) rows = applyOpenGameUpdate(rows, renewal(second), "viewer");
    if (second === 14) expect(applyOpenGameUpdate(rows, renewal(5), "viewer")).toBe(rows);
    rows = rows.map(row => freshSessionPresence(row));
    expect(rows[0].connected_player_names).toEqual(second < 35 ? ["Host"] : []);
  }
});

it("honors explicit exits and ignores older renewals arriving after a departure", () => {
  vi.useFakeTimers();
  vi.setSystemTime(11000);
  const left = applyOpenGameUpdate([room], {
    ...renewal(10), connected_player_names: [], voxel_presence_expires_at: null,
  }, "viewer");
  expect(left[0].connected_player_names).toEqual([]);
  expect(applyOpenGameUpdate(left, renewal(5), "viewer")).toBe(left);
  expect(applyOpenGameUpdate(left, { ...room, is_open: false }, "viewer")).toEqual([]);
  expect(applyOpenGameUpdate(left, { ...room, player_ids: ["viewer"] }, "viewer")).toEqual([]);
  expect(applyOpenGameUpdate(left, { ...room, status: "completed" }, "viewer")).toEqual([]);
});
