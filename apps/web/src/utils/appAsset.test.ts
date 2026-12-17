import { expect, it } from "vitest";
import { chunkErrorContext } from "./appAsset";

it.each([
  ["Failed to fetch dynamically imported module: https://example.test/assets/PlayPage-v2.js?token=private", "PlayPage-v2.js"],
  ["error loading dynamically imported module: https://example.test/assets/SnakeSolo-a.js#private", "SnakeSolo-a.js"],
  ["Unable to preload CSS for /assets/game-123.css", "game-123.css"],
  ["Importing a module script failed.", undefined],
  ["Failed to fetch dynamically imported module: https://example.test/private.js", undefined],
])("reports only an application asset basename from %s", (message, failedAsset) => {
  expect(chunkErrorContext(new Error(message))).toEqual({ appAsset: undefined, failedAsset });
});

it("leaves unrelated render errors alone", () => {
  expect(chunkErrorContext(new Error("bad render"))).toBeUndefined();
});
