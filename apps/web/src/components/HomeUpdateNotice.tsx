import { useEffect, useState } from "react";
import { findUpdatedBuild } from "@/lib/lazyImport";
import { reportTelemetry } from "@/utils/telemetry";

const idleMs = 30 * 60_000;
let dismissed: string | undefined;

function record(outcome: "current" | "failed" | "offered" | "dismissed" | "accepted") {
  reportTelemetry({
    level: outcome === "failed" ? "warn" : "info",
    message: "Home update check",
    dedupeKey: outcome,
    context: { appArea: "deployment", event: "HOME_UPDATE", outcome },
  });
}

export function watchHomeUpdates(show: (build: string) => void) {
  let hiddenAt = document.hidden ? Date.now() : undefined;
  let disposed = false;
  let checking = false;
  async function visibility() {
    if (document.hidden) {
      hiddenAt ??= Date.now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = undefined;
    if (checking || since === undefined || Date.now() - since < idleMs || !navigator.onLine) return;
    checking = true;
    try {
      const next = await findUpdatedBuild();
      if (disposed || document.hidden) return;
      if (!next) record("current");
      else if (next !== dismissed && !window.sessionStorage.getItem("playground:chunk-reload:" + next)) {
        record("offered");
        show(next);
      }
    } catch {
      if (!disposed) record("failed");
    } finally {
      checking = false;
    }
  }
  document.addEventListener("visibilitychange", visibility);
  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", visibility);
  };
}

export function HomeUpdateNotice() {
  const [build, setBuild] = useState<string>();
  useEffect(() => {
    if (!build) return watchHomeUpdates(setBuild);
  }, [build]);
  if (!build) return null;
  return (
    <aside role="status" className="flex flex-wrap items-center gap-3 rounded-2xl bg-indigo-50 px-4 py-3 text-sm text-indigo-950 dark:bg-indigo-950 dark:text-indigo-100">
      <span className="flex-1">יש גרסה חדשה של האתר. רענון עלול למחוק התקדמות שלא נשמרה.</span>
      <button type="button" className="rounded-xl bg-indigo-600 px-4 py-2 font-bold text-white" onClick={() => {
        record("accepted");
        window.location.reload();
      }}>רענון עכשיו</button>
      <button type="button" className="p-2 font-bold" onClick={() => {
        dismissed = build;
        setBuild(undefined);
        record("dismissed");
      }}>לא עכשיו</button>
    </aside>
  );
}
