import { useEffect, useRef, useState } from "react";
import type { SoloGameSaveControls } from "@/lib/soloGameSaves";
import { SoloGameFrame } from "./SoloGameFrame";

export function Ball2BoxSolo({ save }: { save: SoloGameSaveControls }) {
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
        state?: any;
      };
      if (
        data?.source !== "playground-legacy-game" ||
        data.gameKey !== "ball2box"
      ) {
        return;
      }

      // Game finished loading — send saved state for restore
      if (data.type === "solo-ready") {
        if (save.savedState && iframeRef.current?.contentWindow) {
          iframeRef.current.contentWindow.postMessage(
            {
              source: "playground-board",
              gameKey: "ball2box",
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
        data.state
      ) {
        void save.saveState(
          data.state,
          { saveKind: "checkpoint" }
        );
      }

      // Game finished — save high score (cleared levels count)
      if (data.type === "finish" && typeof data.state?.score === "number") {
        const key = "ball2box:bestScore";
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
          <h2>קליעה לסל</h2>
          <p>משחק פאזל פיזיקלי תלת-ממדי מאתגר - הכניסו את הכדור לקופסה!</p>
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
        wasmGameKey="ball2box"
        title="Ball2Box"
        src="/legacy/ball2box/index.html"
        viewport={[720, 1280]}
        allow="autoplay; fullscreen"
      />
    </section>
  );
}
