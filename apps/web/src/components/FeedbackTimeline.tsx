import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { readFeedbackHistory, type FeedbackHistory } from "@/utils/feedbackHistory";

export function FeedbackTimeline({ reportId }: { reportId: string }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<FeedbackHistory | null | "loading" | "failed">("loading");

  useEffect(() => {
    if (!open || history !== "loading") return;
    let cancelled = false;
    void (async () => {
      try {
        const { data, error } = await supabase.from("feedback_reports")
          .select("diagnostics").eq("id", reportId).maybeSingle();
        if (error) throw error;
        if (!cancelled) setHistory(readFeedbackHistory(data?.diagnostics));
      } catch {
        if (!cancelled) setHistory("failed");
      }
    })();
    return () => { cancelled = true; };
  }, [open, history, reportId]);

  return (
    <details className="rounded-2xl border border-slate-200 p-3 text-xs dark:border-white/10"
      onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer font-bold">ציר זמן טכני לפני שליחת הדיווח</summary>
      <div className="mt-3">
        {history === "loading" ? "טוען…" : history === "failed" ? (
          <button className="underline" onClick={() => setHistory("loading")}>הטעינה נכשלה. נסו שוב</button>
        ) : !history ? "לא צורף ציר זמן לדיווח זה." : (
          <>
            <p className="mb-2">
              {history.online ? "הדפדפן דיווח על חיבור לרשת" : "הדפדפן דיווח שאין חיבור לרשת"}
              {" · "}<bdi>{history.capturedAt}</bdi>{" · "}<bdi>{history.appAsset}</bdi>
            </p>
            <ol dir="ltr" className="max-h-72 overflow-auto rounded-xl bg-slate-50 p-2 font-mono dark:bg-black/20">
              {history.events.map(({ event, elapsedMs, game, page, ...other }, index) => (
                <li key={index} className="border-b border-slate-200 py-2 last:border-0 dark:border-white/10">
                  <span className="inline-block w-20 text-slate-500 dark:text-white/60">
                    −{((history.historyDurationMs - elapsedMs) / 1000).toFixed(2)}s
                  </span>
                  <strong>{event}</strong> {game ?? page}
                  <div className="break-all text-[11px] text-slate-600 dark:text-white/70">
                    {Object.entries(other).map(([key, value]) => key + "=" + value).join(" · ")}
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </details>
  );
}
