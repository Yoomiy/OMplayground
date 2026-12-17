import { expect, it } from "vitest";
import { gameFrameUrl } from "./gameFrame";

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
