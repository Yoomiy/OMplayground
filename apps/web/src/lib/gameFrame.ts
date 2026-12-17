export type FrameGame = "rocket" | "wobble";

// The API supplies only a compatibility check, never a frame URL. During rollout
// or rollback the service can always supply its own matching client.
export function gameFrameUrl(
  game: FrameGame,
  serviceOrigin: string,
  appOrigin: string,
  config: unknown,
  bundledRelease: string | undefined,
): URL {
  const release = (config as { release?: unknown } | null)?.release;
  if (bundledRelease && release === bundledRelease && /^[\w-]+$/.test(bundledRelease)) {
    return new URL(`/games/${game}/${bundledRelease}/index.html`, appOrigin);
  }
  return new URL("/", serviceOrigin);
}

// Once ready, the frame may already have requested admission. Never replay that launch.
export function shouldTryServiceFrame(
  code: string, started: boolean, frameOrigin: string, appOrigin: string, serviceOrigin: string,
) {
  return code === "FRAME_READY_TIMEOUT" && !started &&
    frameOrigin === appOrigin && serviceOrigin !== appOrigin;
}
