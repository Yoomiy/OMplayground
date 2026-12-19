import type { ActivitySample } from "@playground/game-logic";

type Sample = ActivitySample & { seq: number; at: number };
export type Batch = (ActivitySample & { seq: number; age: number })[];

// One writer per document. Relative ages keep the database clock authoritative.
export function activityQueue(
  send: (
    batch: Batch,
    delivery: { failures: number; dropped: number },
  ) => Promise<void>,
  warn: (reason: string) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: Sample | undefined;
  let pending: Sample[] = [];
  const delivery = { failures: 0, dropped: 0 };
  let seq = 0,
    failures = 0,
    busy = false,
    urgent = false;
  function schedule(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(flush, ms);
  }
  async function flush() {
    if (busy || !last) return;
    clearTimeout(timer);
    busy = true;
    urgent = false;
    if (!pending.length) pending.push({ ...last, seq: ++seq, at: Date.now() });
    const batch = pending;
    pending = [];
    try {
      const now = Date.now();
      await send(
        batch.map(({ at, ...item }) => ({
          ...item,
          age: Math.max(0, now - at),
        })),
        { ...delivery },
      );
      failures = 0;
    } catch {
      failures++;
      delivery.failures++;
      if (failures === 1) warn("delivery");
      if (failures < 4) {
        delivery.dropped += Math.max(0, batch.length + pending.length - 32);
        pending = [...batch, ...pending].slice(-32);
      } else {
        delivery.dropped += batch.length + pending.length;
        warn("dropped");
        pending = [];
      }
    } finally {
      busy = false;
      if (pending.length)
        schedule(urgent ? 0 : 30000 * 2 ** Math.min(failures, 3));
      else if (last.state !== "exit") {
        // The server subtracts sample age from receipt time. Backoff and the
        // batch delay already used part of the six-minute connection lease.
        const elapsed = failures
          ? 0
          : Math.max(0, Date.now() - batch[batch.length - 1].at);
        schedule(Math.max(0, 300000 + Math.random() * 10000 - elapsed));
      }
    }
  }
  return (sample: ActivitySample, immediate = false) => {
    if (
      last &&
      last.state === sample.state &&
      last.game === sample.game &&
      last.room === sample.room &&
      last.boundary === sample.boundary
    )
      return;
    last = { ...sample, seq: ++seq, at: Date.now() };
    if (pending.length === 32) {
      pending.shift();
      delivery.dropped++;
      warn("overflow");
    }
    pending.push(last);
    urgent ||= immediate;
    if (immediate) void flush();
    else if (pending.length === 1 && !busy) schedule(30000);
  };
}
