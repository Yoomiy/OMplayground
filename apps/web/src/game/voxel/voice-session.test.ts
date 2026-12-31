import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/utils/telemetry", () => ({ reportTelemetry: vi.fn() }));
import { reportTelemetry } from "@/utils/telemetry";
import { voiceDiagnostics } from "../voiceDiagnostics";
import type { VoxelApi } from "./session-api";
import type { VoiceScene } from "@playground/voxel-runtime";

const mocks = vi.hoisted(() => ({
  rooms: [] as any[],
  capture: vi.fn(),
  connect: vi.fn(),
}));
vi.mock("livekit-client", async () => {
  const { EventEmitter } = await import("node:events");
  class Room extends EventEmitter {
    state = "connected";
    activeSpeakers = [];
    remoteParticipants = new Map();
    localParticipant = {
      publishTrack: vi.fn(async () => {}),
      unpublishTrack: vi.fn(async () => {}),
    };
    connect = vi.fn((...args: unknown[]) => mocks.connect(...args));
    disconnect = vi.fn((...args: unknown[]) => mocks.connect(...args));
    constructor(public options: unknown) {
      super();
      mocks.rooms.push(this);
    }
  }
  return {
    Room,
    RoomEvent: Object.fromEntries(
      [
        "TrackSubscribed",
        "TrackUnsubscribed",
        "TrackPublished",
        "ActiveSpeakersChanged",
        "AudioPlaybackStatusChanged",
        "ParticipantConnected",
        "ParticipantDisconnected",
        "Reconnecting",
        "SignalReconnecting",
        "Reconnected",
        "Disconnected",
      ].map((name) => [name, name]),
    ),
    DisconnectReason: { DUPLICATE_IDENTITY: 2, PARTICIPANT_REMOVED: 4, ROOM_DELETED: 5, ROOM_CLOSED: 10 },
    ConnectionState: { Connected: "connected", Disconnected: "disconnected" },
    Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
    createLocalAudioTrack: mocks.capture,
    getLogger: () => ({ setLevel() {} }),
    LogLevel: { silent: 0 },
  };
});
vi.mock("./voice-audio", () => ({
  VoiceAudio: class {
    stats = { outputSelection: false, blockedInputs: 0 };
    activate = vi.fn(async () => true);
    scene = vi.fn();
    close = vi.fn(async () => {});
    add = vi.fn();
    remove = vi.fn();
  },
}));
import { RoomVoiceSession } from "../RoomVoiceSession";
import { VoiceSession } from "./voice-session";

describe("voxel uses LiveKit's connection lifecycle", () => {
  let session: VoiceSession | RoomVoiceSession;
  const grant = {
    serverUrl: "wss://media.example",
    token: "header.payload.signature",
    publish: true,
    hidden: false,
  };
  function fixture() {
    const voiceToken = vi.fn(async () => grant);
    const scene = {
      listener: { position: [0, 0, 0] },
      sources: [],
    } as unknown as VoiceScene;
    session = new VoiceSession({
      api: { voiceToken } as unknown as VoxelApi,
      host: {} as HTMLElement,
      scene: () => scene,
      onState: () => {},
    });
    return voiceToken;
  }
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.rooms.length = 0;
    mocks.connect.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { visibilityState: "visible" }),
    );
    const mediaStreamTrack = Object.assign(new EventTarget(), {
      readyState: "live",
    });
    mocks.capture
      .mockReset()
      .mockResolvedValue({ mediaStreamTrack, stop: vi.fn() });
  });
  afterEach(async () => {
    await session?.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function ordinary() {
    const token = vi.fn(async () => grant);
    session = new RoomVoiceSession(token, vi.fn(), vi.fn());
    return token;
  }
  it.each(["room", "spatial"])("keeps %s voice in the background without starting fresh capture there", async mode => {
    const token = mode === "room" ? ordinary() : fixture();
    await session.start();
    await session.microphone(true);
    const room = mocks.rooms[0];
    expect(room.connect.mock.calls[0][2].autoSubscribe).toBe(mode === "room");
    Object.assign(document, { visibilityState: "hidden", hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(session.state.microphone).toBe("on");
    room.emit("Reconnecting");
    room.emit("Reconnected");
    expect(token).toHaveBeenCalledOnce();
    expect(session.state.microphone).toBe("on");
    room.emit("Disconnected");
    await vi.advanceTimersByTimeAsync(1300);
    expect(token).toHaveBeenCalledTimes(2);
    expect(session.state.microphone).toBe("off");
    expect(mocks.capture).toHaveBeenCalledOnce();
  });
  it.each([true, false])("only restores a previously enabled mic on readmission (muted=%s)", async muted => {
    ordinary();
    await session.start();
    await session.microphone(true);
    const room = mocks.rooms[0];
    room.emit("SignalReconnecting");
    if (muted) await session.microphone(false);
    room.emit("Disconnected");
    await vi.advanceTimersByTimeAsync(1300);
    expect(session.state.phase).toBe("connected");
    expect(session.state.microphone).toBe(muted ? "off" : "on");
  });
  it.each([2, 4, 5, 10])("stops after terminal disconnect reason %i", async reason => {
    const token = ordinary();
    await session.start();
    mocks.rooms[0].emit("Disconnected", reason);
    await vi.advanceTimersByTimeAsync(10000);
    expect(token).toHaveBeenCalledOnce();
    expect(session.state.phase).toBe("blocked");
  });
  it("records SDK recovery separately from admission and subsequent microphone restoration", async () => {
    vi.mocked(reportTelemetry).mockClear();
    const token = vi.fn(async () => grant);
    session = new RoomVoiceSession(token, voiceDiagnostics("room", "test"), vi.fn());
    await session.start();
    await session.microphone(true);
    mocks.rooms[0].emit("Reconnecting");
    await vi.advanceTimersByTimeAsync(750);
    mocks.rooms[0].emit("Reconnected");
    mocks.rooms[0].emit("Disconnected");
    token.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(3500);
    const events = vi.mocked(reportTelemetry).mock.calls.map(([entry]) => entry.context);
    expect(events.filter(c => c?.outcome === "recovered")).toEqual([
      expect.objectContaining({ recoveryPath: "sdk", admissionAttempts: 0, reconnectMs: 750, micRestore: "retained" }),
      expect.objectContaining({ recoveryPath: "freshToken", admissionAttempts: 2, micRestore: "pending" }),
    ]);
    expect(events).toContainEqual(expect.objectContaining({ outcome: "micRestore", micRestore: "restored" }));
    const recovered = events.filter(c => c?.outcome === "recovered");
    expect(recovered[1]?.recoveryId).toBeTruthy();
    expect(recovered[0]?.recoveryId).not.toBe(recovered[1]?.recoveryId);
    expect(events.find(c => c?.outcome === "micRestore")?.recoveryId).toBe(recovered[1]?.recoveryId);
    expect(JSON.stringify(events)).not.toContain(grant.token);
  });

  it("reports background readmission without claiming microphone restoration", async () => {
    vi.mocked(reportTelemetry).mockClear();
    session = new RoomVoiceSession(async () => grant, voiceDiagnostics("room", "test"), vi.fn());
    await session.start();
    await session.microphone(true);
    Object.assign(document, { visibilityState: "hidden", hidden: true });
    mocks.rooms[0].emit("Disconnected");
    await vi.advanceTimersByTimeAsync(1300);
    expect(vi.mocked(reportTelemetry).mock.calls.at(-1)?.[0].context).toMatchObject({
      outcome: "recovered", recoveryPath: "freshToken", background: true,
      backgroundAtStart: true, micRestore: "background",
    });
  });

  it("allows fresh capture after reconnect interrupts publication", async () => {
    ordinary();
    await session.start();
    const room = mocks.rooms[0];
    room.localParticipant.publishTrack.mockImplementationOnce(async () => {
      room.state = "reconnecting";
      room.emit("Reconnecting");
    });
    expect(await session.microphone(true)).toBe(false);
    expect(session.state.microphone).toBe("off");
    room.state = "connected";
    room.emit("Reconnected");
    expect(await session.microphone(true)).toBe(true);
    expect(mocks.capture).toHaveBeenCalledTimes(2);
  });
  it("never captures for a listen-only grant", async () => {
    ordinary();
    mocks.connect.mockImplementationOnce(() => {
      mocks.rooms[0].localParticipant.permissions = {canPublish: false};
    });
    await session.start();
    expect(await session.microphone(true)).toBe(false);
    expect(mocks.capture).not.toHaveBeenCalled();
  });
  it("cleans up old audio elements once before readmission", async () => {
    ordinary();
    Object.assign(document, { body: {appendChild: vi.fn()} });
    const element = { dataset: {}, remove: vi.fn() };
    const track = { kind: "audio", sid: "s", attach: vi.fn(() => element), detach: vi.fn() };
    await session.start();
    const room = mocks.rooms[0];
    room.emit("TrackSubscribed", track);
    room.emit("TrackSubscribed", track);
    room.emit("Disconnected");
    await vi.advanceTimersByTimeAsync(1300);
    expect(track.attach).toHaveBeenCalledOnce();
    expect(track.detach).toHaveBeenCalledWith(element);
    expect(element.remove).toHaveBeenCalledOnce();
  });
  it("connects directly and preserves the room and microphone across SDK reconnects without requesting more tokens", async () => {
    const voiceToken = fixture();
    await session.start();
    const room = mocks.rooms[0];
    expect(room.connect).toHaveBeenCalledWith(grant.serverUrl, grant.token, {
      autoSubscribe: false,
    });
    expect(room.options).not.toHaveProperty("reconnectPolicy");
    await session.microphone(true);
    expect(session.state.microphone).toBe("on");
    for (const event of ["SignalReconnecting", "Reconnecting"]) {
      room.state = "reconnecting";
      room.emit(event);
      expect(session.state.phase).toBe("reconnecting");
      await session.start(); // An audio-unlock gesture must not replace an SDK reconnect.
      await vi.advanceTimersByTimeAsync(6000);
      expect(voiceToken).toHaveBeenCalledTimes(1);
      expect(room.disconnect).not.toHaveBeenCalled();
      expect(session.state.microphone).toBe("on");
      room.state = "connected";
      room.emit("Reconnected");
      expect(session.state.phase).toBe("connected");
    }
    expect(mocks.capture).toHaveBeenCalledTimes(1);
  });
  it("requests a fresh token only after LiveKit has fully disconnected", async () => {
    const voiceToken = fixture();
    await session.start();
    const room = mocks.rooms[0];
    room.state = "disconnected";
    room.emit("Disconnected");
    await vi.advanceTimersByTimeAsync(1200);
    expect(room.disconnect).toHaveBeenCalledTimes(1);
    expect(voiceToken).toHaveBeenCalledTimes(2);
    expect(mocks.rooms).toHaveLength(2);
    expect(session.state.phase).toBe("connected");
  });
  it("cancels a pending token request without creating a late connection", async () => {
    fixture();
    let release!: (value: typeof grant) => void;
    const api = (session as any).options.api;
    api.voiceToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const pending = session.start();
    await vi.advanceTimersByTimeAsync(0);
    session.stop();
    release(grant);
    await pending;
    expect(mocks.rooms).toHaveLength(0);
    expect(session.state.phase).toBe("off");
    await session.close();
    expect(session.stats.timers).toBe(0);
  });
  it("bounds a hanging token provider and retires its late grant while a later attempt succeeds", async () => {
    const token = fixture();
    let release!: (value: typeof grant) => void;
    token.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );
    const pending = session.start();
    await vi.advanceTimersByTimeAsync(15001);
    await pending;
    expect(session.state.phase).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(1200);
    expect(session.state.phase).toBe("connected");
    release(grant);
    await Promise.resolve();
    expect(mocks.rooms).toHaveLength(1);
  });
  it("times out a stuck LiveKit connect without keeping its room or blocking the next attempt", async () => {
    fixture();
    let release!: () => void;
    mocks.connect.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const pending = session.start();
    await vi.advanceTimersByTimeAsync(10001);
    await pending;
    expect(session.state.phase).toBe("unavailable");
    expect(mocks.rooms[0].disconnect).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1200);
    expect(session.state.phase).toBe("connected");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.phase).toBe("connected");
    expect(mocks.rooms[0].disconnect).toHaveBeenCalledTimes(2);
    expect(mocks.rooms[1].disconnect).not.toHaveBeenCalled();
  });
});
