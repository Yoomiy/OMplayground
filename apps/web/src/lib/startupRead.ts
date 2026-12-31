import { serverClock } from "./serverClock";
import { supabase } from "./supabase";
import { reportTelemetry } from "@/utils/telemetry";

type Operation = "profile" | "admin" | "access" | "invitations";
type Result = { error?: { code?: string; message?: string } | null };

// Only idempotent startup reads. PostgREST has already rejected the request,
// so the SDK has released its lock before we consult the background sample.
export async function startupRead<T extends Result>(
  userId: string, operation: Operation, read: () => PromiseLike<T>,
): Promise<T> {
  const first = await read();
  if (first.error?.code !== "PGRST303" || !/jwt expired/i.test(first.error.message ?? "")) return first;

  let outcome = "failed";
  try {
    if (await serverClock.afterExpiredRead() === undefined) {
      outcome = "noClock";
      return first;
    }
    // Re-read under the SDK's own lock so concurrent requests use the rotated token.
    const { data, error } = await supabase.auth.getSession();
    if (error || data.session?.user.id !== userId) {
      outcome = "noSession";
      return first;
    }
    const retry = await read();
    if (!retry.error) outcome = "recovered";
    return retry;
  } finally {
    reportTelemetry({
      level: outcome === "recovered" ? "info" : "warn",
      message: "Expired startup read recovery",
      dedupeKey: operation + "-" + outcome,
      context: { appArea: "auth", event: "AUTH_STARTUP_READ", operation, outcome },
    });
  }
}
