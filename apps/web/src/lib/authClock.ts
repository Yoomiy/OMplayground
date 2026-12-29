import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { serverClock } from "./serverClock";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// Read only the expiry hint for SDK scheduling. Authorization stays server-side.
// Leave PKCE keys, malformed records and unknown session formats untouched.
function withExpiry(value: string, offset: number): string {
  try {
    const session = JSON.parse(value);
    if (!Number.isSafeInteger(session?.expires_at) || typeof session.refresh_token !== "string") return value;
    const payload = session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const { exp } = JSON.parse(atob(payload));
    if (!Number.isSafeInteger(exp) || exp <= 0 || session.expires_at === exp + offset) return value;
    return JSON.stringify({ ...session, expires_at: exp + offset });
  } catch {
    return value;
  }
}

export function authClockStorage(store: Store, clock = serverClock) {
  let previous: { user: string; at: number } | undefined;
  let guard: { token: string; at: number; issued: number; wall: number } | undefined;

  return {
    // Called from the existing SDK listener. Never call auth from this callback.
    observeAuth(event: AuthChangeEvent, session: Session | null) {
      if (event === "SIGNED_OUT" || event === "SIGNED_IN") {
        previous = guard = undefined;
      }
      if (event !== "TOKEN_REFRESHED" || !session) return false;
      const at = performance.now();
      const rapid = previous?.user === session.user.id && at - previous.at <= 10_000;
      previous = { user: session.user.id, at };
      guard = undefined;
      const exp = session.expires_at;
      if (!rapid || !exp || clock.authNow() !== undefined ||
          !Number.isSafeInteger(session.expires_in) || session.expires_in <= 0) return false;
      // Estimate issuance only for this token. Never persist or share the estimate.
      const issued = (exp - session.expires_in) * 1000;
      if (Date.now() - issued < 30_000) return false;
      guard = { token: session.access_token, at, issued, wall: Date.now() };
      return true;
    },
    getItem(key: string) {
      const value = store.getItem(key);
      if (!value) return value;
      let serverTime = clock.authNow();
      if (serverTime !== undefined || (guard &&
          Math.abs(Date.now() - guard.wall - (performance.now() - guard.at)) > 5000)) guard = undefined;
      else if (guard) {
        try {
          if (JSON.parse(value)?.access_token === guard.token)
            serverTime = guard.issued + (performance.now() - guard.at);
        } catch { return value; }
      }
      if (serverTime === undefined) return value;
      const offset = Date.now() - serverTime;
      return Math.abs(offset) >= 30_000 ? withExpiry(value, Math.round(offset / 1000)) : value;
    },
    setItem(key: string, value: string) {
      // updateUser and similar SDK calls can write back an adjusted session.
      store.setItem(key, withExpiry(value, 0));
    },
    removeItem(key: string) {
      store.removeItem(key);
    },
  };
}

export function browserAuthStorage() {
  try {
    const store = window.localStorage;
    const probe = "clock-storage-" + Math.random().toString(36);
    store.setItem(probe, "1");
    store.removeItem(probe);
    return authClockStorage(store);
  } catch {
    // Same session lifetime as the SDK's fallback in storage-restricted browsers.
    const memory = new Map<string, string>();
    return authClockStorage({
      getItem: key => memory.get(key) ?? null,
      setItem: (key, value) => { memory.set(key, value); },
      removeItem: key => { memory.delete(key); },
    });
  }
}
