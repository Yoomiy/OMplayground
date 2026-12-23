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
  return {
    async getItem(key: string) {
      // Allow the entry point to start clock sync before restoring a saved login.
      await Promise.resolve();
      if (store.getItem(key) === null) return null;
      const serverTime = await clock.sessionNow();
      // A different tab may have signed out or rotated the token while waiting.
      const value = store.getItem(key);
      const offset = Date.now() - serverTime;
      return value && Math.abs(offset) >= 30_000
        ? withExpiry(value, Math.round(offset / 1000))
        : value;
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
