import { createClosureRecovery } from "./closureRecovery";

afterEach(() => { jest.useRealTimers(); });

test("empty queues skip two ticks, but a local close wakes the next tick through the claim deadline", async () => {
  jest.useFakeTimers();
  const claim = jest.fn().mockResolvedValue({ claimed: false });
  const recovery = createClosureRecovery(claim);
  await recovery.sweep();
  for (let i = 0; i < 3; i++) {
    jest.advanceTimersByTime(5000);
    await recovery.sweep();
    expect(claim).toHaveBeenCalledTimes(i === 2 ? 2 : 1);
  }
  recovery.wake();
  for (let i = 0; i < 12; i++) {
    jest.advanceTimersByTime(5000);
    await recovery.sweep();
  }
  expect(claim).toHaveBeenCalledTimes(14);
  await recovery.sweep();
  expect(claim).toHaveBeenCalledTimes(14);
});

test("claimed work and failures keep retries fast and sweeps remain bounded", async () => {
  const claim = jest.fn().mockResolvedValue({ claimed: true });
  const recovery = createClosureRecovery(claim);
  await recovery.sweep();
  expect(claim).toHaveBeenCalledTimes(10);
  claim.mockResolvedValue({ claimed: false });
  await recovery.sweep();
  await recovery.sweep();
  expect(claim).toHaveBeenCalledTimes(12);
  const unavailable = jest.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ claimed: false });
  const retry = createClosureRecovery(unavailable);
  await expect(retry.sweep()).rejects.toThrow("offline");
  await retry.sweep();
  await retry.sweep();
  expect(unavailable).toHaveBeenCalledTimes(3);
});

test("an empty response arriving after a local close cannot put recovery back to sleep", async () => {
  let done!: () => void;
  const claim = jest.fn().mockImplementationOnce(() => new Promise(resolve => {
    done = () => resolve({ claimed: false });
  })).mockResolvedValue({ claimed: false });
  const recovery = createClosureRecovery(claim);
  const pending = recovery.sweep();
  recovery.wake();
  done();
  await pending;
  await recovery.sweep();
  expect(claim).toHaveBeenCalledTimes(2);
});

test("a slow empty check does not skip more ticks", async () => {
  jest.useFakeTimers();
  const claim = jest.fn().mockResolvedValue({ claimed: false });
  const recovery = createClosureRecovery(claim);
  const pending = recovery.sweep();
  jest.advanceTimersByTime(6000);
  await pending;
  await recovery.sweep();
  expect(claim).toHaveBeenCalledTimes(2);
});
