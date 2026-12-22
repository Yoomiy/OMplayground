export function transientSaveStatus(status: unknown) {
  return status === 502 || status === 503 || status === 504;
}

// A periodic caller must not start another retry cycle for the same edit.
export function shouldRequeueSoloSave(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return !transientSaveStatus(status) && !(typeof status === "number" && status >= 400 && status < 500);
}
