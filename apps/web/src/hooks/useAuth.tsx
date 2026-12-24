import { setFeedbackOwner } from "@/utils/feedbackHistory";
import { clearBufferedLogs } from "@/utils/diagnostics";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { authStorage, supabase } from "@/lib/supabase";
import { createCorrelationId } from "@/utils/correlation";
import { serverClock } from "@/lib/serverClock";
import { reportTelemetry } from "@/utils/telemetry";

type AuthContextValue = {
  session: Session | null;
  user: User | null;
  /** False only after the first `getSession()` completes */
  loading: boolean;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let authChanged = false;
    let hasSession = false;
    let failedAt: number | undefined;
    const lookupId = createCorrelationId();
    const started = performance.now();
    const bindFeedback = (id?: string) => {
      if (setFeedbackOwner(id ?? null)) clearBufferedLogs();
    };
    void supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (error) throw error;
        if (!cancelled && !authChanged) {
          bindFeedback(data.session?.user.id);
          setSession(data.session ?? null);
          setUser(data.session?.user ?? null);
        }
      })
      .catch((error) => {
        if (cancelled) return;
        failedAt = hasSession ? undefined : performance.now();
        // Do not forward the SDK error text or stack containing the storage key.
        const stolen = error instanceof Error && error.message.includes("another request stole it");
        reportTelemetry({
          level: "error", message: "Authentication session lookup failed",
          context: {
            appArea: "auth", event: "AUTH_LOOKUP_FAILED", lookupId, operation: "get-session",
            reason: stolen ? "lockStolen" : "other", hasSession,
            lookupMs: Math.round(performance.now() - started), ...serverClock.diagnostics(),
          },
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, next) => {
      if (cancelled) return;
      if (authStorage.observeAuth(_event, next)) {
        queueMicrotask(() => reportTelemetry({
          level: "warn", message: "Rapid refresh clock protection activated",
          context: { appArea: "auth", event: "AUTH_CLOCK_GUARD" },
        }));
      }
      authChanged = true;
      hasSession = !!next;
      if (next && failedAt !== undefined) {
        const elapsedMs = Math.round(performance.now() - failedAt);
        failedAt = undefined;
        // Emit outside the SDK callback. Delivery may itself request a session.
        queueMicrotask(() => reportTelemetry({
          level: "info", message: "Session observed after lookup failure",
          context: {
            appArea: "auth", event: "AUTH_SESSION_OBSERVED_AFTER_FAILURE",
            lookupId, elapsedMs, authEvent: _event,
          },
        }));
      }
      bindFeedback(next?.user.id);
      setSession(next);
      setUser(next?.user ?? null);
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, []);

  const value = useMemo(
    () => ({ session, user, loading }),
    [session, user, loading]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ctx;
}
