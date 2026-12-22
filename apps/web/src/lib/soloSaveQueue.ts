import { transientSaveStatus } from "./soloSaveRetry";
import type { createRecoveryTracker } from "@/utils/flowDiagnostics";
import { feedbackRecorder } from "@/utils/feedbackHistory";
import type { SoloGameSave, UpsertSoloGameSaveInput } from "./soloGameSaves";

type Tracker = ReturnType<typeof createRecoveryTracker>;
type Input = UpsertSoloGameSaveInput;
const SERVER_RETRY_MS = [2000, 4000, 8000];

type Job = {
  serverRetries: number;
  input: Input | null;
  done: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

function job(input: Input | null): Job {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  // Iframe callers fire and forget. Drawing callers still await the original promise.
  void done.catch(() => {});
  return { input, done, resolve, reject, serverRetries: 0 };
}

function cancelledSave() {
  const item = job(null);
  item.reject(new DOMException("Save cancelled", "AbortError"));
  return item.done;
}

export function createSoloSaveQueue(options: {
  write: (input: Input) => Promise<SoloGameSave | null>;
  remove: () => Promise<void>;
  recover: (rejectedToken: string) => Promise<string | undefined>;
  saved: (row: SoloGameSave | null) => void;
  warning: (visible: boolean) => void;
  diagnostics?: {
    persistence: (operation: "solo_write" | "solo_delete", reason: "expired" | "network" | "rejected") => Tracker;
    auth: Tracker;
  };
}) {
  const pending: Job[] = [];
  const record = feedbackRecorder();
  let saveFailed = false;
  let persistence: Tracker | undefined;
  const auth = options.diagnostics?.auth;
  let authPending = false;
  function finishRecovery(status: "recovered" | "failed" | "cancelled" | "unconfirmed") {
    persistence?.finish(status);
    persistence = undefined;
    if (authPending) auth?.finish(status);
    authPending = false;
    saveFailed = false;
  }
  let running = false;
  let closed = false;
  let token = "";
  let rejected: string | undefined;
  let triedRefresh = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 2000;
  let waitingForServer = false;

  function cancel() {
    finishRecovery("cancelled");
    waitingForServer = false;
    clearTimeout(retry);
    retry = undefined;
    for (const item of pending.splice(0)) item.reject(new DOMException("Save cancelled", "AbortError"));
  }

  function mergeSupersededWrite() {
    const [first, next] = pending;
    if (first?.input && next?.input &&
        (first.input.saveKind ?? "snapshot") === (next.input.saveKind ?? "snapshot")) {
      pending.shift();
      next.serverRetries = first.serverRetries;
      void next.done.then(first.resolve, first.reject);
    }
  }

  function updateToken(next: string) {
    if (closed || !next || next === token) return;
    token = next;
    if (authPending && token !== rejected) auth?.progress("replacement");
    void drain();
  }

  async function drain() {
    if (closed || running || retry !== undefined || !pending.length || rejected === token) return;
    running = true;
    const current = pending[0];
    const input = current.input;
    const sentToken = token;
    try {
      let row: SoloGameSave | null = null;
      if (input) row = await options.write(input);
      else await options.remove();
      if (pending[0] !== current) return;
      triedRefresh = false;
      rejected = undefined;
      delay = 2000;
      pending.shift();
      if (saveFailed) {
        // Only the failed head (or its coalesced successor) can settle this recovery.
        if (!input || row) record("save_recovered");
        finishRecovery(input && !row ? "unconfirmed" : "recovered");
      }
      options.saved(row);
      current.resolve();
      if (!pending.length) options.warning(false);
    } catch (error) {
      if (pending[0] !== current) return;
      if (!saveFailed) record("save_failed");
      saveFailed = true;
      options.warning(true);
      const { code, message, status } = (error ?? {}) as { code?: string; message?: string; status?: number };
      const expired = code === "PGRST303" && /jwt expired/i.test(message ?? "");
      persistence ??= options.diagnostics?.persistence(input ? "solo_write" : "solo_delete",
        expired ? "expired" : status === 0 ? "network" : "rejected");
      persistence?.begin("", expired);
      if (expired) {
        authPending = true;
        auth?.begin();
        rejected = sentToken;
        if (token === sentToken && !triedRefresh) {
          triedRefresh = true;
          record("auth_recovery");
          const next = await options.recover(sentToken).catch(() => undefined);
          if (token === sentToken && next && !closed) updateToken(next);
          if (pending[0] !== current || closed) return;
          record(token !== sentToken ? "auth_refreshed" : "auth_waiting");
        }
        if (token === sentToken) auth?.progress("waiting");
        mergeSupersededWrite();
      } else if (input && transientSaveStatus(status) && current.serverRetries < SERVER_RETRY_MS.length) {
        const wait = SERVER_RETRY_MS[current.serverRetries++];
        mergeSupersededWrite();
        waitingForServer = true;
        retry = setTimeout(() => {
          waitingForServer = false;
          resume();
        }, wait);
      } else if (input && status === 0) {
        mergeSupersededWrite();
        retry = setTimeout(resume, delay);
        delay = Math.min(delay * 2, 30000);
      } else {
        finishRecovery("failed");
        pending.shift();
        current.reject(error);
      }
    } finally {
      running = false;
      void drain();
    }
  }

  function resume() {
    // A browser online event should only accelerate transport retries.
    if (waitingForServer) return;
    clearTimeout(retry);
    retry = undefined;
    void drain();
  }

  return {
    updateToken,
    resume,
    save(input: Input) {
      if (closed) return cancelledSave();
      // Only replace queued writes of the same kind. A checkpoint is an ordering boundary.
      const last = pending[pending.length - 1];
      if (last?.input && (!running || last !== pending[0]) &&
          (last.input.saveKind ?? "snapshot") === (input.saveKind ?? "snapshot")) {
        last.input = input;
        return last.done;
      }
      const item = job(input);
      pending.push(item);
      void drain();
      return item.done;
    },
    clear() {
      if (closed) return cancelledSave();
      cancel();
      const item = job(null);
      pending.push(item);
      void drain();
      return item.done;
    },
    close() {
      closed = true;
      cancel();
    }
  };
}
