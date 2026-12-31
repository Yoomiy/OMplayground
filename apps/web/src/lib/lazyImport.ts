import { appAsset, appEntryAsset, chunkFailure } from "@/utils/appAsset";

let checkingBuild: Promise<void> | undefined;

export async function findUpdatedBuild() {
  const current = appEntryAsset();
  if (!current) throw new Error("Missing app entry");
  const response = await fetch("/", {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) throw new Error("Invalid app document");
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const src = page.querySelector('script[type="module"][src]')?.getAttribute("src");
  const next = src?.startsWith("/assets/") && appAsset(src);
  if (!next) throw new Error("Invalid app entry");
  return next !== current ? next : undefined;
}

async function offerUpdatedBuild(signal?: AbortSignal) {
  const route = window.location.href;
  const next = await findUpdatedBuild();
  if (signal?.aborted || !next || route !== window.location.href) return;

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
