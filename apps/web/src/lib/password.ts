export const passwordSpacingError = "הסיסמה לא יכולה להכיל רווחים";

export function validateNewPassword(password: string, confirmation: string) {
  if (password !== password.trim()) return passwordSpacingError;
  if (password.length < 6) return "הסיסמה צריכה להכיל לפחות 6 תווים";
  if (password !== confirmation) return "אימות הסיסמה לא תואם";
  return null;
}

export async function signInWithPasswordFallback<T extends { error: { code?: string } | null }>(
  password: string,
  signIn: (candidate: string) => Promise<T>,
): Promise<T> {
  // Existing accounts may intentionally include spaces.
  const result = await signIn(password);
  const trimmed = password.trim();
  if (result.error?.code === "invalid_credentials" && trimmed && trimmed !== password) {
    return signIn(trimmed);
  }
  return result;
}
