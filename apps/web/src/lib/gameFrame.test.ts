import { expect, it } from "vitest";
import { gameFrameUrl, shouldTryServiceFrame } from "./gameFrame";

it.each(["rocket", "wobble"] as const)("only uses a matching %s frame", (game) => {
  const app = "https://app.example";
  const backend = "https://game.example";
  const release = game === "rocket" ? "app-aaa" : "wobble-app-bbb";
  expect(gameFrameUrl(game, backend, app, { release }, release).href)
    .toBe(`${app}/games/${game}/${release}/index.html`);
  for (const remote of [undefined, "previous", "//untrusted.example", "../escape"]) {
    expect(gameFrameUrl(game, backend, app, { release: remote }, release).href).toBe(backend + "/");
  }
  expect(gameFrameUrl(game, backend, app, { release }, undefined).href).toBe(backend + "/");
});

it("only retries a silent app frame before admission, never the backup", () => {
  const app = "https://app.example";
  const service = "https://game.example";
  const timeout = "FRAME_READY_TIMEOUT";
  expect(shouldTryServiceFrame(timeout, false, app, app, service)).toBe(true);
  expect(shouldTryServiceFrame(timeout, false, service, app, service)).toBe(false);
  expect(shouldTryServiceFrame(timeout, false, app, app, app)).toBe(false);
  expect(shouldTryServiceFrame(timeout, true, app, app, service)).toBe(false);
  expect(shouldTryServiceFrame("GAME_JOIN_TIMEOUT", false, app, app, service)).toBe(false);
});
