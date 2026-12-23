import { sharedNow } from "@/lib/serverClock";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import { supabase } from "@/lib/supabase";
import type { User } from "@supabase/supabase-js";
import {
  accessAfterCheck,
  getPlaygroundAccessSnapshot,
  temporaryAccessFailure,
  RECESS_RECHECK_MS,
  type PlaygroundAccessResult,
} from "@/lib/recessAccess";

const ACCESS_RECONCILE_MS = 120_000;
const ACCESS_RECONCILE_JITTER_MS = 30_000;
const RECESS_BOUNDARY_JITTER_MS = 5000;

export function usePlaygroundAccess(user: User | null) {
  const userId = user?.id ?? null;
  const [state, setState] = useState<{
    userId: string;
    result: PlaygroundAccessResult;
    reopenedAt: number | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [usingLegacy, setUsingLegacy] = useState(false);
  const scope = useRef(userId);
  scope.current = userId;
  const sequence = useRef(0);
  const recoveryRef = useRef<ReturnType<typeof createRealtimeRefresh> | null>(null);
  const cutoffRead = useRef<number>();
  const pending = useRef<{ userId: string; promise: Promise<boolean> } | null>(
    null,
  );
  const result = state?.userId === userId ? state.result : null;
  const refresh = useCallback((): Promise<boolean> => {
    if (!userId) return Promise.resolve(false);
    if (pending.current?.userId === userId) return pending.current.promise;
    const request = ++sequence.current;
    setLoading(true);
    const promise = (async () => {
      let next: PlaygroundAccessResult;
      try {
        const checked = await getPlaygroundAccessSnapshot(userId, legacyPolling("access"));
        next = checked.result;
        if (scope.current === userId && sequence.current === request) setUsingLegacy(checked.legacy);
      } catch {
        next = {
          allowed: false,
          reason: "profile_error",
          message: "לא ניתן לבדוק כרגע את החיבור. ננסה שוב בקרוב.",
        };
      }
      if (scope.current !== userId || sequence.current !== request) return false;
      const checkedAt = Date.now();
      setState((previous) => {
        const current = previous?.userId === userId ? previous : null;
        const result = accessAfterCheck(current?.result ?? null, next);
        const wasOutsideRecess = current?.result.allowed === false
          && current.result.reason === "outside_recess";
        let reopenedAt = null;
        if (result.allowed && result.role === "kid") {
          reopenedAt = wasOutsideRecess ? checkedAt : current?.reopenedAt ?? null;
        }
        return { userId, result, reopenedAt };
      });
      setLoading(false);
      return !temporaryAccessFailure(next);
    })().finally(() => {
      if (pending.current?.promise === promise) pending.current = null;
    });
    pending.current = { userId, promise };
    return promise;
  }, [userId]);

  const closeRecess = useCallback(() => {
    if (!userId || scope.current !== userId) return;
    sequence.current++;
    pending.current = null;
    setLoading(false);
    setState({
      userId,
      result: { allowed: false, role: "kid", reason: "outside_recess", message: "ההפסקה הסתיימה" },
      reopenedAt: null,
    });
  }, [userId]);

  useEffect(() => {
    setState((previous) => (previous?.userId === userId ? previous : null));
    if (!userId) {
      setLoading(false);
      return;
    }
    const recovery = createRealtimeRefresh("access", refresh, 5000);
    recoveryRef.current = recovery;
    const channels = [`playground-access:${userId}`, "playground-access-school"];
    const subscribed = new Set<string>();
    for (const topic of channels) recovery.subscribe(() => supabase.channel(topic, { config: { private: true } })
      .on("broadcast", { event: "invalidate" }, recovery.refresh), (status) => {
        if (status === "SUBSCRIBED") subscribed.add(topic);
        else subscribed.delete(topic);
        if (subscribed.size === channels.length || status !== "SUBSCRIBED") recovery.status(status);
      });
    recovery.refresh();
    window.addEventListener("playground-access-changed", recovery.snapshot);
    return () => {
      window.removeEventListener("playground-access-changed", recovery.snapshot);
      sequence.current++;
      pending.current = null;
      window.clearTimeout(cutoffRead.current);
      recoveryRef.current = null;
      recovery.dispose();
    };
  }, [refresh, userId]);
  useEffect(() => {
    if (!userId) return;
    let timer: number;
    const schedule = () => {
      const delay = usingLegacy
        ? RECESS_RECHECK_MS
        : ACCESS_RECONCILE_MS + Math.random() * ACCESS_RECONCILE_JITTER_MS;
      timer = window.setTimeout(() => {
        recoveryRef.current?.snapshot();
        schedule();
      }, delay);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [userId, usingLegacy]);

  const schoolNow = result?.schoolNow ?? sharedNow;
  const opensAt = result && !result.allowed ? result.opensAt : undefined;
  useEffect(() => {
    if (!userId || opensAt === undefined) return;
    const timer = window.setTimeout(
      () => recoveryRef.current?.snapshot(),
      Math.max(0, opensAt - schoolNow()) + Math.random() * RECESS_BOUNDARY_JITTER_MS,
    );
    return () => window.clearTimeout(timer);
  }, [opensAt, userId, schoolNow]);
  const expiresAt = result?.allowed ? result.expiresAt : undefined;
  useEffect(() => {
    if (!userId || expiresAt === undefined) return;
    const timer = window.setTimeout(
      () => {
        setState((previous) =>
          previous?.userId === userId
            ? {
                userId,
                result: accessAfterCheck(previous.result, previous.result),
                reopenedAt: null,
              }
            : previous,
        );
        window.clearTimeout(cutoffRead.current);
        cutoffRead.current = window.setTimeout(
          () => recoveryRef.current?.snapshot(),
          Math.random() * RECESS_BOUNDARY_JITTER_MS,
        );
      },
      Math.max(0, expiresAt - schoolNow()),
    );
    return () => window.clearTimeout(timer);
  }, [userId, expiresAt, schoolNow]);
  const reopenedAt = state?.userId === userId ? state.reopenedAt : null;
  const retry = useCallback(() => recoveryRef.current?.snapshot(), []);
  return { result, loading, refresh: retry, reopenedAt, closeRecess };
}
