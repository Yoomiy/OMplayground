export function legacyPolling(scope: string): boolean {
  const scopes = (import.meta.env?.VITE_POLLING_ROLLBACK as string | undefined)
    ?.split(",").map((value) => value.trim()) ?? [];
  return scopes.includes("all") || scopes.includes(scope);
}
