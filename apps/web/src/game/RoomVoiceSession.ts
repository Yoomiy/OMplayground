import { RoomEvent, Track, type RemoteTrack, type Room } from "livekit-client";
import { GameVoiceSession, type VoiceState } from "./GameVoiceSession";

export interface GameVoiceParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  isSpeaking: boolean;
}

// Room-wide playback uses LiveKit's audio elements, without a spatial sampling loop.
export class RoomVoiceSession extends GameVoiceSession {
  private elements = new Map<RemoteTrack, HTMLMediaElement>();
  constructor(
    private requestToken: () => Promise<{ token: string; serverUrl: string }>,
    onState: (state: VoiceState) => void,
    private participants: (players: GameVoiceParticipant[]) => void,
  ) {
    super(onState, true);
  }
  protected async token() {
    const grant = await this.requestToken();
    return { ...grant, publish: true, hidden: false };
  }
  protected async activate() {
    const room = this.room;
    if (!room) return true;
    await room.startAudio();
    return room.canPlaybackAudio;
  }
  private detach(track: RemoteTrack) {
    const element = this.elements.get(track);
    if (!element) return;
    this.elements.delete(track);
    track.detach(element);
    element.remove();
  }
  async selectOutput(id: string) {
    if (!this.room || !(await this.room.switchActiveDevice("audiooutput", id)))
      throw new Error("OUTPUT_UNAVAILABLE");
  }
  protected resetAudio() {
    for (const track of this.elements.keys()) this.detach(track);
    this.participants([]);
  }
  protected bind(room: Room) {
    room
      .on(RoomEvent.TrackSubscribed, (track) => {
        if (
          room !== this.room ||
          track.kind !== Track.Kind.Audio ||
          this.elements.has(track)
        )
          return;
        const element = track.attach();
        element.autoplay = true;
        element.hidden = true;
        element.dataset.gameVoiceTrack = track.sid ?? track.mediaStreamTrack.id;
        document.body.appendChild(element);
        this.elements.set(track, element);
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => this.detach(track))
      .on(RoomEvent.ParticipantConnected, () => this.tick())
      .on(RoomEvent.ParticipantDisconnected, () => this.tick())
      .on(RoomEvent.ActiveSpeakersChanged, () => this.tick())
      .on(RoomEvent.AudioPlaybackStatusChanged, () => this.tick());
  }
  protected tick() {
    const room = this.room;
    if (!room) return;
    this.emit({
      audioLocked: !room.canPlaybackAudio,
      outputSelection:
        typeof HTMLMediaElement !== "undefined" &&
        "setSinkId" in HTMLMediaElement.prototype,
    });
    this.participants(
      [room.localParticipant, ...room.remoteParticipants.values()].map((p) => ({
        identity: p.identity,
        name: p.name || (p === room.localParticipant ? "אני" : "שחקן"),
        isLocal: p === room.localParticipant,
        isSpeaking: p.isSpeaking,
      })),
    );
  }
}
