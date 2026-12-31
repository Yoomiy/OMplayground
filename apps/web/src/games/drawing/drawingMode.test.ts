import { expect, it } from "vitest";
import { drawingReady } from "./drawingMode";

it("locks on disconnect and waits for the new binding even if an old frame completes", () => {
  expect(drawingReady("canonical", "first", "first")).toBe(true);
  expect(drawingReady("canonical", null, "first")).toBe(false);
  expect(drawingReady("canonical", null, null)).toBe(false);
  expect(drawingReady("canonical", "second", "first")).toBe(false);
  expect(drawingReady("canonical", "second", "second")).toBe(true);
  expect(drawingReady("local", null, null)).toBe(true);
});
