import { afterEach, expect, it, vi } from "vitest";
import { createSoloSaveQueue } from "./soloSaveQueue";
import type { SoloGameSave, UpsertSoloGameSaveInput } from "./soloGameSaves";

const expired = { code: "PGRST303", message: "JWT expired", status: 401 };
const input = (state: number): UpsertSoloGameSaveInput => ({ kidId: "a", gameKey: "game", state });
function setup() {
  const deps = {
    write: vi.fn(async (_input: UpsertSoloGameSaveInput): Promise<SoloGameSave | null> => null),
    remove: vi.fn(async () => {}),
    saved: vi.fn(),
    warning: vi.fn(),
    recover: vi.fn(async (_token: string): Promise<string | undefined> => undefined)
  };
  const queue = createSoloSaveQueue(deps);
  queue.updateToken("old");
  return { queue, ...deps };
}
afterEach(() => vi.useRealTimers());

it("holds 103 snapshots behind one expired write and resumes with the newest only", async () => {
  const { queue, write, recover, warning } = setup();
  write.mockRejectedValueOnce(expired);
  const saves = Array.from({ length: 103 }, (_, i) => queue.save(input(i)));
  await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
  queue.updateToken("old");
  queue.resume();
  expect(write).toHaveBeenCalledOnce();
  expect(warning).toHaveBeenLastCalledWith(true);
  queue.updateToken("new");
  await Promise.all(saves);
  expect(write.mock.calls.map(([value]) => value.state)).toEqual([0, 102]);
  expect(warning).toHaveBeenLastCalledWith(false);
});

it("uses a recovered token and preserves snapshot/checkpoint order", async () => {
  const { queue, write, recover } = setup();
  write.mockRejectedValueOnce(expired);
  recover.mockResolvedValueOnce("new");
  await Promise.all([queue.save(input(1)), queue.save({ ...input(2), saveKind: "checkpoint" }), queue.save(input(3))]);
  expect(write.mock.calls.map(([value]) => value.state)).toEqual([1, 1, 2, 3]);
  expect(recover).toHaveBeenCalledOnce();
});

it("waits for a session change if a fresh token is also rejected", async () => {
  const { queue, write, recover } = setup();
  recover.mockResolvedValue("new");
  write.mockRejectedValueOnce(expired).mockRejectedValueOnce(expired);
  const done = queue.save(input(1));
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(recover).toHaveBeenCalledOnce();
  queue.updateToken("next");
  await done;
});

it("serializes deletion after a started write and drops pre-reset progress", async () => {
  const { queue, write, remove, saved } = setup();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }));
  const old = queue.save(input(0));
  const stale = queue.save(input(1));
  const reset = queue.clear();
  const fresh = queue.save(input(2));
  expect(remove).not.toHaveBeenCalled();
  finish();
  await Promise.all([reset, fresh]);
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
  await expect(stale).rejects.toMatchObject({ name: "AbortError" });
  expect(write.mock.calls.map(([value]) => value.state)).toEqual([0, 2]);
  expect(remove.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[1]);
  expect(saved).toHaveBeenCalledTimes(2);
});

it("discards work on account or game change during refresh", async () => {
  const { queue, write, recover, saved } = setup();
  write.mockRejectedValueOnce(expired);
  let finish!: () => void;
  recover.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("fresh"); }));
  const pending = queue.save(input(1));
  await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
  queue.close();
  finish();
  queue.updateToken("another-account");
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(write).toHaveBeenCalledOnce();
  expect(saved).not.toHaveBeenCalled();
});

it("backs off offline and flushes the latest snapshot on online", async () => {
  vi.useFakeTimers();
  const { queue, write } = setup();
  write.mockRejectedValueOnce({ status: 0 });
  const first = queue.save(input(1));
  await vi.advanceTimersByTimeAsync(1000);
  const second = queue.save(input(2));
  expect(write).toHaveBeenCalledOnce();
  queue.resume();
  await Promise.all([first, second]);
  await vi.advanceTimersByTimeAsync(30000);
  expect(write.mock.calls.map(([value]) => value.state)).toEqual([1, 2]);
});

it("surfaces permission failures without refreshing or retrying", async () => {
  const { queue, write, recover } = setup();
  write.mockRejectedValueOnce({ code: "42501", status: 403 });
  await expect(queue.save(input(1))).rejects.toMatchObject({ code: "42501" });
  expect(recover).not.toHaveBeenCalled();
});

it("does not acknowledge a late drawing snapshot after leaving the game", async () => {
  const { queue, write } = setup();
  queue.close();
  await expect(queue.save(input(1))).rejects.toMatchObject({ name: "AbortError" });
  expect(write).not.toHaveBeenCalled();
});

it("keeps the newest checkpoint when refresh fails and another tab later restores auth", async () => {
  const { queue, recover, write } = setup();
  write.mockRejectedValueOnce(expired);
  recover.mockRejectedValueOnce(new Error("offline"));
  const first = queue.save({ ...input(1), saveKind: "checkpoint" });
  await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
  const last = queue.save({ ...input(2), saveKind: "checkpoint" });
  expect(write).toHaveBeenCalledOnce();
  queue.updateToken("other-tab");
  await Promise.all([first, last]);
  expect(write.mock.calls.map(([value]) => value.state)).toEqual([1, 2]);
});
