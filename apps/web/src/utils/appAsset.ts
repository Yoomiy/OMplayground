/** Compare cached tabs across releases without recording origins or query strings. */
export function appAsset(url: string | undefined) {
  return url?.split(/[?#]/, 1)[0].match(/\/assets\/([\w.-]{1,120}\.js)$/)?.[1];
}

export function appEntryAsset() {
  if (typeof document === "undefined") return;
  return appAsset(document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src);
}
