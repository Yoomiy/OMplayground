import { useLayoutEffect, useRef, type RefObject } from "react";
import type { createEmbeddedRecovery } from "@/lib/embeddedGameRecovery";

export function useEmbeddedFrameDiagnostics(frame: RefObject<HTMLIFrameElement | null>, src: string | null | undefined) {
  const attempt = useRef<ReturnType<typeof createEmbeddedRecovery> | null>(null);
  useLayoutEffect(() => {
    const element = frame.current;
    const startup = attempt.current;
    if (!src || !element || !startup) return;
    startup.mark("mounted");
    const loaded = () => startup.mark("loaded");
    element.addEventListener("load", loaded);
    return () => element.removeEventListener("load", loaded);
  }, [frame, src]);
  return attempt;
}
