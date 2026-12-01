import { legacyPolling } from "@/lib/realtimeRefresh";
import { useEffect, useRef, useState } from "react";
import type { VoxelApi } from "./session-api";

export function VoxelRoomControls({
  api,
  onInteract,
}: {
  api: VoxelApi;
  onInteract: () => void;
}) {
  const [settings, setSettings] = useState<{
    isOpen: boolean;
    invitationCode: string;
  } | null>(null);
  const [busy, setBusy] = useState(false),
    [readError, setReadError] = useState(false),
    [notice, setNotice] = useState(""),
    [link, setLink] = useState("");
  const scope = useRef<AbortController>();
  const pending = useRef(false);
  const refreshSettings = useRef<() => Promise<void>>();
  const revision = useRef(0);
  useEffect(() => {
    const abort = new AbortController();
    scope.current = abort;
    setSettings(null);
    setReadError(false);
    setNotice("");
    setLink("");
    setBusy(false);
    pending.current = false;
    let loading = false;
    const refresh = async () => {
      if (loading || pending.current) return;
      loading = true;
      const started = revision.current;
      try {
        const value = await api.roomSettings(undefined, abort.signal);
        if (!abort.signal.aborted && started === revision.current) {
          setSettings(value);
          setReadError(false);
        }
      } catch {
        if (!abort.signal.aborted && started === revision.current)
          setReadError(true);
      } finally {
        loading = false;
      }
    };
    refreshSettings.current = refresh;
    const rollback = legacyPolling("voxel");
    if (rollback) void refresh();
    const timer = rollback ? window.setInterval(refresh, 10000) : undefined;
    return () => {
      abort.abort();
      window.clearInterval(timer);
      refreshSettings.current = undefined;
    };
  }, [api]);
  const toggle = async () => {
    if (!settings || pending.current) return;
    onInteract();
    pending.current = true;
    revision.current++;
    setBusy(true);
    setNotice("");
    const abort = scope.current!;
    try {
      const value = await api.roomSettings(!settings.isOpen, abort.signal);
      if (!abort.signal.aborted) {
        setSettings(value);
        setReadError(false);
        setNotice(value.isOpen ? "החדר פתוח להצטרפות" : "החדר פרטי עכשיו");
      }
    } catch {
      if (!abort.signal.aborted)
        setNotice("עדכון הפרטיות נכשל. אפשר לנסות שוב.");
    } finally {
      if (!abort.signal.aborted) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  const copy = async () => {
    if (!settings) return;
    onInteract();
    const abort = scope.current!;
    const url = `${window.location.origin}/join/${encodeURIComponent(settings.invitationCode)}`;
    try {
      await navigator.clipboard.writeText(url);
      if (!abort.signal.aborted) {
        setLink("");
        setNotice("קישור ההזמנה הועתק");
      }
    } catch {
      if (!abort.signal.aborted) {
        setLink(url);
        setNotice("אפשר להעתיק את הקישור כאן");
      }
    }
  };
  return (
    <section
      className="voxel-session__room-controls"
      aria-label="ניהול חדר"
      dir="rtl"
    >
      <p>
        {settings
          ? settings.isOpen ? "חדר פתוח" : "חדר פרטי"
          : <button type="button" onClick={() => void refreshSettings.current?.()}>טען הגדרות חדר</button>}
      </p>
      <nav>
        <button
          type="button"
          disabled={!settings || busy}
          onClick={() => void toggle()}
        >
          {busy ? "מעדכן…" : settings?.isOpen ? "הפוך לפרטי" : "הפוך לפתוח"}
        </button>
        <button
          type="button"
          disabled={!settings?.invitationCode}
          onClick={() => void copy()}
        >
          העתק הזמנה
        </button>
      </nav>
      {readError && <p role="status">לא ניתן לטעון את פרטיות החדר כרגע.</p>}
      {notice && <p role="status">{notice}</p>}
      {link && (
        <input
          aria-label="קישור הזמנה"
          readOnly
          value={link}
          onFocus={(e) => e.target.select()}
        />
      )}
    </section>
  );
}
