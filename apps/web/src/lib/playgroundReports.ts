import { useEffect, useRef, useState } from "react";
import type { PlaygroundState } from "@playground/game-logic";
import { fetchFederatedAdminStats, type FederatedStats } from "./adminStats";
import { supabase } from "./supabase";

export const views = {
  overview: "סקירה",
  live: "מחוברים עכשיו",
  kids: "ילדים",
  games: "משחקים",
  health: "תקינות המערכת",
};
export type View = keyof typeof views | "kid";
export const labels: Record<PlaygroundState, string> = {
  home: "במגרש",
  inbox: "הודעות",
  profile: "פרופיל",
  loading: "טעינה",
  failed: "כשל בהפעלה",
  waiting: "המתנה",
  playing: "משחק",
  watching: "צפייה",
  paused: "השהיה",
  finished: "סיום",
  away: "ברקע",
  exit: "יציאה",
};
type Game = {
  game: string;
  name: string;
  duration: number;
  plays: number;
  players: number;
  repeats: number;
  waiting: number;
  watchers: number;
  failures: number;
};
type Kid = {
  id: string;
  name: string;
  username: string;
  grade: string;
  duration: number;
  visits: number;
  game?: string;
  seen?: string;
  visible: boolean;
};
type Activity = {
  kid: string;
  name: string;
  grade: string;
  game?: string;
  room?: string;
  state: PlaygroundState;
  a: string;
  b: string;
  visit?: number;
  entered: string;
  seen: string;
};
type Common = {
  since: string;
  checked: string;
  days?: { day: string; kids: number }[];
  games?: Game[];
  count: number;
  online: number;
};
export type Report = Common &
  (
    | {
        view: "overview";
        registered: number;
        kids: number;
        visits: number;
        duration: number;
        peak: number;
        returning: number;
        comparison: boolean;
        previous: number;
        grades?: { grade: string; kids: number }[];
        curve?: { bucket: string; n: number }[];
        rows?: Activity[];
      }
    | { view: "live"; rows?: Activity[] }
    | { view: "kids"; rows?: Kid[] }
    | {
        view: "kid";
        profile?: Kid;
        rows?: Activity[];
        messages: number;
        challenges: number;
      }
    | { view: "games" }
    | {
        view: "health";
        services?: FederatedStats;
        latest?: string;
        maintenance?: string;
        batches: number;
        samples: number;
        failures: number;
        dropped: number;
      }
  );
const zone = "Asia/Jerusalem";
export function today() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: zone });
}
export function shift(date: string, days: number) {
  return new Date(Date.parse(date) + 86400000 * days)
    .toISOString()
    .slice(0, 10);
}
export function clock(iso?: string, date = true) {
  return iso
    ? new Date(iso).toLocaleString("he-IL", {
        timeZone: zone,
        ...(date ? ({ month: "numeric", day: "numeric" } as const) : {}),
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
}
export function duration(seconds: number) {
  const min = Math.floor(seconds / 60);
  return seconds <= 0
    ? "0 דק׳"
    : min < 1
      ? "פחות מדקה"
      : min < 60
        ? min + " דק׳"
        : Math.floor(min / 60) + " ש׳ " + (min % 60) + " דק׳";
}
export function refreshPeriod(view: View, to: string) {
  return view === "live"
    ? 60000
    : view === "overview" && to === today()
      ? 300000
      : 0;
}
export function usePlaygroundReport(
  view: View,
  params: Record<string, string | number | null>,
) {
  const key = JSON.stringify({ p_view: view, ...params });
  const cache = useRef(new Map<string, Report>());
  const [snapshot, setSnapshot] = useState<{
    key: string;
    report?: Report;
    busy: boolean;
    error: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const period = refreshPeriod(view, String(params.p_to));
  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    const load = async (force = false) => {
      if (running || document.hidden || controller.signal.aborted) return;
      const previous = cache.current.get(key);
      if (
        !force &&
        previous &&
        Date.now() - Date.parse(previous.checked) < (period || 300000)
      ) {
        setSnapshot({ key, report: previous, busy: false, error: false });
        return;
      }
      running = true;
      setSnapshot({ key, report: previous, busy: true, error: false });
      try {
        const { data, error } = await supabase
          .rpc("admin_playground_report", JSON.parse(key))
          .abortSignal(
            AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          );
        if (error || !data?.checked) throw new Error("report");
        const report: Report = { ...data, view };
        if (report.view === "health") {
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (session)
            report.services = await fetchFederatedAdminStats(
              session.access_token,
            );
        }
        if (controller.signal.aborted) return;
        if (cache.current.size >= 24)
          cache.current.delete(cache.current.keys().next().value!);
        cache.current.set(key, report);
        setSnapshot({ key, report, busy: false, error: false });
      } catch {
        if (!controller.signal.aborted)
          setSnapshot({ key, report: previous, busy: false, error: true });
      } finally {
        running = false;
      }
    };
    const start = setTimeout(() => void load(), 0);
    const timer = period
      ? setInterval(() => void load(true), period)
      : undefined;
    const resume = () => void load();
    document.addEventListener("visibilitychange", resume);
    return () => {
      controller.abort();
      clearTimeout(start);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [key, period, retry, view]);
  return {
    ...(snapshot?.key === key
      ? snapshot
      : { busy: true, report: undefined, error: false }),
    refresh: () => {
      cache.current.delete(key);
      setRetry((n) => n + 1);
    },
  };
}
