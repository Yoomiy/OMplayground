import "@/utils/diagnostics";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { AuthProvider } from "@/hooks/useAuth";
import { PlaygroundUserProvider } from "@/hooks/usePlaygroundUser";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { serverClock } from "@/lib/serverClock";
import { installGlobalTelemetry, reportTelemetry } from "@/utils/telemetry";
import App from "./App";
import "./index.css";

installGlobalTelemetry();

const gameServer = import.meta.env.VITE_GAME_SERVER_URL?.trim() ||
  (import.meta.env.DEV ? window.location.origin : undefined);
if (gameServer) {
  const dispose = serverClock.install(gameServer.replace(/\/$/, "") + "/health", (event, offsetMinutes) => {
    reportTelemetry({
      level: ["restored", "peer", "direct"].includes(event) ? "info" : "warn",
      message: "Server clock " + event,
      context: { appArea: "clock", offsetMinutes },
    });
  }, (details) => {
    reportTelemetry({
      level: details.outcome === "ok" || details.outcome === "superseded" ? "info" : "warn",
      message: "Clock health request finished",
      context: { appArea: "clock", event: "CLOCK_HEALTH_RESULT", ...details },
    });
  });
  import.meta.hot?.dispose(dispose);
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <AuthProvider>
          <PlaygroundUserProvider>
            <App />
          </PlaygroundUserProvider>
        </AuthProvider>
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>
);
