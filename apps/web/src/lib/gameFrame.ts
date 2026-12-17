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
