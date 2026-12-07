import { useEffect, useRef, useState } from "react";
import { isJsonObject, isJsonValue, type SoloGameSaveControls } from "@/lib/soloGameSaves";
import { SoloGameFrame } from "./SoloGameFrame";

export function ConnectTheDotsSolo({ save }: { save: SoloGameSaveControls }) {
  const sectionRef = useRef<HTMLElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const toggleFullscreen = () => {
    if (!sectionRef.current) return;
    if (!document.fullscreenElement) {
      sectionRef.current.requestFullscreen().catch((err) => {
        console.error(`Error attempting to enable fullscreen: ${err.message}`);
      });
    } else {
      document.exitFullscreen();
    }
  };

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(
        !!document.fullscreenElement && document.fullscreenElement === sectionRef.current
      );
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    return () => document.removeEventListener("fullscreenchange", handleFsChange);
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        source?: string;
        gameKey?: string;
        type?: string;
        state?: unknown;
      };
      if (
        data?.source !== "playground-legacy-game" ||
        data.gameKey !== "connect-the-dots"
      ) {
        return;
      }

      // Game finished loading — send saved state for restore
      if (data.type === "solo-ready") {
        if (save.savedState && iframeRef.current?.contentWindow) {
          iframeRef.current.contentWindow.postMessage(
            {
              source: "playground-board",
              gameKey: "connect-the-dots",
              type: "restore-snapshot",
              snapshot: save.savedState,
            },
            window.location.origin
          );
        }
      }

      // Checkpoint save (mid-game progress)
      if (
        data.type === "checkpoint" &&
        isJsonValue(data.state)
      ) {
        void save.saveState(
          data.state,
          { saveKind: "checkpoint" }
        );
      }

      // Game finished — save high score
      if (data.type === "finish" && isJsonValue(data.state) && isJsonObject(data.state) && typeof data.state.score === "number") {
        const key = "connect-the-dots:bestScore";
        void save.mergeBestScores({ [key]: data.state.score });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [save]);

  return (
    <section
      ref={sectionRef}
      className="solo-game-embed"
      dir="ltr"
    >
      {/* Top bar */}
      <div className="solo-game-toolbar">
        <div className="flex flex-col gap-0.5">
          <h2>חיבורים</h2>
          <p>השתמשו בפורטלים בשביל לחבר את כל הנקודות ולמצוא את שער היציאה!</p>
        </div>
        <button
          type="button"
          className="solo-game-fullscreen-button"
          onClick={toggleFullscreen}
        >
          {isFullscreen ? "מצב רגיל" : "מסך מלא"}
        </button>
      </div>

      {/* Game viewport */}
      <SoloGameFrame
        iframeRef={iframeRef}
        wasmGameKey="connect-the-dots"
        title="ConnectTheDots"
        src="/legacy/connect-the-dots/index.html"
        viewport={[1280, 704]}
        allow="autoplay; fullscreen"
      />
    </section>
  );
}
