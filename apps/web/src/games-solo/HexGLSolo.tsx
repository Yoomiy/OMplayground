import { useEffect, useRef, useState } from "react";
import type { SoloGameSaveControls } from "@/lib/soloGameSaves";
import { SoloGameFrame } from "./SoloGameFrame";

export function HexGLSolo({ save }: { save: SoloGameSaveControls }) {
  const sectionRef = useRef<HTMLElement>(null);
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
    const handleFullscreenChange = () => {
      setIsFullscreen(
        !!document.fullscreenElement && document.fullscreenElement === sectionRef.current
      );
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        source?: string;
        gameKey?: string;
        type?: string;
        state?: { scoreMs?: unknown };
      };
      if (
        data?.source !== "playground-legacy-game" ||
        data.gameKey !== "hexgl" ||
        data.type !== "finish" ||
        typeof data.state?.scoreMs !== "number"
      ) {
        return;
      }
      const key = "hexgl:bestTimeMs";
      void save.mergeBestScores({ [key]: data.state.scoreMs }, [key]);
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
      {/* Top Action Bar */}
      <div className="solo-game-toolbar">
        <div className="flex flex-col gap-0.5">
          <h2>מרוץ מכוניות</h2>
          <p>
            מירוץ תלת-ממדי מהיר בעולם עתידני. השתמשו במקלדת כדי לשחק.
          </p>
        </div>

        <button
          type="button"
          className="solo-game-fullscreen-button"
          onClick={toggleFullscreen}
        >
          {isFullscreen ? (
            <>
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor" className="w-3.5 h-3.5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9V4.5M15 9h4.5M15 9l5.25-5.25M15 15v4.5M15 15h4.5M15 15l-5.25-5.25" />
              </svg>
              <span>מצב רגיל</span>
            </>
          ) : (
            <>
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor" className="w-3.5 h-3.5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75v4.5m0-4.5h-4.5m4.5 0L15 9m5.25 11.25v-4.5m0 4.5h-4.5m4.5 0l-5.25-5.25" />
              </svg>
              <span>מסך מלא</span>
            </>
          )}
        </button>
      </div>

      <SoloGameFrame
        title="HexGL"
        src="/legacy/hexgl/index.html"
        viewport={[960, 540]}
        fixedViewport
        allow="autoplay; fullscreen"
      />
    </section>
  );
}

