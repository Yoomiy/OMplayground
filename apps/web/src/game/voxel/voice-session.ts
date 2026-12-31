import {
  ConnectionState,
  RoomEvent,
  Track,
  type Room,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from "livekit-client";
import { GameVoiceSession, type VoiceState } from "../GameVoiceSession";
export type { VoiceState } from "../GameVoiceSession";
import type { VoiceScene } from "@playground/voxel-runtime";

import type { VoxelApi } from "./session-api";
import { VoiceAudio } from "./voice-audio";
const identity =
  /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
type Options = {
  api: VoxelApi;
  host: HTMLElement;
  scene: () => VoiceScene | null;
  onState: (state: VoiceState) => void;
};
export class VoiceSession extends GameVoiceSession {
  private audio: VoiceAudio;
  private sample: ReturnType<typeof setInterval>;
  private active = new Map<
    string,
    { identity: string; track: MediaStreamTrack }
  >();
  constructor(private options: Options) {
    super(options.onState, false);
    this.audio = new VoiceAudio(options.host);
    this.sample = setInterval(() => this.tick(), 100);
  }
  protected token(signal: AbortSignal) {
    return this.options.api.voiceToken(signal);
  }
  protected activate() {
    return this.audio.activate();
  }
  protected ready() {
    return !!this.scene();
  }
  protected resetAudio() {
    for (const actor of this.active.keys()) this.audio.remove(actor);
    this.active.clear();
    this.audio.scene(null);
    this.emit({ nearby: [] });
  }
  protected closeAudio() {
    clearInterval(this.sample);
    return this.audio.close();
  }
  protected bind(owned: Room) {
    owned
      .on(RoomEvent.TrackSubscribed, (track, publication, participant) =>
        this.subscribed(owned, track, publication, participant),
      )
      .on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) =>
        this.unsubscribed(participant.identity, track.mediaStreamTrack),
      )
      .on(RoomEvent.TrackPublished, () => this.tick())
      .on(RoomEvent.ParticipantConnected, () => this.tick())
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        for (const [actor, current] of this.active)
          if (current.identity === participant.identity) {
            this.active.delete(actor);
            this.audio.remove(actor);
          }
      });
  }
  private scene(): VoiceScene | null {
    try {
      return this.options.scene();
    } catch {
      return null;
    }
  }
  protected tick() {
    if (this.disposed) return;
    const scene = this.scene();
    if (!scene && (this.mic || this.value.microphone === "asking"))
      this.stopMic();
    this.audio.scene(scene);
    if (this.value.outputSelection !== this.audio.stats.outputSelection)
      this.emit({ outputSelection: this.audio.stats.outputSelection });
    if (this.audio.stats.blockedInputs > 0) this.emit({ audioLocked: true });
    const room = this.room;
    const speakers = new Set(
      room?.activeSpeakers.map((p) => identity.exec(p.identity)?.[1]),
    );
    this.emit({
      nearby: (scene?.sources ?? [])
        .filter((s) => s.gain > 0)
        .map((s) => ({
          id: s.id,
          distance: Math.round(
            Math.hypot(
              ...s.position.map((v, i) => v - scene!.listener.position[i]),
            ),
          ),
          occluded: s.occluded,
          speaking: speakers.has(s.id),
        }))
        .sort((a, b) => a.distance - b.distance),
    });
    if (room?.state !== ConnectionState.Connected) return;
    const audible = new Set(
      scene?.sources.filter((s) => s.gain > 0).map((s) => s.id) ?? [],
    );
    for (const participant of room.remoteParticipants.values()) {
      const actor = identity.exec(participant.identity)?.[1];
      for (const publication of participant.trackPublications.values()) {
        const wanted =
          !!actor &&
          audible.has(actor) &&
          publication.kind === Track.Kind.Audio &&
          publication.source === Track.Source.Microphone;
        if (publication.isDesired !== wanted) publication.setSubscribed(wanted);
      }
    }
  }
  private subscribed(
    room: Room,
    track: RemoteTrack,
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ) {
    if (
      this.disposed ||
      this.room !== room ||
      track.kind !== Track.Kind.Audio ||
      publication.source !== Track.Source.Microphone
    )
      return;
    const actor = identity.exec(participant.identity)?.[1];
    if (!actor) return;
    this.active.set(actor, {
      identity: participant.identity,
      track: track.mediaStreamTrack,
    });
    this.audio.add(actor, track.mediaStreamTrack);
    this.tick();
  }
  private unsubscribed(remote: string, track: MediaStreamTrack) {
    const actor = identity.exec(remote)?.[1];
    if (!actor) return;
    const current = this.active.get(actor);
    if (current?.identity === remote && current.track === track) {
      this.active.delete(actor);
      this.audio.remove(actor);
    }
  }
  muteOutput(muted: boolean) {
    this.audio.mute(muted);
    this.emit({ outputMuted: muted });
  }
  async selectOutput(id: string) {
    await this.audio.selectOutput(id);
  }
  get stats() {
    return {
      ...super.stats,
      timers: super.stats.timers + (this.disposed ? 0 : 1),
      audio: this.audio.stats,
    };
  }
}
