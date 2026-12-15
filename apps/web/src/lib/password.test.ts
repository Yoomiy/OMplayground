import { expect, it, vi } from "vitest";
import { passwordSpacingError, signInWithPasswordFallback, validateNewPassword } from "./password";

it.each([" abcdef", "abcdef ", "\tabcdef", "abcdef\u00a0", "      "])("rejects outer whitespace in %j", (value) => {
  expect(validateNewPassword(value, value)).toBe(passwordSpacingError);
});

it("allows internal spaces and enforces length and exact confirmation", () => {
  expect(validateNewPassword("abc de", "abc de")).toBeNull();
  expect(validateNewPassword("abcde", "abcde")).toBeTruthy();
  expect(validateNewPassword("abcdef", "abcdef ")).toBeTruthy();
});

it("tries the exact password first and retries once after invalid credentials", async () => {
  const signIn = vi.fn(async (value: string) => ({
    error: value === "abc de" ? null : { code: "invalid_credentials" },
  }));
  expect((await signInWithPasswordFallback(" abc de ", signIn)).error).toBeNull();
  expect(signIn.mock.calls).toEqual([[" abc de "], ["abc de"]]);
});

it.each([
  [" abcdef ", null],
  [" abcdef ", { code: "rate_limit" }],
  ["abcdef", { code: "invalid_credentials" }],
  ["      ", { code: "invalid_credentials" }],
] as const)("avoids unnecessary retries for %j and %j", async (password, error) => {
  const signIn = vi.fn(async () => ({ error }));
  await signInWithPasswordFallback(password, signIn);
  expect(signIn).toHaveBeenCalledTimes(1);
});
