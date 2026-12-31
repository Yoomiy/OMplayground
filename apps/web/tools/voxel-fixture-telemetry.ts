// Standalone Voxel journeys have no school auth client or telemetry endpoint.
// Keep the voice state transitions observable inside the test page.
export function reportTelemetry(entry: { context?: Record<string, unknown> }) {
  window.dispatchEvent(new CustomEvent("voxel-fixture-telemetry", { detail: entry.context }));
}
