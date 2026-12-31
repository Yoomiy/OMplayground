import { withDeadline } from "../../../../games/voxel/src/shared/request-deadline.ts";
import {
  Room,
  RoomEvent,
  DisconnectReason,
  type LocalAudioTrack,
  ConnectionState,
  Track,
  createLocalAudioTrack,
  getLogger,
  LogLevel,
} from "livekit-client";
export type VoiceState = Readonly<{
  phase:
    | "off"
    | "starting"
    | "connected"
    | "reconnecting"
    | "unavailable"
    | "blocked";
  admission: number;
  micRestore?: "pending" | "background" | "listenOnly" | "restored" | "failed" | "cancelled";
  publishAllowed: boolean;
  hidden: boolean;
  microphone: "off" | "asking" | "on" | "denied" | "unavailable";
  capturePending: boolean;
  outputMuted: boolean;
  audioLocked: boolean;
  outputSelection: boolean;
  nearby: readonly {
    id: string;
    distance: number;
    occluded: boolean;
    speaking: boolean;
  }[];
}>;
const initial: VoiceState = {
  phase: "off",
  admission: 0,
  publishAllowed: false,
  hidden: false,
  microphone: "off",
  capturePending: false,
  outputMuted: false,
  audioLocked: false,
  outputSelection: false,
  nearby: [],
};

export abstract class GameVoiceSession {
  protected abstract token(
    signal: AbortSignal,
  ): Promise<{
    serverUrl: string;
    token: string;
    publish: boolean;
    hidden: boolean;
  }>;
  protected abstract activate(): Promise<boolean>;
  protected abstract bind(room: Room): void;
  protected abstract resetAudio(): void;
  protected abstract tick(): void;
  protected ready() {
    return true;
  }
  protected async closeAudio() {}
  protected room: Room | null = null;
  private restoreMic = false;
  private desired = false;
  protected disposed = false;
  protected value: VoiceState = Object.freeze({ ...initial });
  private turn = 0;
  private activation = 0;
  private busy = false;
  private abort: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  protected mic: LocalAudioTrack | null = null;
  private micTurn = 0;
  private capturePending = false;
  private micEnded: (() => void) | null = null;
  private retiring = new Set<Promise<void>>();
  private closing: Promise<void> | null = null;
  constructor(
    private onState: (state: VoiceState) => void,
    private autoSubscribe: boolean,
  ) {
    getLogger("game-voice").setLevel(LogLevel.silent);
  }
  protected emit(patch: Partial<VoiceState>) {
    if (this.disposed) return;
    const next = Object.freeze({
      ...this.value,
      ...patch,
      capturePending: this.capturePending,
    });
    if (JSON.stringify(next) === JSON.stringify(this.value)) return;
    this.value = next;
    this.onState(next);
  }
  get state() {
    return this.value;
  }
  async start(options: { automatic?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    const activation = ++this.activation;
    // Resume/create the graph synchronously within the user's gesture.
    let activated = false;
    const activationResult = this.activate().catch(() => false);
    if (options.automatic) {
      // Autoplay may wait for a gesture. Admission must not wait for it.
      void activationResult.then((value) => {
        if (!this.disposed && activation === this.activation)
          this.emit({ audioLocked: !value });
      });
    } else {
      activated = await activationResult;
    }
    if (this.disposed || activation !== this.activation) return;
    this.desired = true;
    this.attempts = 0;
    this.emit({ audioLocked: !activated });
    if (this.room && this.room.state !== ConnectionState.Disconnected) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    await this.connect();
  }
  stop(): void {
    this.activation++;
    this.desired = false;
    this.turn++;
    this.abort?.abort();
    this.abort = null;
    this.busy = false;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.stopMic();
    if (this.room) this.retire(this.room);
    this.emit({ phase: "off", publishAllowed: false, hidden: false });
    this.restoreMic = false;
  }
  private retryLater() {
    if (!this.desired || this.disposed || this.retry) return;
    this.retry = setTimeout(
      () => {
        this.retry = null;
        if (!this.desired || this.disposed) return;
        if (this.ready()) void this.connect();
        else this.retryLater();
      },
      Math.min(
        5000,
        1000 * 2 ** Math.min(this.attempts++, 3) +
          Math.floor(Math.random() * 200),
      ),
    );
  }
  private async connect() {
    if (this.disposed || !this.desired || this.busy) return;
    this.busy = true;
    const turn = ++this.turn,
      abort = new AbortController();
    this.abort = abort;
    let room: Room | null = null;
    const owns = () => !this.disposed && this.desired && this.turn === turn;
    this.emit({
      phase: this.attempts ? "reconnecting" : "starting",
      admission: this.value.admission + 1,
      micRestore: undefined,
      publishAllowed: false,
    });
    try {
      const grant = await withDeadline(
        (signal) => this.token(signal),
        15000,
        abort.signal,
      );
      if (!owns()) return;
      room = new Room({
        loggerName: "game-voice",
        stopLocalTrackOnUnpublish: true,
      });
      this.room = room;
      const owned = room;
      this.bind(owned);
      room
        .on(RoomEvent.Reconnecting, () => {
          if (this.room === owned && owns())
            this.emit({ phase: "reconnecting", micRestore: undefined });
        })
        .on(RoomEvent.SignalReconnecting, () => {
          if (this.room === owned && owns())
            this.emit({ phase: "reconnecting", micRestore: undefined });
        })
        .on(RoomEvent.Reconnected, () => {
          if (this.room !== owned || !owns()) return;
          this.emit({ phase: "connected" });
          this.tick();
        })
        .on(RoomEvent.Disconnected, (reason) => {
          if (this.room !== owned || !owns()) return;
          if (
            reason !== undefined &&
            [
              DisconnectReason.DUPLICATE_IDENTITY,
              DisconnectReason.PARTICIPANT_REMOVED,
              DisconnectReason.ROOM_DELETED,
              DisconnectReason.ROOM_CLOSED,
            ].includes(reason)
          ) {
            this.stop();
            this.emit({ phase: "blocked" });
            return;
          }
          if (this.value.microphone === "on") this.restoreMic = true;
          this.stopMic();
          this.retire(owned);
          this.emit({ phase: "reconnecting", publishAllowed: false });
          this.retryLater();
        });
      await withDeadline(
        async (signal) => {
          await owned.connect(grant.serverUrl, grant.token, {
            autoSubscribe: this.autoSubscribe,
          });
          if (signal.aborted || !owns() || this.room !== owned)
            this.retire(owned);
        },
        10000,
        abort.signal,
      );
      if (!owns() || this.room !== room) {
        this.retire(room);
        return;
      }
      this.attempts = 0;
      const publishAllowed = grant.publish && owned.localParticipant.permissions?.canPublish !== false;
      this.emit({
        phase: "connected",
        publishAllowed,
        micRestore: !this.restoreMic ? undefined : !publishAllowed ? "listenOnly" :
          document.hidden ? "background" : "pending",
        hidden: grant.hidden,
      });
      this.tick();
      if (this.restoreMic) {
        this.restoreMic = false;
        if (publishAllowed && !document.hidden) {
          void this.microphone(true).then(restored => {
            if (owns() && this.room === owned && this.value.phase === "connected")
              this.emit({ micRestore: restored ? "restored" :
                this.value.microphone === "off" ? "cancelled" : "failed" });
          });
        }
      }
    } catch (error) {
      if (room) this.retire(room);
      if (!owns()) return;
      this.stopMic();
      const blocked =
        error instanceof Error &&
        "retryable" in error &&
        error.retryable === false;
      if (blocked) this.desired = false;
      this.emit({
        phase: blocked ? "blocked" : "unavailable",
        publishAllowed: false,
      });
      this.retryLater();
    } finally {
      if (this.turn === turn) {
        this.busy = false;
        this.abort = null;
      }
    }
  }
  private retire(room: Room) {
    if (this.room === room) {
      this.room = null;
      this.resetAudio();
    }
    room.removeAllListeners();
    const done = withDeadline(() => room.disconnect(true), 5000)
      .catch(() => {})
      .finally(() => this.retiring.delete(done));
    this.retiring.add(done);
  }
  protected stopMic() {
    this.micTurn++;
    const track = this.mic;
    this.mic = null;
    if (track) {
      if (this.micEnded)
        track.mediaStreamTrack.removeEventListener("ended", this.micEnded);
      track.stop();
      void this.room?.localParticipant
        .unpublishTrack(track, true)
        .catch(() => {});
    }
    this.micEnded = null;
    this.emit({ microphone: "off" });
  }
  async microphone(enabled: boolean): Promise<boolean> {
    if (!enabled) {
      this.restoreMic = false;
      this.stopMic();
      return false;
    }
    const room = this.room;
    if (
      this.disposed ||
      !this.desired ||
      this.capturePending ||
      document.visibilityState !== "visible" ||
      !this.ready() ||
      !this.value.publishAllowed ||
      room?.state !== ConnectionState.Connected
    )
      return false;
    if (this.mic) return true;
    const turn = ++this.micTurn;
    this.capturePending = true;
    this.emit({ microphone: "asking" });
    let track: LocalAudioTrack | null = null;
    const owns = () =>
      !this.disposed &&
      this.desired &&
      this.room === room &&
      this.micTurn === turn &&
      this.value.publishAllowed &&
      (this.mic === track || document.visibilityState === "visible") &&
      room.state === ConnectionState.Connected;
    try {
      track = await createLocalAudioTrack({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      if (!owns()) {
        if (turn === this.micTurn) this.stopMic();
        track.stop();
        return false;
      }
      this.mic = track;
      this.micEnded = () => {
        if (this.mic === track) this.stopMic();
      };
      track.mediaStreamTrack.addEventListener("ended", this.micEnded);
      await room.localParticipant.publishTrack(track, {
        source: Track.Source.Microphone,
      });
      if (!owns()) {
        if (turn === this.micTurn) this.stopMic();
        else {
          track.stop();
          void room.localParticipant.unpublishTrack(track, true).catch(() => {});
        }
        return false;
      }
      this.emit({ microphone: "on" });
      return true;
    } catch (error) {
      if (turn === this.micTurn) {
        this.stopMic();
        this.emit({
          microphone:
            error instanceof Error && error.name === "NotAllowedError"
              ? "denied"
              : "unavailable",
        });
      } else track?.stop();
      return false;
    } finally {
      this.capturePending = false;
      this.emit({});
    }
  }
  get stats() {
    return {
      disposed: this.disposed,
      phase: this.value.phase,
      room: this.room?.state ?? "disconnected",
      remoteParticipants: this.room?.remoteParticipants.size ?? 0,
      pendingDisconnects: this.retiring.size,
      capturePending: this.capturePending,
      microphoneTracks:
        this.mic?.mediaStreamTrack.readyState === "live" ? 1 : 0,
      timers: this.retry ? 1 : 0,
    };
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stop();
    this.disposed = true;
    this.value = Object.freeze({
      ...this.value,
      phase: "off",
      publishAllowed: false,
    });
    this.closing = Promise.allSettled([
      this.closeAudio(),
      ...this.retiring,
    ]).then(() => {});
    return this.closing;
  }
}
