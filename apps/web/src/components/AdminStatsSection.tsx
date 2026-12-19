import {
  buildEffectiveDaySchedule,
  type RecessScheduleSnapshot,
} from "@playground/game-logic";
import { useState, type ReactNode } from "react";
import {
  Activity,
  RefreshCw,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { CLASS_GRADES } from "../../../../supabase/functions/_shared/grades";
import {
  clock,
  duration,
  labels,
  shift,
  today,
  usePlaygroundReport,
  views,
  type View,
  type Report,
} from "@/lib/playgroundReports";

const card =
  "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-white/10 dark:bg-slate-900";
const control =
  "rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-semibold dark:border-white/15 dark:bg-slate-900 disabled:opacity-40";
const link = "font-bold text-violet-700 dark:text-violet-300 hover:underline";
const muted = "text-xs text-slate-500 dark:text-slate-400";

function Metric({
  title,
  value,
  detail,
  onClick,
}: {
  title: string;
  value: ReactNode;
  detail?: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      disabled={!onClick}
      onClick={onClick}
      className={card + " text-start enabled:hover:border-violet-400"}
    >
      <span className="flex justify-between text-sm font-semibold">
        {title}
        {onClick && <ArrowLeft size={16} />}
      </span>
      <strong className="block my-2 text-2xl tabular-nums">{value}</strong>
      <span className={muted}>{detail}</span>
    </button>
  );
}
function Table({
  title,
  headers,
  rows,
}: {
  title: string;
  headers: string[];
  rows: ReactNode[][];
}) {
  return (
    <div className={card + " overflow-x-auto"}>
      <h3 className="mb-4 font-black">{title}</h3>
      {rows.length ? (
        <table className="w-full whitespace-nowrap text-start text-sm">
          <thead className={muted}>
            <tr>
              {headers.map((h) => (
                <th key={h} className="p-2 text-start">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr
                key={i}
                className="border-t border-slate-100 dark:border-white/10 hover:bg-violet-500/5"
              >
                {row.map((cell, j) => (
                  <td key={j} className="p-2.5">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className={muted}>אין נתונים להצגה</p>
      )}
    </div>
  );
}
function Chart({
  title,
  items,
}: {
  title: string;
  items: { label: string; value: number; select?: () => void }[];
}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <div className={card}>
      <h3 className="mb-4 font-black">{title}</h3>
      {items.length ? (
        <>
          <div
            dir="ltr"
            className="flex h-32 items-end gap-1 border-b border-slate-200 dark:border-white/10"
          >
            {items.map(({ label, value, select }, i) => (
              <button
                key={i}
                title={label + " · " + value}
                aria-label={label + " · " + value}
                disabled={!select}
                onClick={select}
                className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1 group"
              >
                {items.length < 18 && <span className={muted}>{value}</span>}
                <span
                  style={{ height: Math.max(2, (value / max) * 80) + "%" }}
                  className={
                    "w-full max-w-14 rounded-t-md group-hover:bg-violet-400 " +
                    (value ? "bg-violet-600" : "bg-slate-200")
                  }
                />
                {items.length < 13 && <span className={muted}>{label}</span>}
              </button>
            ))}
          </div>
          {items.length >= 13 && (
            <div dir="ltr" className={muted + " mt-2 flex justify-between"}>
              <span>{items[0].label}</span>
              <span>{items.at(-1)?.label}</span>
            </div>
          )}
        </>
      ) : (
        <p className={muted}>אין פעילות בתקופה</p>
      )}
    </div>
  );
}
function Health({ data }: { data: Extract<Report, { view: "health" }> }) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3">
        <Metric
          title="דיווח אחרון מהמגרש"
          value={clock(data.latest)}
          detail="אין דיווחים כשאין פעילות"
        />
        <Metric
          title="סיכום יומי אחרון"
          value={data.maintenance ?? "טרם הופעל"}
          detail="יש לבדוק את התזמון אם חסר סיכום מאתמול"
        />
        <Metric
          title="איסוף בדפדפן זה"
          value={
            import.meta.env.VITE_PLAYGROUND_ANALYTICS === "off"
              ? "כבוי"
              : "פעיל"
          }
          detail="דיווחי כשל מועברים ליומן השרת"
        />
      </div>
      <div className={card}>
        <h3 className="font-black">איכות האיסוף</h3>
        <p className={muted}>
          נתונים מצטברים מלשוניות שדיווחו ב־24 השעות האחרונות. כשלים נכללים לאחר
          חידוש הקשר.
        </p>
        <div className="my-3 flex flex-wrap gap-5 text-sm">
          <span>{data.batches} עדכונים שנקלטו</span>
          <span>{data.samples} דגימות</span>
          <span className={data.failures ? "font-bold text-amber-600" : ""}>
            {data.failures} ניסיונות שנכשלו
          </span>
          <span className={data.dropped ? "font-bold text-rose-600" : ""}>
            {data.dropped} דגימות שאבדו
          </span>
        </div>
      </div>
      {(["game", "voxel"] as const).map((key) => {
        const service = data.services?.[key];
        return (
          <div key={key} className={card}>
            <h3 className="font-black">
              {key === "game" ? "שרת משחקים" : "שרת ווקסל"}
            </h3>
            {service ? (
              <>
                <p className="my-3">
                  {service.activeConnections} חיבורים ·{" "}
                  {service.activeRoomsCount} חדרים
                </p>
                <p className={muted}>
                  מדדי תהליך משותף לכלל השירות · אירועים לשנייה{" "}
                  {service.socketEventsPerSecond ?? "—"} · השהיה{" "}
                  {service.averageSocketEventLatencyMs ?? "—"} מ״ש · כשלים ב־5
                  דקות {service.socketEventFailuresLast5Min ?? "—"}
                </p>
                {!!service.rooms.length && (
                  <details className="mt-3">
                    <summary>פירוט חדרים</summary>
                    {service.rooms.map((r) => (
                      <div key={r.sessionId}>
                        {r.gameType} · {r.sessionId.slice(0, 8)} ·{" "}
                        {r.playerCount ?? r.connectionCount} משתתפים
                      </div>
                    ))}
                  </details>
                )}
              </>
            ) : (
              <p role="alert">השרת אינו זמין</p>
            )}
          </div>
        );
      })}
    </>
  );
}

export function AdminStatsSection({
  initialKid,
  catalog = [],
  schedule,
}: {
  initialKid?: string;
  catalog?: { game_url: string; name_he: string }[];
  schedule?: (grade: string, gender: string) => RecessScheduleSnapshot;
}) {
  const names = new Map(catalog.map((g) => [g.game_url, g.name_he]));
  const gameName = (key?: string) => (key ? (names.get(key) ?? key) : "—");
  const [view, setView] = useState<View>(initialKid ? "kid" : "overview");
  const [kid, setKid] = useState(initialKid);
  const [game, setGame] = useState("");
  const [grade, setGrade] = useState("");
  const [gender, setGender] = useState("");
  const [range, setRange] = useState([
    shift(today(), initialKid ? -29 : 0),
    today(),
  ]);
  const [from, to] = range;
  const [recess, setRecess] = useState("");
  const windows =
    from === to && schedule
      ? buildEffectiveDaySchedule(
          new Date(from).getUTCDay(),
          schedule(grade, gender),
        ).filter((segment) => segment.mode === "recess")
      : [];
  const selected = windows.find((segment) => segment.start_time === recess);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("recent");
  const live = view === "live",
    directory = view === "kids",
    health = view === "health";
  const {
    report: r,
    busy,
    error,
    refresh,
  } = usePlaygroundReport(view, {
    p_start: live || health ? null : (selected?.start_time ?? null),
    p_end: live || health ? null : (selected?.end_time ?? null),
    p_from: live || health ? today() : from,
    p_to: live || health ? today() : to,
    p_grade: health ? null : grade || null,
    p_gender: health ? null : gender || null,
    p_kid: view === "kid" ? (kid ?? null) : null,
    p_game: directory ? game || null : null,
    p_query: directory || live ? query : "",
    p_page: page,
    p_sort: directory || live ? sort : "recent",
  });
  function go(next: View, id?: string, filter = "") {
    setPage(0);
    setView(next);
    setSort("recent");
    setGame(filter);
    setKid(id);
    setQuery("");
    if (next === "kid" && live) dates(today(), today());
  }
  function dates(a: string, b: string) {
    if (a && b && a <= b && a >= shift(today(), -89) && b <= today()) {
      setRecess("");
      setRange([a, b]);
      setPage(0);
    }
  }
  const total = r?.view === "live" ? r.online : (r?.count ?? 0);
  const name = (id: string, label: string) => (
    <button className={link} onClick={() => go("kid", id)}>
      {label}
    </button>
  );
  const pickDay = (day: string) => {
    dates(day, day);
    if (view === "overview") {
      go("kids");
      setSort("active");
    }
  };
  const group = "grid gap-3 sm:grid-cols-2 xl:grid-cols-4";
  return (
    <section dir="rtl" className="space-y-4 text-slate-900 dark:text-white">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-2xl font-black">
          <Activity className="text-violet-500" />
          נתוני מגרש המשחקים
        </h2>
        <button
          className={control + " flex items-center gap-2"}
          disabled={busy}
          onClick={refresh}
        >
          <RefreshCw className={busy ? "animate-spin" : ""} size={16} />
          רענון {clock(r?.checked, false)}
        </button>
      </header>
      <nav className="flex flex-wrap gap-2">
        {(Object.keys(views) as (keyof typeof views)[]).map((v) => (
          <button
            key={v}
            aria-pressed={view === v || (view === "kid" && v === "kids")}
            onClick={() => go(v)}
            className="rounded-xl px-4 py-2 text-sm font-bold hover:bg-violet-500/10 aria-pressed:bg-violet-600 aria-pressed:text-white"
          >
            {views[v]}
          </button>
        ))}
      </nav>
      {!health && (
        <div className="flex flex-wrap items-center gap-2">
          {!live && (
            <>
              {(
                [
                  ["היום", 0],
                  ["אתמול", 1],
                  ["7 ימים", 7],
                  ["30 ימים", 30],
                ] as const
              ).map(([label, n]) => (
                <button
                  key={n}
                  className={control}
                  onClick={() =>
                    dates(
                      shift(today(), n <= 1 ? -n : 1 - n),
                      shift(today(), n === 1 ? -1 : 0),
                    )
                  }
                >
                  {label}
                </button>
              ))}
              <input
                className={control}
                aria-label="מתאריך"
                type="date"
                min={shift(today(), -89)}
                max={to}
                value={from}
                onChange={(e) => dates(e.target.value, to)}
              />
              <input
                className={control}
                aria-label="עד תאריך"
                type="date"
                min={from}
                max={today()}
                value={to}
                onChange={(e) => dates(from, e.target.value)}
              />
              {!!windows.length && (
                <select
                  className={control}
                  aria-label="הפסקה לפי המערכת הנוכחית"
                  value={selected?.start_time ?? ""}
                  onChange={(e) => {
                    setRecess(e.target.value);
                    setPage(0);
                  }}
                >
                  <option value="">כל היום</option>
                  {windows.map((w) => (
                    <option key={w.start_time} value={w.start_time}>
                      הפסקה {w.start_time}–{w.end_time}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {view !== "kid" && (
            <>
              <select
                aria-label="שכבה"
                className={control}
                value={grade}
                onChange={(e) => {
                  setRecess("");
                  setGrade(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">כל השכבות</option>
                {CLASS_GRADES.map((g) => (
                  <option key={g}>{g}</option>
                ))}
              </select>
              <select
                aria-label="קבוצה"
                className={control}
                value={gender}
                onChange={(e) => {
                  setRecess("");
                  setGender(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">כל הקבוצות</option>
                <option value="boy">בנים</option>
                <option value="girl">בנות</option>
              </select>
            </>
          )}
          {(live || directory) && (
            <form
              key={view}
              onSubmit={(e) => {
                e.preventDefault();
                setQuery(String(new FormData(e.currentTarget).get("q")).trim());
                setPage(0);
              }}
            >
              <input
                type="search"
                name="q"
                aria-label="שם"
                placeholder="שם או שם משתמש"
                className={control}
              />
              <button className={control}>חיפוש</button>
            </form>
          )}
          {live && (
            <select
              className={control}
              aria-label="סדר מחוברים"
              value={sort}
              onChange={(e) => {
                setSort(e.target.value);
                setPage(0);
              }}
            >
              <option value="recent">לפי חדר</option>
              <option value="game">לפי משחק</option>
              <option value="grade">לפי שכבה</option>
              <option value="name">לפי שם</option>
            </select>
          )}
          {directory && (
            <select
              aria-label="מיון"
              className={control}
              value={sort}
              onChange={(e) => {
                setSort(e.target.value);
                setPage(0);
              }}
            >
              <option value="active">פעילים בתקופה</option>
              <option value="recent">נראו לאחרונה</option>
              <option value="time">זמן שימוש</option>
              <option value="visits">ביקורים</option>
              <option value="name">שם</option>
            </select>
          )}
          {directory && game && (
            <button className={control} onClick={() => go("kids")}>
              {gameName(game)} ×
            </button>
          )}
        </div>
      )}
      {!live && !health && !!windows.length && (
        <p className={muted}>
          שעות ההפסקה לפי לוח הזמנים הנוכחי{" "}
          {grade && gender ? "לקבוצה" : "של בית הספר"}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-xl bg-amber-100 p-4 text-amber-950">
          העדכון נכשל. ייתכן שהנתונים המוצגים אינם עדכניים. נסו לרענן.
        </p>
      )}
      {busy && !r && <p role="status">טוען נתונים…</p>}
      {r && (
        <p className={muted}>
          שעון ישראל · תחילת מדידה {clock(r.since)} ·{" "}
          {live
            ? "חיבור אחרון בשש הדקות האחרונות. ייתכן עיכוב בזיהוי ניתוקים."
            : "זמן השימוש הוא אומדן לזמן שבו המגרש היה גלוי. נתונים מוקדמים יותר אינם זמינים."}
        </p>
      )}
      {r?.view === "overview" && (
        <>
          <div className={group}>
            <Metric
              title="מחוברים עכשיו"
              value={r.online}
              onClick={() => go("live")}
              detail="כולל לשוניות ברקע"
            />
            <Metric
              title="ילדים פעילים"
              value={r.kids}
              onClick={() => {
                go("kids");
                setSort("active");
              }}
              detail={
                r.comparison
                  ? "בתקופה הקודמת " + r.previous
                  : "אין תקופה קודמת מלאה"
              }
            />
            <Metric
              title="ביקורים"
              value={r.visits}
              detail={"שיא מחוברים במקביל " + r.peak}
            />
            <Metric
              title="זמן שימוש כולל"
              value={duration(r.duration)}
              detail={"ממוצע לילד " + duration(r.duration / (r.kids || 1))}
            />
          </div>
          <p className="text-sm font-semibold">
            {Math.round((100 * r.kids) / (r.registered || 1))}% מתוך{" "}
            {r.registered} רשומים · {r.returning} חוזרים ·{" "}
            {r.kids - r.returning} נצפו לראשונה בהיסטוריה הזמינה
          </p>
          <div className="grid gap-3 lg:grid-cols-2">
            {from === to ? (
              <Chart
                title="שיא מחוברים לפי רבע שעה"
                items={(r.curve ?? []).map((d) => ({
                  label: clock(d.bucket, false),
                  value: d.n,
                }))}
              />
            ) : (
              <Chart
                title="ילדים פעילים ביום"
                items={(r.days ?? []).map((d) => ({
                  label: d.day.slice(5),
                  value: d.kids,
                  select: () => pickDay(d.day),
                }))}
              />
            )}
            <Chart
              title="ילדים פעילים לפי שכבה"
              items={(r.grades ?? []).map((d) => ({
                label: d.grade,
                value: d.kids,
                select: () => {
                  setGrade(d.grade);
                  go("kids");
                  setSort("active");
                },
              }))}
            />
          </div>
        </>
      )}
      {r?.view === "kid" && (
        <>
          <button className={link} onClick={() => go("kids")}>
            חזרה לרשימת הילדים
          </button>
          <h3 className="text-xl font-black">
            {r.profile?.name} · {r.profile?.username}
          </h3>
          <div className={group}>
            <Metric title="ביקורים" value={r.profile?.visits} />
            <Metric
              title="זמן שימוש"
              value={duration(r.profile?.duration ?? 0)}
            />
            <Metric title="הזמנות למשחק" value={r.challenges} />
            <Metric title="הודעות בחדרי משחקי לוח" value={r.messages} />
          </div>
          <Chart
            title="ימי פעילות · בחירת יום תציג את האירועים שלו"
            items={(r.days ?? []).map((d) => ({
              label: d.day.slice(5),
              value: d.kids,
              select: () => pickDay(d.day),
            }))}
          />
        </>
      )}
      {r?.view === "kids" && (
        <Table
          title={"ילדים · " + r.count}
          headers={[
            "שם",
            "שכבה",
            "נראה לאחרונה",
            "ביקורים",
            "זמן שימוש",
            "משחק מוביל",
          ]}
          rows={(r.rows ?? []).map((k) => [
            name(k.id, k.name + " · " + k.username),
            k.grade,
            k.seen ? clock(k.seen) : "טרם נצפה",
            k.visits,
            duration(k.duration),
            gameName(k.game),
          ])}
        />
      )}
      {r?.view === "live" && (
        <Table
          title={"מחוברים · " + r.online}
          headers={[
            "שם",
            "שכבה",
            "פעילות",
            "משחק",
            "חדר",
            "כניסה",
            "משך חיבור",
            "דיווח אחרון",
          ]}
          rows={(r.rows ?? []).map((k) => [
            name(k.kid, k.name),
            k.grade,
            labels[k.state],
            gameName(k.game),
            k.room ? (
              <a
                className={link}
                href={"/play/" + k.room + "?mode=observer"}
                target="_blank"
                rel="noreferrer"
              >
                {k.room.slice(0, 8)} · צפייה
              </a>
            ) : (
              "—"
            ),
            clock(k.entered),
            duration((Date.parse(r.checked) - Date.parse(k.entered)) / 1000),
            clock(k.seen),
          ])}
        />
      )}
      {r &&
        (r.view === "overview" || r.view === "games" || r.view === "kid") && (
          <Table
            title={r.view === "overview" ? "משחקים מובילים" : "פעילות במשחקים"}
            headers={[
              "משחק",
              "שחקנים",
              "הפעלות",
              "זמן משחק",
              "ממוצע להפעלה",
              "שיחקו שוב",
              "המתנה",
              "צופים",
              "כשלי הפעלה",
            ]}
            rows={(r.games ?? []).map((g) => [
              <button
                className={link}
                onClick={() => go("kids", undefined, g.game)}
              >
                {g.name || g.game}
              </button>,
              g.players,
              g.plays,
              duration(g.duration),
              g.plays ? duration(g.duration / g.plays) : "—",
              g.repeats,
              duration(g.waiting),
              g.watchers,
              g.failures,
            ])}
          />
        )}
      {r && (r.view === "overview" || r.view === "kid") && (
        <Table
          title={r.view === "overview" ? "פעילות אחרונה" : "ציר זמן"}
          headers={[
            "התחלה",
            "עד",
            r.view === "kid" ? "ביקור" : "ילד",
            "פעילות",
            "משחק",
            "משך",
          ]}
          rows={(r.rows ?? []).map((e) => [
            clock(e.a),
            clock(e.b),
            r.view === "kid" ? e.visit : name(e.kid, e.name),
            labels[e.state],
            gameName(e.game),
            duration((Date.parse(e.b) - Date.parse(e.a)) / 1000),
          ])}
        />
      )}
      {r?.view === "health" && <Health data={r} />}
      {(page > 0 || total > 50) && (
        <div className="flex items-center justify-center gap-3">
          <button
            aria-label="הקודם"
            className={control}
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            <ChevronRight />
          </button>
          {page + 1} / {Math.ceil(total / 50)}
          <button
            aria-label="הבא"
            className={control}
            disabled={(page + 1) * 50 >= total}
            onClick={() => setPage(page + 1)}
          >
            <ChevronLeft />
          </button>
        </div>
      )}
    </section>
  );
}
