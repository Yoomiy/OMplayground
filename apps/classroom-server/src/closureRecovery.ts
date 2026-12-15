/** The service runs this every five seconds and prevents overlapping sweeps. */
export function createClosureRecovery(claim: () => Promise<{ claimed: boolean } | undefined>) {
  let idleTicks = 0;
  let retryUntil = 0;

  // A failed step can schedule a retry up to 30s out. A failed RPC may
  // leave a 60s claim behind. Keep checking through both windows.
  function wake() {
    retryUntil = Date.now() + 60_000;
    idleTicks = 0;
  }

  async function sweep() {
    if (idleTicks > 0) {
      idleTicks--;
      return;
    }
    const started = Date.now();
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const job = await claim();
        if (!job) return;
        if (!job.claimed) {
          // A slow check has already consumed at least one tick.
          if (started >= retryUntil && Date.now() - started < 5000) idleTicks = 2;
          return;
        }
        wake();
      }
    } catch (error) {
      wake();
      throw error;
    }
  }
  return { wake, sweep };
}
