import { useEffect, useRef, useState } from "react";
import {
  RoomVoiceSession,
  type GameVoiceParticipant,
} from "@/game/RoomVoiceSession";
import type { VoiceState } from "@/game/GameVoiceSession";
import {
  preferMicrophone,
  shouldStartMicrophone,
  voiceDiagnostics,
} from "@/game/voiceDiagnostics";

export type { GameVoiceParticipant };

export function useGameVoiceChat({
  sessionId,
  requestToken,
}: {
  sessionId: string;
  requestToken: () => Promise<{ token: string; serverUrl: string }>;
}) {
  const owner = useRef<RoomVoiceSession | null>(null);
  const [state, setState] = useState<VoiceState>();
  const [participants, setParticipants] = useState<GameVoiceParticipant[]>([]);
  useEffect(() => {
    const record = voiceDiagnostics("room", sessionId);
    const voice = new RoomVoiceSession(
      requestToken,
      (next) => {
        if (owner.current !== voice) return;
        setState(next);
        record(next);
      },
      (players) => {
        if (owner.current === voice) setParticipants(players);
      },
    );
    owner.current = voice;
    setParticipants([]);
    void voice.start({ automatic: true }).then(() => {
      if (
        owner.current === voice &&
        voice.state.publishAllowed &&
        shouldStartMicrophone(sessionId)
      )
        void voice.microphone(true);
    });
    return () => {
      owner.current = null;
      void voice.close();
    };
  }, [requestToken, sessionId]);

  const micEnabled = state?.microphone === "on";
  return {
    owner,
    state,
    connectionState: state?.phase ?? "starting",
    micEnabled,
    canToggle:
      micEnabled ||
      (state?.phase === "connected" &&
        state.publishAllowed &&
        !state.capturePending),
    micError:
      state?.microphone === "denied" || state?.microphone === "unavailable"
        ? "לא ניתן להפעיל את המיקרופון. אפשר לאשר גישה ולנסות שוב."
        : null,
    canPlaybackAudio: !state?.audioLocked,
    participants,
    toggleMicrophone() {
      preferMicrophone(sessionId, !micEnabled);
      return owner.current?.microphone(!micEnabled);
    },
    startAudio: () => owner.current?.start(),
  };
}
