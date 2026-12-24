import { browserAuthStorage } from "./authClock";
import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;

if (!url || !publishableKey) {
  console.warn(
    "Missing VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY — configure .env for local dev."
  );
}

export const authStorage = browserAuthStorage();
export const supabase = createClient(url ?? "", publishableKey ?? "", {
  auth: { storage: authStorage },
});
