/** Compare cached tabs across releases without recording origins or query strings. */
export function appAsset(url: string | undefined) {
  return url?.split(/[?#]/, 1)[0].match(/\/assets\/([\w.-]{1,120}\.js)$/)?.[1];
}

export function appEntryAsset() {
  if (typeof document === "undefined") return;
  return appAsset(document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src);
}

export const chunkFailure = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css for/i;

export function chunkErrorContext(error: unknown) {
  if (!(error instanceof Error) || !chunkFailure.test(error.message)) return;
  const path = error.message.split(/[?#]/, 1)[0];
  const failedAsset = path.match(/\/assets\/([\w.-]{1,120}\.(?:js|css))$/)?.[1];
  return { appAsset: appEntryAsset(), failedAsset };
}
