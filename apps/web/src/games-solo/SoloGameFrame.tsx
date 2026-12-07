import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type Ref } from "react";

type SoloGameFrameProps = Pick<ComponentPropsWithoutRef<"iframe">, "src" | "title" | "allow"> & {
  viewport?: readonly [width: number, height: number];
  fixedViewport?: boolean;
  iframeRef?: Ref<HTMLIFrameElement>;
  wasmGameKey?: string;
};

export function SoloGameFrame({
  viewport,
  fixedViewport = false,
  iframeRef,
  wasmGameKey,
  ...iframeProps
}: SoloGameFrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  const [width, height] = viewport ?? [];

  useEffect(() => {
    const frame = frameRef.current;
    if (!fixedViewport || !frame || !width) return;

    // Resize the display while keeping the game's internal coordinates stable.
    const observer = new ResizeObserver(([{ contentRect }]) => {
      setScale(contentRect.width / width);
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [fixedViewport, width]);

  return (
    <div className="solo-game-space">
      <div
        ref={frameRef}
        className="solo-game-frame"
        style={width && height ? {
          width: `min(100cqw, ${100 * width / height}cqh)`,
          aspectRatio: `${width} / ${height}`
        } : {
          width: "100%",
          height: "100%"
        }}
      >
        <iframe
          {...iframeProps}
          ref={iframeRef}
          data-playground-wasm-game={wasmGameKey}
          className="absolute inset-0 origin-top-left"
          style={fixedViewport && viewport ? { width, height, transform: `scale(${scale})` } : undefined}
        />
      </div>
    </div>
  );
}
