import { backendUnavailable } from "./featureRecovery";
import { supabase } from "@/lib/supabase";
import {
  isWithinPlaygroundRecess,
  playgroundRecessEndsAt,
  type ClassRecessException,
  type ClassRecessSchedule,
  type RecessWindow,
} from "@playground/game-logic";

export type PlaygroundRole = "kid" | "teacher" | "admin";

export type PlaygroundAccessResult = { schoolNow?: () => number } & (
  | { allowed: true; role: PlaygroundRole; expiresAt?: number }
  | {
      allowed: false;
      role?: PlaygroundRole;
      opensAt?: number;
      reason:
        | "inactive_profile"
        | "missing_profile"
        | "outside_recess"
        | "profile_error"
        | "schedule_error"
        | "unknown_role";
      message: string;
    }
);

export const RECESS_ACCESS_CACHE_MS = 30_000;
export const RECESS_RECHECK_MS = 30_000;

const RECESS_DENIED_MESSAGE = "לא ניתן להתחבר מחוץ לשעות ההפסקה";

let defaultScheduleCache: { rows: RecessWindow[]; expiresAt: number } | null =
  null;
const classScheduleCache = new Map<
  string,
  { schedule: ClassRecessSchedule | null; expiresAt: number }
>();

async function loadActiveDefaultRecessSchedules(): Promise<RecessWindow[]> {
  const now = Date.now();
  if (defaultScheduleCache && defaultScheduleCache.expiresAt > now) {
    return defaultScheduleCache.rows;
  }

  const { data, error } = await supabase
    .from("recess_schedules")
    .select("day_of_week, start_time, end_time, is_active")
    .eq("is_active", true);

  if (error) {
    throw new Error(error.message);
  }

  const rows = (data ?? []) as RecessWindow[];
  defaultScheduleCache = { rows, expiresAt: now + RECESS_ACCESS_CACHE_MS };
  return rows;
}

export function isKidAllowedByRecess(
  schedules: RecessWindow[],
  now = new Date(),
): boolean {
  return isWithinPlaygroundRecess(now, { defaultWindows: schedules });
}

async function loadClassRecessSchedule(
  grade: string,
  gender: "boy" | "girl",
): Promise<ClassRecessSchedule | null> {
  const cacheKey = `${grade}:${gender}`;
  const now = Date.now();
  const cached = classScheduleCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.schedule;

  const { data: setting, error: settingError } = await supabase
    .from("class_recess_schedule_settings")
    .select("override_enabled")
    .eq("grade", grade)
    .eq("gender", gender)
    .maybeSingle();
  if (settingError) throw new Error(settingError.message);

  if (!setting) {
    classScheduleCache.set(cacheKey, {
      schedule: null,
      expiresAt: now + RECESS_ACCESS_CACHE_MS,
    });
    return null;
  }

  const { data: exceptions, error: exceptionsError } = await supabase
    .from("class_recess_schedule_exceptions")
    .select("day_of_week, start_time, end_time, mode, is_active")
    .eq("grade", grade)
    .eq("gender", gender);
  if (exceptionsError) throw new Error(exceptionsError.message);

  const schedule: ClassRecessSchedule = {
    overrideEnabled: Boolean(setting.override_enabled),
    exceptions: (exceptions ?? []) as ClassRecessException[],
  };
  classScheduleCache.set(cacheKey, {
    schedule,
    expiresAt: now + RECESS_ACCESS_CACHE_MS,
  });
  return schedule;
}

async function checkPlaygroundAccess(
  userId: string,
  now = new Date(),
): Promise<PlaygroundAccessResult> {
  const { data: adminRow, error: adminError } = await supabase
    .from("admin_profiles")
    .select("id")
    .eq("id", userId)
    .maybeSingle();

  if (adminError) {
    return {
      allowed: false,
      reason: "profile_error",
      message: "לא ניתן לבדוק הרשאות משתמש כרגע.",
    };
  }

  if (adminRow) {
    return { allowed: true, role: "admin" };
  }

  const { data: profile, error: profileError } = await supabase
    .from("kid_profiles")
    .select("role, is_active, grade, gender")
    .eq("id", userId)
    .maybeSingle();

  if (profileError) {
    return {
      allowed: false,
      reason: "profile_error",
      message: "לא ניתן לבדוק הרשאות משתמש כרגע.",
    };
  }

  if (!profile) {
    return {
      allowed: false,
      reason: "missing_profile",
      message: "לא נמצא פרופיל פעיל למשתמש.",
    };
  }

  const role = (profile as { role?: string }).role;
  const isActive = (profile as { is_active?: boolean }).is_active;

  if (!isActive) {
    return {
      allowed: false,
      reason: "inactive_profile",
      message: "הפרופיל אינו פעיל כרגע.",
    };
  }

  if (role === "teacher") {
    return { allowed: true, role: "teacher" };
  }

  if (role !== "kid") {
    return {
      allowed: false,
      reason: "unknown_role",
      message: "תפקיד המשתמש אינו מוכר.",
    };
  }

  try {
    const profileData = profile as { grade?: string; gender?: "boy" | "girl" };
    if (
      !profileData.grade ||
      (profileData.gender !== "boy" && profileData.gender !== "girl")
    ) {
      throw new Error("missing_class_profile");
    }
    const [schedules, classSchedule] = await Promise.all([
      loadActiveDefaultRecessSchedules(),
      loadClassRecessSchedule(profileData.grade, profileData.gender),
    ]);
    const snapshot = { defaultWindows: schedules, classSchedule };
    if (isWithinPlaygroundRecess(now, snapshot)) {
      const expiresAt = playgroundRecessEndsAt(now, snapshot);
      return expiresAt === null
        ? { allowed: true, role: "kid" }
        : { allowed: true, role: "kid", expiresAt };
    }
  } catch {
    return {
      allowed: false,
      role: "kid",
      reason: "schedule_error",
      message: "לא ניתן לבדוק את זמני ההפסקה כרגע.",
    };
  }

  return {
    allowed: false,
    role: "kid",
    reason: "outside_recess",
    message: RECESS_DENIED_MESSAGE,
  };
}

export function clearRecessScheduleCacheForTests(): void {
  defaultScheduleCache = null;
  classScheduleCache.clear();
}

export function temporaryAccessFailure(
  result: PlaygroundAccessResult,
): boolean {
  return (
    !result.allowed &&
    ["profile_error", "schedule_error"].includes(result.reason)
  );
}

/** An unavailable check cannot erase a known decision or extend its recess cutoff. */
export function accessAfterCheck(
  previous: PlaygroundAccessResult | null,
  next: PlaygroundAccessResult,
  now?: number,
): PlaygroundAccessResult {
  const result = temporaryAccessFailure(next) && previous ? previous : next;
  if (
    result.allowed &&
    result.expiresAt !== undefined &&
    result.expiresAt <= (now ?? result.schoolNow?.() ?? Date.now())
  )
    return {
      allowed: false,
      role: result.role,
      reason: "outside_recess",
      message: RECESS_DENIED_MESSAGE,
    };
  return result;
}

function openingTime(now: Date, snapshot: {
  defaultWindows: RecessWindow[];
  classSchedule: ClassRecessSchedule | null;
}): number | undefined {
  if (!snapshot.defaultWindows.length &&
      !snapshot.classSchedule?.exceptions.some((row) => row.is_active && row.mode === "recess")) return;
  const firstMinute = Math.floor(now.getTime() / 60_000) * 60_000 + 60_000;
  // Use UTC instants for a weekly schedule in Jerusalem, including clock changes.
  for (let minute = 0; minute < 8 * 24 * 60; minute++) {
    const time = firstMinute + minute * 60_000;
    if (isWithinPlaygroundRecess(new Date(time), snapshot)) return time;
  }
}

export async function getPlaygroundAccessSnapshot(
  userId: string,
  legacy = false,
): Promise<{ result: PlaygroundAccessResult; legacy: boolean }> {
  if (legacy) return { result: await getPlaygroundAccessForUser(userId), legacy: true };
  const started = performance.now();
  const { data, error } = await supabase.rpc("playground_access_snapshot").abortSignal(AbortSignal.timeout(8000));
  if (error && backendUnavailable(error))
    return { result: await getPlaygroundAccessForUser(userId), legacy: true };
  if (error || !data) throw error ?? new Error("Missing playground access snapshot");
  const profile = data.profile;
  let result: PlaygroundAccessResult;
  if (data.admin === true) result = { allowed: true, role: "admin" };
  else if (!profile) result = { allowed: false, reason: "missing_profile", message: "לא נמצא פרופיל פעיל למשתמש." };
  else if (!profile.is_active) result = { allowed: false, reason: "inactive_profile", message: "הפרופיל אינו פעיל כרגע." };
  else if (profile.role === "teacher") result = { allowed: true, role: "teacher" };
  else if (profile.role !== "kid") result = { allowed: false, reason: "unknown_role", message: "תפקיד המשתמש אינו מוכר." };
  else if (!profile.grade || !["boy", "girl"].includes(profile.gender))
    result = { allowed: false, role: "kid", reason: "schedule_error", message: "לא ניתן לבדוק את זמני ההפסקה כרגע." };
  else {
    const snapshot = { defaultWindows: data.defaultWindows, classSchedule: data.classSchedule };
    // Anchor absolute schedule deadlines to the RPC clock. Estimate transit at
    // half the round trip, then advance independently of device clock changes.
    const received = performance.now();
    const atReceipt = data.serverNowMs + (received - started) / 2;
    const schoolNow = Number.isSafeInteger(data.serverNowMs) && data.serverNowMs > 0
      ? () => Math.floor(atReceipt + (performance.now() - received))
      : Date.now;
    const now = new Date(schoolNow());
    result = isWithinPlaygroundRecess(now, snapshot)
      ? { allowed: true, role: "kid", schoolNow, expiresAt: playgroundRecessEndsAt(now, snapshot) ?? undefined }
      : { allowed: false, role: "kid", schoolNow, reason: "outside_recess", opensAt: openingTime(now, snapshot), message: RECESS_DENIED_MESSAGE };
  }
  return { result, legacy: false };
}

export async function getPlaygroundAccessForUser(
  userId: string,
  now = new Date(),
): Promise<PlaygroundAccessResult> {
  try {
    return await checkPlaygroundAccess(userId, now);
  } catch {
    return {
      allowed: false,
      reason: "profile_error",
      message: "לא ניתן לבדוק כרגע את החיבור. ננסה שוב בקרוב.",
    };
  }
}
