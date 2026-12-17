import { appAsset, appEntryAsset, chunkFailure } from "@/utils/appAsset";

let checkingBuild: Promise<void> | undefined;

async function offerUpdatedBuild(signal?: AbortSignal) {
  const current = appEntryAsset();
  if (!current) return;
  const route = window.location.href;
  const response = await fetch("/", {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const src = page.querySelector('script[type="module"][src]')?.getAttribute("src");
  if (!src?.startsWith("/assets/")) return;
  const next = appAsset(src);
  if (signal?.aborted || !next || next === current || route !== window.location.href) return;

  // A stale tab can still contain unsaved work. Only reload with consent,
  // and only if we can persist a loop guard across the reload.
  const key = "playground:chunk-reload:" + next;
  if (window.sessionStorage.getItem(key)) return;
  if (!window.confirm("יש גרסה חדשה של האתר. רענון הדף עלול למחוק התקדמות שלא נשמרה. לרענן עכשיו?")) return;
  window.sessionStorage.setItem(key, "1");
  window.location.reload();
}

/**
 * A Vite dev server can briefly return an incomplete response while it is
 * invalidating a module graph. Retry a lazy import once so a transient module
 * fetch failure does not send an otherwise healthy route to the error boundary.
 */
export async function lazyImportWithRetry<T>(
  load: () => Promise<T>,
  retries = 1,
  options?: { signal?: AbortSignal; onRetry?: () => void }
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    if (retries <= 0) {
      if (error instanceof Error && chunkFailure.test(error.message)) {
        checkingBuild ??= offerUpdatedBuild(options?.signal)
          .catch(() => { /* Offline or storage unavailable. Preserve the import error. */ })
          .finally(() => { checkingBuild = undefined; });
        await checkingBuild;
      }
      throw error;
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    if (options?.signal?.aborted) throw error;
    options?.onRetry?.();
    return lazyImportWithRetry(load, retries - 1, options);
  }
}
