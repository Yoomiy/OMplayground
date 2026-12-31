import { useEffect, useState, type RefObject } from "react";

export function VoiceOutputPicker({
  owner,
  open,
  state,
}: {
  owner: RefObject<{ selectOutput(id: string): Promise<void> } | null>;
  open: boolean;
  state?: { microphone: string; outputSelection: boolean } | null;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]),
    [sink, setSink] = useState(""),
    [sinkError, setSinkError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const update = async () => {
      try {
        const rows = await navigator.mediaDevices?.enumerateDevices();
        if (alive)
          setDevices(rows?.filter((d) => d.kind === "audiooutput") ?? []);
      } catch {
        if (alive) setDevices([]);
      }
    };
    void update();
    navigator.mediaDevices?.addEventListener("devicechange", update);
    return () => {
      alive = false;
      navigator.mediaDevices?.removeEventListener("devicechange", update);
    };
  }, [open, state?.microphone]);
  const choose = async (id: string) => {
    const voice = owner.current;
    try {
      await voice?.selectOutput(id);
      if (voice === owner.current) {
        setSink(id);
        setSinkError(false);
      }
    } catch {
      if (voice === owner.current) setSinkError(true);
    }
  };
  const promptOutput = async () => {
    const media = navigator.mediaDevices as MediaDevices & {
      selectAudioOutput?: () => Promise<MediaDeviceInfo>;
    };
    const voice = owner.current;
    try {
      const device = await media.selectAudioOutput?.();
      if (device && owner.current === voice) await choose(device.deviceId);
    } catch {
      if (owner.current === voice) setSinkError(true);
    }
  };
  return (
    <>
      <label>
        יציאת שמע{" "}
        <select
          aria-label="יציאת שמע"
          value={sink}
          disabled={!state?.outputSelection}
          onChange={(e) => void choose(e.target.value)}
        >
          <option value="">ברירת המחדל של המכשיר</option>
          {devices
            .filter((d) => d.deviceId && d.deviceId !== "default")
            .map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `יציאת שמע ${i + 1}`}
              </option>
            ))}
        </select>
      </label>
      {typeof (
        navigator.mediaDevices as
          | (MediaDevices & { selectAudioOutput?: unknown })
          | undefined
      )?.selectAudioOutput === "function" && (
        <button
          type="button"
          disabled={!state?.outputSelection}
          onClick={() => void promptOutput()}
        >
          בחירת התקן שמע
        </button>
      )}
      {!state?.outputSelection && (
        <p>בחירת יציאה זמינה לפי תמיכת הדפדפן, אחרי הפעלת השמע.</p>
      )}
      {sinkError && (
        <p role="status">לא ניתן לשנות את יציאת השמע. בחרו התקן אחר.</p>
      )}
    </>
  );
}
