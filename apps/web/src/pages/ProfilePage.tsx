import { validateNewPassword } from "@/lib/password";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import {
  AVATAR_MAX_BYTES,
  fetchAvatarPresets,
  updateMyProfile,
  uploadAvatar,
  type AvatarPreset
} from "@/lib/profileApi";
import { KidAvatar } from "@/components/KidAvatar";
import { KidDesktopShell, desktopPanelClass } from "@/components/KidDesktopShell";
import { kidFieldInputClass, kidFieldLabelClass } from "@/lib/fieldStyles";
import { useTheme } from "@/context/ThemeContext";
import { cn } from "@/lib/cn";
import { PasswordInput } from "@/components/PasswordInput";

const COLORS = [
  "#3B82F6",
  "#8B5CF6",
  "#EC4899",
  "#F59E0B",
  "#10B981",
  "#EF4444",
  "#06B6D4",
  "#6366F1"
];

export function ProfilePage() {
  const { user } = useAuth();
  const { profile, loading, error, refetch } = useProfile();
  const { theme, setTheme } = useTheme();
  const [presets, setPresets] = useState<AvatarPreset[]>([]);
  const [fullName, setFullName] = useState("");
  const [avatarColor, setAvatarColor] = useState(COLORS[0]);
  const [avatarPresetId, setAvatarPresetId] = useState<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await fetchAvatarPresets();
        if (!cancelled) setPresets(rows);
      } catch (e) {
        if (!cancelled) {
          setErr(e instanceof Error ? e.message : "טעינת אווטארים נכשלה");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!profile) return;
    setFullName(profile.full_name);
    setAvatarColor(profile.avatar_color);
    setAvatarPresetId(profile.avatar_preset_id);
    setAvatarUrl(profile.avatar_url);
  }, [profile]);

  const draftProfile = useMemo(
    () =>
      profile
        ? {
            ...profile,
            full_name: fullName || profile.full_name,
            avatar_color: avatarColor,
            avatar_preset_id: avatarPresetId,
            avatar_url: avatarUrl
          }
        : null,
    [avatarColor, avatarPresetId, avatarUrl, fullName, profile]
  );

  async function saveProfile() {
    if (!profile) return;
    setErr(null);
    setMsg(null);
    setBusy("profile");
    try {
      await updateMyProfile({
        full_name: fullName,
        avatar_color: avatarColor,
        avatar_preset_id: avatarPresetId,
        avatar_url: avatarUrl
      });
      await refetch();
      setMsg("הפרופיל נשמר");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "שמירת הפרופיל נכשלה");
    } finally {
      setBusy(null);
    }
  }

  async function changePassword() {
    setErr(null);
    setMsg(null);
    const validationError = validateNewPassword(password, confirmPassword);
    if (validationError) {
      setErr(validationError);
      return;
    }
    setBusy("password");
    try {
      const { error: passErr } = await supabase.auth.updateUser({ password });
      if (passErr) throw passErr;
      setPassword("");
      setConfirmPassword("");
      setMsg("הסיסמה עודכנה");
    } catch {
      setErr("לא ניתן לעדכן את הסיסמה כרגע. אפשר לנסות שוב");
    } finally {
      setBusy(null);
    }
  }

  async function handleFile(file: File | undefined) {
    if (!file || !user) return;
    setErr(null);
    setMsg(null);
    setBusy("avatar");
    try {
      const url = await uploadAvatar(user.id, file);
      setAvatarUrl(url);
      setAvatarPresetId(null);
      setMsg(`התמונה הועלתה ונשמרה עד ${Math.round(AVATAR_MAX_BYTES / 1024)}KB`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "העלאת התמונה נכשלה");
    } finally {
      setBusy(null);
    }
  }

  if (loading && !profile) {
    return <p className="p-6 text-sm text-white/50">טוען…</p>;
  }

  if (!profile || !draftProfile) {
    return (
      <div className="mx-auto max-w-lg p-6">
        <p className="rounded-2xl border border-amber-400/40 dark:border-amber-400/30 bg-amber-500/15 dark:bg-amber-500/10 px-4 py-3 text-sm font-bold text-amber-800 dark:text-amber-300">
          ⚠️ {error ?? "לא נמצא פרופיל"}
        </p>
        <Link
          to="/home"
          className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl border border-slate-200 dark:border-white/10 bg-white dark:bg-white/5 px-5 py-2.5 text-sm font-black text-slate-700 dark:text-white/70 hover:bg-slate-100 dark:hover:bg-white/10 hover:text-slate-900 dark:hover:text-white hover:-translate-y-0.5 transition-all duration-200 shadow-sm"
        >
          בית 🏠
        </Link>
      </div>
    );
  }

  return (
    <KidDesktopShell
      title="הפרופיל שלי"
      subtitle={`${profile.full_name} · @${profile.username} · כיתה ${profile.grade}`}
      contentClassName="grid gap-4 xl:grid-cols-[320px_minmax(0,1fr)_320px]"
    >
      <aside className={desktopPanelClass("p-5")}>
        <div className="flex flex-col items-center text-center">
          <KidAvatar
            profile={draftProfile}
            presets={presets}
            className="size-32 min-h-32 min-w-32 rounded-2xl text-5xl"
          />
          <h2 className="mt-4 text-2xl font-black text-slate-900 dark:text-white">
            {fullName || profile.full_name}
          </h2>
          <p className="text-sm font-bold text-slate-500 dark:text-white/50">
            @{profile.username}
          </p>
          <p className="mt-1.5 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200 dark:bg-indigo-500/25 dark:text-indigo-300 dark:border-indigo-400/20 px-3 py-1 text-sm font-black">
            כיתה {profile.grade}
          </p>
        </div>
      </aside>

      {err ? (
        <p className="xl:col-span-3 rounded-2xl border border-amber-400/40 dark:border-amber-400/30 bg-amber-500/15 dark:bg-amber-500/10 px-4 py-3 text-sm font-bold text-amber-800 dark:text-amber-300">
          ⚠️ {err}
        </p>
      ) : null}
      {msg ? (
        <p className="xl:col-span-3 rounded-2xl border border-emerald-400/40 dark:border-emerald-400/30 bg-emerald-500/15 dark:bg-emerald-500/10 px-4 py-3 text-sm font-bold text-emerald-800 dark:text-emerald-300">
          ✅ {msg}
        </p>
      ) : null}

      <section className={desktopPanelClass("p-5")}>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
          <KidAvatar
            profile={draftProfile}
            presets={presets}
            className="size-24 min-h-24 min-w-24 rounded-2xl text-4xl"
          />
          <div className="min-w-0 flex-1 space-y-4">
            <label className={`flex flex-col gap-2 ${kidFieldLabelClass}`}>
              שם תצוגה
              <input
                className={kidFieldInputClass}
                value={fullName}
                maxLength={80}
                onChange={(e) => setFullName(e.target.value)}
              />
            </label>

            <div className="space-y-2">
              <p className={kidFieldLabelClass}>צבע רקע</p>
              <div className="flex flex-wrap gap-2">
                {COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={cn(
                      "size-9 rounded-full border-2 transition-all duration-200",
                      avatarColor === color
                        ? "border-white scale-110 shadow-[0_0_12px_rgba(255,255,255,0.4)]"
                        : "border-transparent hover:scale-105"
                    )}
                    style={{ backgroundColor: color }}
                    aria-label={`בחר צבע ${color}`}
                    onClick={() => setAvatarColor(color)}
                  />
                ))}
              </div>
            </div>

            <label className={`flex flex-col gap-2 ${kidFieldLabelClass}`}>
              העלאת תמונה
              <input
                className={kidFieldInputClass}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={busy !== null}
                onChange={(e) => void handleFile(e.target.files?.[0])}
              />
              <span className="text-xs font-bold text-slate-500 dark:text-white/40">
                התמונה תידחס אוטומטית עד 512KB
              </span>
            </label>

            {avatarUrl ? (
              <button
                type="button"
                className="rounded-2xl bg-rose-500/10 border border-rose-500/20 px-4 py-2 text-xs font-black text-rose-600 dark:text-rose-400 hover:bg-rose-500 hover:text-white hover:-translate-y-0.5 transition-all duration-200 disabled:opacity-50 shrink-0"
                disabled={busy !== null}
                onClick={() => setAvatarUrl(null)}
              >
                הסר תמונה
              </button>
            ) : null}
          </div>
        </div>

        <div className="mt-5 space-y-3 border-t border-slate-200 dark:border-white/10 pt-5">
          <h2 className="text-lg font-black text-slate-900 dark:text-white">אווטארים מוכנים</h2>
          {presets.length === 0 ? (
            <p className="text-sm font-bold text-slate-500 dark:text-white/50">אין אווטארים מוגדרים כרגע.</p>
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={cn(
                    "rounded-2xl border px-3 py-2.5 text-sm font-black transition-all duration-200",
                    avatarPresetId === preset.key
                      ? "border-violet-500 bg-violet-100 text-violet-900 shadow-sm dark:border-violet-400 dark:bg-violet-500/20 dark:text-violet-300"
                      : "border-slate-200 bg-white/70 text-slate-700 hover:border-slate-300 hover:bg-white dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:border-white/20 dark:hover:bg-white/10"
                  )}
                  onClick={() => {
                    setAvatarPresetId(preset.key);
                    setAvatarUrl(null);
                  }}
                >
                  <span className="text-xl" aria-hidden>
                    {preset.emoji}
                  </span>{" "}
                  {preset.label_he}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="mt-5 w-full rounded-2xl bg-gradient-to-r from-violet-500 to-indigo-500 border border-violet-400/50 py-3.5 text-sm font-black text-white shadow-[0_4px_12px_rgba(139,92,246,0.3)] hover:shadow-[0_4px_16px_rgba(139,92,246,0.5)] hover:-translate-y-0.5 active:translate-y-0 transition-all duration-200 disabled:opacity-50"
          disabled={busy !== null || !fullName.trim()}
          onClick={() => void saveProfile()}
        >
          {busy === "profile" ? "שומר…" : busy === "avatar" ? "מעלה תמונה…" : "שמור פרופיל"}
        </button>
      </section>

      <aside className="space-y-4">
        <section className={desktopPanelClass("p-5")}>
          <h2 className="text-lg font-black text-slate-900 dark:text-white">ערכת נושא</h2>
          <p className="mt-1 text-xs font-bold text-slate-500 dark:text-white/50">בחרו את מראה האתר המועדף עליכם</p>
          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setTheme("light")}
              className={cn(
                "flex flex-col items-center gap-2 rounded-2xl p-3 text-center border transition-all duration-200",
                theme === "light"
                  ? "border-amber-400 bg-amber-500/20 text-amber-950 dark:text-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.3)] scale-[1.02]"
                  : "border-slate-200 dark:border-white/10 bg-white/50 dark:bg-white/5 hover:border-amber-300/50"
              )}
            >
              <span className="text-2xl" aria-hidden>☀️</span>
              <span className="text-xs font-black">מצב יום</span>
            </button>
            <button
              type="button"
              onClick={() => setTheme("dark")}
              className={cn(
                "flex flex-col items-center gap-2 rounded-2xl p-3 text-center border transition-all duration-200",
                theme === "dark"
                  ? "border-violet-400 bg-violet-500/20 text-white shadow-[0_0_12px_rgba(139,92,246,0.3)] scale-[1.02]"
                  : "border-slate-200 dark:border-white/10 bg-white/50 dark:bg-white/5 hover:border-violet-400/50"
              )}
            >
              <span className="text-2xl" aria-hidden>🌙</span>
              <span className="text-xs font-black">מצב לילה</span>
            </button>
          </div>
        </section>

        <section className={desktopPanelClass("p-5")}>
          <h2 className="text-lg font-black text-slate-900 dark:text-white">קיצורים</h2>
          <Link
            to="/inbox"
            className="mt-4 w-full flex items-center justify-center rounded-2xl bg-gradient-to-r from-violet-500 to-indigo-500 border border-violet-400/50 py-3.5 text-sm font-black text-white shadow-[0_4px_12px_rgba(139,92,246,0.3)] hover:shadow-[0_4px_16px_rgba(139,92,246,0.5)] hover:-translate-y-0.5 transition-all duration-200"
          >
            תיבת הדואר שלי ✉️
          </Link>
        </section>
 
        {/* TODO: Stats section needs to be redesigned/transformed before re-adding.
        <section className={desktopPanelClass("p-5")}>
          <h2 className="text-lg font-black text-white">סטטיסטיקות</h2>
          {Object.keys(profile.best_scores).length === 0 ? (
            <p className="mt-2 text-sm font-bold text-white/50">
              עדיין אין שיאים שמורים.
            </p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {Object.entries(profile.best_scores).map(([game, score]) => (
                <li
                  key={game}
                  className="flex justify-between rounded-2xl border border-white/10 bg-white/5 px-4 py-2.5"
                >
                  <span className="font-bold text-white/60">{game}</span>
                  <span className="font-black text-white">{score}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        */}
      </aside>

      <section className={desktopPanelClass("p-5 xl:col-start-2")}>
        <h2 className="text-lg font-black text-white">שינוי סיסמה</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className={`flex flex-col gap-2 ${kidFieldLabelClass}`}>
            סיסמה חדשה
            <PasswordInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <label className={`flex flex-col gap-2 ${kidFieldLabelClass}`}>
            אימות סיסמה
            <PasswordInput
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
        </div>
        <button
          type="button"
          className="mt-4 rounded-2xl bg-slate-900 text-white hover:bg-slate-800 border border-slate-800 dark:bg-white/10 dark:border-white/20 dark:hover:bg-white/15 dark:text-white px-6 py-2.5 text-xs font-black hover:-translate-y-0.5 active:translate-y-0 transition-all duration-200 disabled:opacity-50"
          disabled={busy !== null || !password || !confirmPassword}
          onClick={() => void changePassword()}
        >
          {busy === "password" ? "מעדכן…" : "עדכן סיסמה"}
        </button>
      </section>
    </KidDesktopShell>
  );
}
