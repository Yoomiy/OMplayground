// Resource Timing is best-effort. A zero status can also mean unavailable data.
export function failedFrameAsset(frame?: HTMLIFrameElement | null) {
  try {
    const entries = frame?.contentWindow?.performance.getEntriesByType("resource") ?? [];
    for (const entry of entries as PerformanceResourceTiming[]) {
      if (!(entry.responseStatus >= 400)) continue;
      const url = new URL(entry.name);
      const filename = url.pathname.split("/").pop();
      if (url.origin === window.location.origin && filename &&
          /^[\w.-]{1,120}\.(?:m?js|css|wasm|pck|data)$/.test(filename)) {
        return { failedAsset: filename, assetStatus: entry.responseStatus };
      }
    }
  } catch {
    // Cross-origin frames and browsers without resource timing still use the handshake.
  }
}
