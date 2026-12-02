import { legacyPolling } from "@/lib/realtimeRefresh";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  fetchFederatedAdminStats,
  type FederatedStats
} from "@/lib/adminStats";

const statsPeriods = {
  "30m": { label: "30 הדקות האחרונות", minutes: 30 },
  "1h": { label: "השעה האחרונה", minutes: 60 },
  "6h": { label: "6 השעות האחרונות", minutes: 6 * 60 },
  "24h": { label: "24 השעות האחרונות", minutes: 24 * 60 },
  week: { label: "7 הימים האחרונים", minutes: 7 * 24 * 60 },
  month: { label: "30 הימים האחרונים", minutes: 30 * 24 * 60 },
  all: { label: "כל התקופה", minutes: null }
};

type StatsPeriod = keyof typeof statsPeriods;

interface LaunchStat {
  game_url: string;
  launch_count: number;
  kid_profiles: { full_name: string } | null;
}

interface FpsSample {
  session_id: string;
  kid_profiles: { full_name: string } | null;
  loading_avg_fps: number | null;
  loading_sample_count: number;
  runtime_avg_fps: number | null;
  runtime_sample_count: number;
  recorded_at: string;
}

interface StatsGame {
  id: string;
  name_he: string;
  game_url: string;
  is_multiplayer: boolean;
}

interface GameSessions {
  count: number;
  recent: {
    id: string;
    created_at: string;
    player_names: string[];
    peak_player_count: number;
  }[];
}

const emptyGameSessions: GameSessions = { count: 0, recent: [] };

async function fetchLifetimeLaunches() {
  const launches: LaunchStat[] = [];
  const pageSize = 1000;
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await supabase
      .from("game_launch_stats")
      .select("game_url, launch_count, kid_profiles ( full_name )")
      .order("kid_id")
      .order("game_url")
      .range(start, start + pageSize - 1)
      .overrideTypes<LaunchStat[], { merge: false }>();
    if (error) throw error;
    launches.push(...data);
    if (data.length < pageSize) return launches;
  }
}

function StatCard({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/5 dark:shadow-[0_4px_12px_rgba(0,0,0,0.3)]">
      <p className="text-xs text-slate-500 dark:text-white/50">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-slate-900 dark:text-white">{value}</p>
    </div>
  );
}

export function AdminStatsSection() {
  const [stats, setStats] = useState<FederatedStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [historicalLaunches, setHistoricalLaunches] = useState<LaunchStat[]>([]);
  const [historicalFps, setHistoricalFps] = useState<FpsSample[]>([]);
  const [loadingHistorical, setLoadingHistorical] = useState(false);
  const [historicalErr, setHistoricalErr] = useState<string | null>(null);
  const [gamesList, setGamesList] = useState<StatsGame[]>([]);
  const [sessionsByGame, setSessionsByGame] = useState<Record<string, GameSessions>>({});
  const [selectedGame, setSelectedGame] = useState<StatsGame | null>(null);
  const [period, setPeriod] = useState<StatsPeriod>("all");

  const refreshHistorical = useCallback(async (range: StatsPeriod) => {
    setLoadingHistorical(true);
    setHistoricalErr(null);
    try {
      const { minutes } = statsPeriods[range];
      const cutoff = minutes === null ? null : new Date(Date.now() - minutes * 60_000).toISOString();

      const fpsQuery = supabase.from("minecraft_fps_stats")
        .select("session_id, loading_avg_fps, loading_sample_count, runtime_avg_fps, runtime_sample_count, recorded_at, kid_profiles ( full_name )")
        .order("recorded_at", { ascending: false })
        .limit(200);
      if (cutoff) fpsQuery.gte("recorded_at", cutoff);

      const [launches, fps, catalog] = await Promise.all([
        fetchLifetimeLaunches(),
        fpsQuery.overrideTypes<FpsSample[], { merge: false }>(),
        supabase.from("games").select("id, name_he, game_url, is_multiplayer").order("name_he")
      ]);
      if (fps.error) throw fps.error;
      if (catalog.error) throw catalog.error;

      const games: StatsGame[] = catalog.data;
      const sessions = await Promise.all(games.filter((game) => game.is_multiplayer).map(async (game) => {
        const query = supabase.from("game_sessions")
          .select("id, created_at, player_names, peak_player_count", { count: "exact" })
          .eq("game_id", game.id)
          .order("created_at", { ascending: false })
          .limit(15);
        if (cutoff) query.gte("created_at", cutoff);
        const { data, count, error } = await query;
        if (error) throw error;
        return [game.id, { count: count ?? 0, recent: data }] as const;
      }));

      setHistoricalLaunches(launches);
      setHistoricalFps(fps.data);
      setGamesList(games);
      setSessionsByGame(Object.fromEntries(sessions));
      setPeriod(range);
    } catch (error: unknown) {
      const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "לא ניתן לטעון היסטוריה מהמסד";
      setHistoricalErr(message);
    } finally {
      setLoadingHistorical(false);
    }
  }, []);

  useEffect(() => {
    void refreshHistorical("all");
  }, [refreshHistorical]);

  const selectedLaunches = selectedGame
    ? historicalLaunches.filter((launch) => launch.game_url === selectedGame.game_url)
    : [];
  const selectedSessions = selectedGame ? sessionsByGame[selectedGame.id] ?? emptyGameSessions : emptyGameSessions;

  const [checkedAt, setCheckedAt] = useState<number>();
  const refresh = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) {
        setErr("אין סשן פעיל");
        return;
      }
      setStats(await fetchFederatedAdminStats(token));
      setCheckedAt(Date.now());
    } catch {
      setErr("לא ניתן לטעון סטטיסטיקות מהשרתים");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (!legacyPolling("admin")) return;
    let timer = setInterval(() => void refresh(), 15_000);

    const handleVisibility = () => {
      if (document.hidden) {
        clearInterval(timer);
      } else {
        void refresh();
        timer = setInterval(() => void refresh(), 15_000);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [refresh]);

  const game = stats?.game;
  const voxel = stats?.voxel;
  const classroom = stats?.classroom;
  const hasGameStats = !!game || !!voxel;
  const totalConnections =
    (game?.activeConnections ?? 0) + (voxel?.activeConnections ?? 0);
  const totalRooms =
    (game?.activeRoomsCount ?? 0) + (voxel?.activeRoomsCount ?? 0);
  const voiceParticipants = classroom?.voice?.totalParticipants;

  const allRooms = [
    ...(game?.rooms ?? []).map((r) => ({ ...r, server: "game" as const })),
    ...(voxel?.rooms ?? []).map((r) => ({ ...r, server: "voxel" as const }))
  ];

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-black text-slate-900 dark:text-white">סטטיסטיקות חיות</h2>
        <button
          type="button"
          disabled={loading}
          onClick={() => void refresh()}
          className="rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-slate-900 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white transition duration-200 disabled:opacity-50 shadow-sm"
        >
          {loading ? "מרענן…" : "רענון"}
        </button>
        {checkedAt !== undefined && <time dateTime={new Date(checkedAt).toISOString()}>{new Date(checkedAt).toLocaleTimeString("he-IL")}</time>}
      </div>

      {err ? <p className="text-sm text-rose-600 dark:text-rose-400">{err}</p> : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <StatCard label="חיבורי משחק פעילים" value={hasGameStats ? totalConnections : "—"} />
        <StatCard label="חדרי משחק פעילים" value={hasGameStats ? totalRooms : "—"} />
        <StatCard label="משתתפי קול בכיתות" value={voiceParticipants ?? "—"} />
        <StatCard
          label="קצב Intent — game-server"
          value={game?.socketEventsPerSecond ?? "—"}
        />
        <StatCard
          label="חיבורי קול בווקסל"
          value={voxel?.mediaConnections ?? "—"}
        />
        <StatCard
          label="כשלונות Intent במשחקי לוח (5 דק׳)"
          value={
            game?.socketEventFailuresLast5Min ?? "—"
          }
        />
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        {(["game", "voxel", "classroom"] as const).map((key) => {
          const service = stats?.[key];
          return (
            <div key={key} className="rounded-xl border border-slate-200 bg-white dark:border-white/10 dark:bg-white/5 p-3 text-sm text-slate-700 dark:text-white/80 shadow-sm">
              <p className="font-medium text-slate-900 dark:text-white">{key}-server</p>
              {service ? <>
                {service.averageSocketEventLatencyMs !== undefined ? <p>Latency ממוצעת: {service.averageSocketEventLatencyMs} ms</p> : null}
                <p>חיבורים: {service.activeConnections}</p>
                {service.voice ? <p>חדרי קול: {service.voice.activeRooms}, משתתפים: {service.voice.totalParticipants}</p> : null}
              </> : <p>הנתונים אינם זמינים כרגע</p>}
            </div>
          );
        })}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-black text-slate-800 dark:text-white/80">חדרים פעילים</h3>
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-white/10 dark:bg-white/5 shadow-sm">
          <table className="min-w-full text-left text-xs text-slate-700 dark:text-white/80">
            <thead className="bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-white/60">
              <tr>
                <th className="px-3 py-2">sessionId</th>
                <th className="px-3 py-2">gameType</th>
                <th className="px-3 py-2">server</th>
                <th className="px-3 py-2">players / connections</th>
                <th className="px-3 py-2">uptime</th>
              </tr>
            </thead>
            <tbody>
              {allRooms.length === 0 ? (
                <tr>
                  <td className="px-3 py-3 text-slate-500 dark:text-white/40" colSpan={5}>
                    אין חדרים פעילים כרגע
                  </td>
                </tr>
              ) : (
                allRooms.map((room) => (
                  <tr key={`${room.server}-${room.sessionId}`} className="border-t border-slate-200 dark:border-white/10 hover:bg-slate-50 dark:hover:bg-white/5">
                    <td className="px-3 py-2 font-mono">{room.sessionId}</td>
                    <td className="px-3 py-2">{room.gameType}</td>
                    <td className="px-3 py-2">{room.server}</td>
                    <td className="px-3 py-2">{room.playerCount ?? room.connectionCount ?? "—"}</td>
                    <td className="px-3 py-2">{room.uptimeSeconds === undefined ? "—" : `${room.uptimeSeconds}s`}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-black text-slate-800 dark:text-white/80">לוחות בקרה (תשתית)</h3>
        <div className="flex flex-wrap gap-2 text-sm">
          <a
            className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5 px-3 py-2 text-slate-700 dark:text-white/70 hover:bg-slate-100 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white shadow-sm transition duration-200"
            href="https://railway.app"
            target="_blank"
            rel="noreferrer"
          >
            Railway — game / voxel / classroom
          </a>
          <a
            className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5 px-3 py-2 text-slate-700 dark:text-white/70 hover:bg-slate-100 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white shadow-sm transition duration-200"
            href="https://cloud.livekit.io"
            target="_blank"
            rel="noreferrer"
          >
            LiveKit dashboard
          </a>
          <a
            className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5 px-3 py-2 text-slate-700 dark:text-white/70 hover:bg-slate-100 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white shadow-sm transition duration-200"
            href="https://vercel.com"
            target="_blank"
            rel="noreferrer"
          >
            Vercel — web
          </a>
          <a
            className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5 px-3 py-2 text-slate-700 dark:text-white/70 hover:bg-slate-100 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white shadow-sm transition duration-200"
            href="https://supabase.com/dashboard"
            target="_blank"
            rel="noreferrer"
          >
            Supabase — database
          </a>
        </div>
      </div>

      <hr className="my-6 border-slate-200 dark:border-white/10" />

      <div className="space-y-6 text-right">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-black text-slate-900 dark:text-white">סטטיסטיקות היסטוריות מהמסד</h2>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-white/80">
              תקופה
              <select
                value={period}
                onChange={(event) => void refreshHistorical(event.target.value as StatsPeriod)}
                disabled={loadingHistorical}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 dark:border-white/10 dark:bg-slate-900"
              >
                {Object.entries(statsPeriods).map(([value, { label }]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={loadingHistorical}
              onClick={() => void refreshHistorical(period)}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-slate-700 hover:bg-slate-50 hover:text-slate-900 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white transition duration-200 disabled:opacity-50 shadow-sm"
            >
              {loadingHistorical ? "מרענן היסטוריה…" : "רענן היסטוריה"}
            </button>
          </div>
        </div>

        {historicalErr ? <p className="text-sm text-rose-600 dark:text-rose-400">{historicalErr}</p> : null}

        {/* Game Launches Grid */}
        <div className="space-y-3">
          <h3 className="text-sm font-black text-slate-800 dark:text-white/80">פעילות לפי משחק</h3>
          {gamesList.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-white/40">אין נתוני משחקים טעונים.</p>
          ) : (
            <div className="grid gap-4 grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {gamesList.map((game) => {
                const totalLaunches = historicalLaunches
                  .filter((s) => s.game_url === game.game_url)
                  .reduce((sum, item) => sum + item.launch_count, 0);
                return (
                  <button
                    key={game.id}
                    type="button"
                    onClick={() => setSelectedGame(game)}
                    className="group relative flex flex-col justify-between p-4 rounded-xl border border-slate-200 bg-white hover:border-indigo-500/50 hover:bg-slate-50 hover:shadow-md dark:border-white/10 dark:bg-white/5 dark:hover:bg-white/10 dark:hover:shadow-lg transition-all duration-200 text-right w-full shadow-sm"
                  >
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          game.is_multiplayer
                            ? "bg-indigo-100 text-indigo-800 border border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-400 dark:border-indigo-500/20"
                            : "bg-emerald-100 text-emerald-800 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20"
                        }`}>
                          {game.is_multiplayer ? "רב משתתפים" : "שחקן יחיד"}
                        </span>
                      </div>
                      <h4 className="text-sm font-bold text-slate-900 group-hover:text-indigo-600 dark:text-white dark:group-hover:text-indigo-400 transition-colors leading-tight">
                        {game.name_he}
                      </h4>
                      <p className="text-[10px] text-slate-400 dark:text-white/40 font-mono mt-1 truncate">{game.game_url}</p>
                    </div>
                    <div className="mt-4 space-y-1 border-t border-slate-100 pt-3 dark:border-white/5">
                      {game.is_multiplayer && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-slate-500 dark:text-white/55">סשנים שנוצרו בתקופה:</span>
                          <span className="text-base font-extrabold text-indigo-600 dark:text-indigo-400">
                            {sessionsByGame[game.id]?.count ?? 0}
                          </span>
                        </div>
                      )}
                      {(!game.is_multiplayer || totalLaunches > 0) && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-slate-500 dark:text-white/55">הפעלות (כל התקופה):</span>
                          <span className="text-base font-extrabold text-indigo-600 dark:text-indigo-400">
                            {totalLaunches}
                          </span>
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Minecraft FPS Table */}
        <div className="space-y-2 pt-4">
          <h3 className="text-sm font-black text-slate-800 dark:text-white/80">ביצועי FPS – מיינקראפט (200 אחרונים)</h3>
          <div className="max-h-[350px] overflow-auto rounded-xl border border-slate-200 bg-white dark:border-white/10 dark:bg-white/5 shadow-sm">
            <table className="min-w-full text-right text-xs text-slate-700 dark:text-white/80">
              <thead className="bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-white/60 sticky top-0 border-b border-slate-200 dark:border-white/10">
                <tr>
                  <th className="px-3 py-2 text-right">שם הילד</th>
                  <th className="px-3 py-2 text-right">סשן (sessionId)</th>
                  <th className="px-3 py-2 text-right">FPS ממוצע (טעינה)</th>
                  <th className="px-3 py-2 text-right">FPS ממוצע (משחק)</th>
                  <th className="px-3 py-2 text-right">תאריך</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {historicalFps.map((row, i) => (
                  <tr key={`${row.session_id}-${i}`} className="hover:bg-slate-50 dark:hover:bg-white/5 transition-colors">
                    <td className="px-3 py-2 font-medium text-slate-900 dark:text-white">{row.kid_profiles?.full_name || "—"}</td>
                    <td className="px-3 py-2 font-mono truncate max-w-[120px] text-slate-500 dark:text-white/40">{row.session_id}</td>
                    <td className="px-3 py-2 font-mono font-bold text-slate-700 dark:text-white/80">
                      {row.loading_avg_fps
                        ? `${row.loading_avg_fps.toFixed(1)} (${row.loading_sample_count})`
                        : "—"}
                    </td>
                    <td className="px-3 py-2 font-mono font-bold text-slate-700 dark:text-white/80">
                      {row.runtime_avg_fps
                        ? `${row.runtime_avg_fps.toFixed(1)} (${row.runtime_sample_count})`
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-slate-500 dark:text-white/55">
                      {new Date(row.recorded_at).toLocaleString("he-IL")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Detail Modal Dialog */}
      {selectedGame && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4" dir="rtl">
          <div className="dark bg-slate-900 border border-white/10 rounded-2xl shadow-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden flex flex-col">
            {/* Header */}
            <div className="p-6 border-b border-white/10 flex items-center justify-between">
              <div>
                <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold mb-2 ${
                  selectedGame.is_multiplayer
                    ? "bg-indigo-500/10 text-indigo-400 border border-indigo-500/20"
                    : "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                }`}>
                  {selectedGame.is_multiplayer ? "רב משתתפים" : "שחקן יחיד"}
                </span>
                <h3 className="text-xl font-bold text-white">{selectedGame.name_he}</h3>
                {selectedGame.is_multiplayer && (
                  <p className="mt-1 text-xs text-white/55">
                    סשנים שנוצרו בתקופה: <span className="font-bold text-indigo-400">{selectedSessions.count}</span>
                  </p>
                )}
                {(!selectedGame.is_multiplayer || selectedLaunches.length > 0) && (
                  <p className="mt-1 text-xs text-white/55">
                    הפעלות (כל התקופה):{" "}
                    <span className="font-bold text-indigo-400">
                      {selectedLaunches.reduce((sum, launch) => sum + launch.launch_count, 0)}
                    </span>
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedGame(null)}
                className="text-white/40 hover:text-white transition-colors p-2 hover:bg-white/10 rounded-full"
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="p-6 overflow-y-auto space-y-6 flex-1 text-right">
              {selectedLaunches.length > 0 && (
                <div>
                  <h4 className="mb-3 text-xs font-black text-white/50">הפעלות לפי שחקן (כל התקופה)</h4>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {selectedLaunches.sort((a, b) => b.launch_count - a.launch_count).map((launch, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 rounded-xl border border-white/5 bg-white/5 p-3">
                        <span className="text-sm font-semibold text-white/95">
                          {launch.kid_profiles?.full_name || "שחקן לא מזוהה"}
                        </span>
                        <span className="rounded-md border border-white/5 bg-white/10 px-2 py-1 text-xs font-bold text-white/80">
                          {launch.launch_count} הפעלות
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Multiplayer sessions list */}
              {selectedGame.is_multiplayer && (
                <div>
                  <h4 className="text-xs font-black text-white/50 uppercase tracking-wider mb-3">סשנים אחרונים בתקופה</h4>
                  {selectedSessions.recent.length === 0 ? (
                    <p className="text-sm text-white/40">לא נוצרו סשנים בתקופה זו.</p>
                  ) : (
                    <div className="space-y-3">
                      {selectedSessions.recent.map((session) => {
                          const names = Array.isArray(session.player_names) ? session.player_names : [];
                          return (
                            <div key={session.id} className="p-4 bg-white/5 rounded-xl border border-white/5 flex flex-col gap-2">
                              <div className="flex items-center justify-between text-[11px] text-white/40">
                                <span>{new Date(session.created_at).toLocaleString("he-IL")}</span>
                                {session.peak_player_count > 0 && (
                                  <span className="bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 px-2 py-0.5 rounded font-bold">
                                    שיא משתתפים: {session.peak_player_count}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1.5 mt-1">
                                {names.length === 0 ? (
                                  <span className="text-xs text-white/30">ללא שחקנים רשומים</span>
                                ) : (
                                  names.map((name: string, nIdx: number) => (
                                    <span
                                      key={nIdx}
                                      className="text-xs bg-white/10 border border-white/5 px-2 py-1 rounded-md text-white/90 font-medium"
                                    >
                                      {name}
                                    </span>
                                  ))
                                )}
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-4 bg-white/5 border-t border-white/10 flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedGame(null)}
                className="px-4 py-2 rounded-xl bg-white/5 border border-white/10 hover:bg-white/10 text-white text-xs font-bold transition duration-200"
              >
                סגור
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
