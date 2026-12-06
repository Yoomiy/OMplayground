import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";

interface ClassroomSidePanelProps {
  id: string;
  title: string;
  icon: ReactNode;
  stacked: boolean;
  size: number;
  minSize: number;
  maxSize: number;
  onResize: (size: number) => void;
  onClose: () => void;
  children: ReactNode;
  bodyClassName?: string;
}

export function ClassroomSidePanel({
  id, title, icon, stacked, size, minSize, maxSize, onResize, onClose, children, bodyClassName
}: ClassroomSidePanelProps) {
  const drag = useRef<{ pointerId: number; position: number; size: number } | null>(null);
  const resize = (nextSize: number) => onResize(Math.min(maxSize, Math.max(minSize, Math.round(nextSize))));

  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className="relative flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-t border-slate-200 bg-white/95 p-3 shadow-sm dark:border-slate-800 dark:bg-slate-900/95 md:border-l md:border-t-0"
      style={stacked ? { height: size } : { width: size }}
    >
      {minSize < maxSize && (
        <div
          role="separator"
          tabIndex={0}
          aria-label={`שינוי גודל: ${title}`}
          aria-controls={id}
          aria-orientation={stacked ? "horizontal" : "vertical"}
          aria-valuemin={minSize}
          aria-valuemax={maxSize}
          aria-valuenow={size}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { pointerId: event.pointerId, position: stacked ? event.clientY : event.clientX, size };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.pointerId !== event.pointerId) return;
            resize(start.size + start.position - (stacked ? event.clientY : event.clientX));
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.pointerId === event.pointerId) drag.current = null;
          }}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 32 : 8;
            switch (event.key) {
              case stacked ? "ArrowUp" : "ArrowLeft":
                resize(size + step);
                break;
              case stacked ? "ArrowDown" : "ArrowRight":
                resize(size - step);
                break;
              case "Home":
                resize(minSize);
                break;
              case "End":
                resize(maxSize);
                break;
              default:
                return;
            }
            event.preventDefault();
          }}
          className={cn(
            "group absolute z-10 flex touch-none select-none items-center justify-center outline-none focus-visible:bg-indigo-500/20",
            stacked ? "inset-x-0 top-0 h-3 cursor-row-resize" : "inset-y-0 left-0 w-3 cursor-col-resize"
          )}
        >
          <span className={cn(
            "rounded-full bg-slate-300 group-hover:bg-indigo-400 group-focus-visible:bg-indigo-500 dark:bg-slate-600",
            stacked ? "h-1 w-10" : "h-10 w-1"
          )} />
        </div>
      )}
      <div className="flex shrink-0 items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-800">
        <h3 id={`${id}-title`} className="flex items-center gap-2 text-sm font-black text-slate-900 dark:text-white">
          {icon}
          {title}
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label={`סגירה: ${title}`}
          className="px-1 text-xs font-bold text-slate-400 hover:text-slate-700 dark:hover:text-white"
        >
          ✕
        </button>
      </div>
      <div className={cn("flex min-h-0 flex-1 flex-col", bodyClassName)}>
        {children}
      </div>
    </section>
  );
}
