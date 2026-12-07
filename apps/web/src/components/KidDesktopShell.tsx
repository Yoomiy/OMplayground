import type { ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { GraduationCap, Home, LogOut, UserRound } from "lucide-react";
import { useOnlinePresence } from "@/hooks/usePresence";
import { useProfile } from "@/hooks/useProfile";
import { KidAvatar } from "@/components/KidAvatar";
import { SchoolLogo } from "@/components/SchoolLogo";
import { ThemeToggle } from "@/components/ThemeToggle";
import { discardMySoloWaitingSessions } from "@/lib/pausedSessionActions";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/cn";
import { reportCaughtError } from "@/utils/telemetry";

export function desktopPanelClass(
  className?: string,
  { backdropBlur = true }: { backdropBlur?: boolean } = {}
) {
  return cn(
    "rounded-2xl border border-slate-200/90 bg-white/85 shadow-[0_4px_24px_rgba(15,23,42,0.06)] dark:border-white/10 dark:bg-white/5 dark:shadow-[0_4px_24px_rgba(0,0,0,0.4)]",
    backdropBlur && "backdrop-blur-md",
    className
  );
}

function navClass({ isActive }: { isActive: boolean }) {
  return cn(
    "inline-flex min-h-11 items-center gap-2 rounded-2xl px-4 py-2.5 text-sm font-black transition-all duration-200",
    isActive
      ? "bg-gradient-to-r from-violet-500 to-indigo-500 text-white shadow-[0_4px_12px_rgba(139,92,246,0.5)] scale-105"
      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white"
  );
}

export function KidDesktopShell({
  title,
  subtitle,
  children,
  actions,
  className,
  contentClassName
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { profile } = useProfile();
  const isTeacher = profile?.role === "teacher";
  const { onlineUserIds } = useOnlinePresence();

  async function logout() {
    const { error } = await discardMySoloWaitingSessions();
    if (error) {
      console.error(error);
      reportCaughtError("Solo waiting-session cleanup failed", error, { appArea: "kid-shell", operation: "logout-cleanup" });
    }
    await supabase.auth.signOut();
    navigate("/login", { replace: true });
  }

  return (
    <div className={cn("min-h-screen px-3 py-4 sm:px-5", className)}>
      <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5">

        {/* ── Header ── */}
        <header className="rounded-3xl border border-slate-200/90 bg-white/85 shadow-[0_4px_24px_rgba(15,23,42,0.06)] dark:border-white/10 dark:bg-white/5 dark:shadow-[0_4px_24px_rgba(0,0,0,0.4)] backdrop-blur-md px-4 py-3.5 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3">

            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <div className="shrink-0 border-e border-slate-200 pe-2 dark:border-white/10 sm:pe-3">
                <SchoolLogo className="w-16 sm:w-24" />
              </div>
              {profile && (
                <div className="animate-kid-float shrink-0">
                  <KidAvatar
                    profile={profile}
                    className="size-10 min-h-10 min-w-10 rounded-2xl border-2 border-slate-300 shadow-lg dark:border-white/30 sm:size-12 sm:min-h-12 sm:min-w-12"
                  />
                </div>
              )}
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-500 dark:text-white/50 truncate">
                  {profile?.full_name
                    ? `שלום, ${profile.full_name} 👋 · כיתה ${profile.grade}`
                    : "אזור משחקים"}
                </p>
                <h1 className="break-words text-base font-black leading-tight text-slate-900 dark:text-white sm:truncate sm:text-xl">
                  {title}
                </h1>
                {subtitle ? (
                  <p className="mt-0.5 text-xs font-bold text-slate-500 dark:text-white/40 truncate">{subtitle}</p>
                ) : null}
              </div>
            </div>

            {/* Right side: Nav */}
            <nav className="flex flex-wrap items-center gap-1.5" aria-label="ניווט ראשי">
              <NavLink to="/home" className={navClass}>
                <Home className="size-4" aria-hidden />
                <span>בית</span>
              </NavLink>
              {isTeacher ? (
                <NavLink to="/teacher" className={navClass}>
                  <GraduationCap className="size-4" aria-hidden />
                  <span>כלי מורה</span>
                </NavLink>
              ) : null}
              {!isTeacher ? (
                <NavLink to="/profile" className={navClass}>
                  <UserRound className="size-4" aria-hidden />
                  <span>פרופיל</span>
                </NavLink>
              ) : null}
              <ThemeToggle />
              <button
                type="button"
                className="inline-flex min-h-11 items-center gap-2 rounded-2xl px-4 py-2.5 text-sm font-black text-slate-600 hover:bg-rose-50 hover:text-rose-600 dark:text-white/60 dark:hover:bg-white/10 dark:hover:text-white transition"
                onClick={() => void logout()}
              >
                <LogOut className="size-4" aria-hidden />
                יציאה
              </button>
            </nav>
          </div>

          {isTeacher ? (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-500/10 dark:text-emerald-200">
              <span>מצב משחק של מורה · הזהות וכלי הניהול שלך נשארים פעילים</span>
              <Link className="underline decoration-2 underline-offset-4 hover:text-emerald-950 dark:hover:text-white" to="/teacher">
                לאזור הניהול
              </Link>
            </div>
          ) : null}

          {/* Online count strip */}
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 dark:border-white/10 pt-2.5 text-xs font-bold text-slate-500 dark:text-white/50">
            <span className="inline-flex items-center gap-2">
              <span className="relative flex size-2.5">
                <span className="absolute inline-flex size-full rounded-full bg-emerald-400 opacity-75 animate-ping" />
                <span className="relative inline-flex size-2.5 rounded-full bg-emerald-400" />
              </span>
              {onlineUserIds.size} ילדים מחוברים עכשיו!
            </span>
            {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
            {!actions && location.pathname !== "/home" ? (
              <Link className="text-violet-600 hover:text-violet-700 dark:text-violet-400 dark:hover:text-violet-300 underline decoration-2 underline-offset-4 transition-colors font-bold" to="/home">
                חזרה ללוח
              </Link>
            ) : null}
          </div>
        </header>

        <main className={cn("min-w-0", contentClassName)}>{children}</main>
      </div>
    </div>
  );
}
