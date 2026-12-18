import { createRecoveryTracker } from "@/utils/flowDiagnostics";
import { recordFeedback } from "@/utils/feedbackHistory";
import { classroomDisconnectMessage, observeClassroomConnection } from "@/lib/classroomConnection";
import { createRealtimeRefresh } from "@/lib/realtimeRefresh";
import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { DisconnectReason, Room, RoomEvent, Participant, Track } from "livekit-client";
import { io, type Socket } from "socket.io-client";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import { useIsAdmin } from "@/hooks/useIsAdmin";
import { supabase } from "@/lib/supabase";
import { getClassroomServerUrl } from "@/lib/classroomServerUrl";
import { classroomGuestFingerprint } from "@/lib/classroomGuestFingerprint";
import {
  readClassroomAccountName,
  readClassroomGuestName,
  rememberClassroomAccountName,
  rememberClassroomGuestName
} from "@/lib/classroomNames";
import { syntheticEmailToUsername } from "@/lib/username";
import { reportCaughtError, reportTelemetry, setShellTelemetryTarget } from "@/utils/telemetry";
import { getCorrelationId } from "@/utils/correlation";
import { DrawingBoard, type DrawingBoardHandle } from "@/games/drawing/DrawingBoard";
import {
  ClassroomPresentationPublisher,
  type ClassroomMediaUploadStatus,
  type ClassroomPresentationPublisherHandle
} from "@/components/ClassroomPresentationPublisher";
import { ClassroomPresentationReceiver } from "@/components/ClassroomPresentationReceiver";
import { ClassroomSignInDialog } from "@/components/ClassroomSignInDialog";
import { ClassroomSidePanel } from "@/components/ClassroomSidePanel";
import { SchoolLogo } from "@/components/SchoolLogo";
import {
  ClassroomCameraRail,
  type ClassroomCameraParticipant
} from "@/components/ClassroomCameraRail";
import { clearClassroomLibrary } from "@/lib/classroomMediaLibrary";
import { receiveClassroomHandMessage, requestClassroomHandStates } from "@/lib/classroomHands";
import { classroomDrawingViewportRole } from "@/lib/classroomDrawingViewport";
import {
  classroomChatStorageKey,
  clearClassroomChatCache,
  loadClassroomChatCache,
  storePrivateClassroomChatMessage,
  storePublicClassroomChatMessage
} from "@/lib/classroomChatStorage";
import { ThemeToggle } from "@/components/ThemeToggle";

function gameServerUrl(): string {
  const fromEnv = import.meta.env.VITE_GAME_SERVER_URL?.trim();
  if (fromEnv) return fromEnv;
  if (import.meta.env.DEV && typeof window !== "undefined") {
    return window.location.origin;
  }
  return "http://localhost:8080";
}
import { cn } from "@/lib/cn";
import {
  Mic,
  MicOff,
  Video as VideoIcon,
  VideoOff,
  Monitor,
  MonitorOff,
  Hand,
  MessageSquare,
  Users,
  Shield,
  LogIn,
  LogOut,
  Copy,
  Check,
  Crown,
  UserX,
  AlertCircle,
  Radio,
  Maximize2,
  Minimize2,
  Eye,
  EyeOff,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";

interface ClassroomSessionData {
  id: string;
  title: string;
  teacher_id: string | null;
  teacher_name: string;
  room_code: string;
  status: string;
  settings: {
    allowStudentMic?: boolean;
    allowStudentCam?: boolean;
    allowStudentChat?: boolean;
    allowWhiteboardDraw?: boolean;
    whiteboardVisible?: boolean;
    presentationPercent?: number;
    presentationPresenterIdentity?: string | null;
    presentationPresenterEpoch?: number;
    presentationVisible?: boolean;
    presentationTitle?: string | null;
  };
  whiteboard_data?: any;
}

interface ChatMessage {
  id: string;
  senderName: string;
  text: string;
  timestamp: number;
  isHost?: boolean;
}

interface CustomParticipantInfo extends ClassroomCameraParticipant {
  participantKey: string;
  role: string;
  cohostKind?: "delegate" | "staff" | "creator";
  delegateId?: string;
  canDrawWhiteboard: boolean;
  screenTrack?: any;
  screenAudioTrack?: any;
  presentationTrack?: any;
  presentationAudioTrack?: any;
}

const HOST_CONTROL_MESSAGE_TYPES = new Set([
  "TOGGLE_BOARD",
  "KICK",
  "SET_PARTICIPANT_PERMISSIONS",
  "SET_ALL_PERMISSIONS"
]);

function participantIsHost(participant?: Participant): boolean {
  if (!participant) return false;
  try {
    return JSON.parse(participant.metadata || "{}").isHost === true;
  } catch {
    return false;
  }
}

function classroomParticipantKey(participant?: Participant): string | null {
  if (!participant) return null;
  try {
    const key = JSON.parse(participant.metadata || "{}").attendanceKey;
    if (typeof key === "string" && key.length > 0 && key.length <= 256) return key;
  } catch {}
  return `identity:${participant.identity}`;
}

function validChatText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 1000;
}

function presenterSessionKey(roomCode: string): string {
  return `classroom-presenter:${roomCode}`;
}

function readPresenterSessionToken(roomCode: string): string | null {
  try { return window.sessionStorage.getItem(presenterSessionKey(roomCode)); } catch { return null; }
}

function writePresenterSessionToken(roomCode: string, token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(presenterSessionKey(roomCode), token);
    else window.sessionStorage.removeItem(presenterSessionKey(roomCode));
  } catch {}
}

function guestAttendanceStorageKey(roomCode: string, displayName: string): string {
  return `classroom-attendance:${roomCode}:${displayName.trim().toLocaleLowerCase()}`;
}

function getGuestAttendanceKey(roomCode: string, displayName: string): string {
  const key = guestAttendanceStorageKey(roomCode, displayName);
  try {
    const existing = window.localStorage.getItem(key);
    if (existing) return existing;
    const value = crypto.randomUUID();
    window.localStorage.setItem(key, value);
    return value;
  } catch {
    return crypto.randomUUID();
  }
}

export function ClassroomPage() {
  useEffect(() => setShellTelemetryTarget("classroom-server"), []);
  const { roomCode } = useParams<{ roomCode: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { profile } = useProfile();
  const { isAdmin, loading: adminLoading } = useIsAdmin();
  const accountProfile = profile?.id === user?.id ? profile : null;

  // SECURITY & PERFORMANCE: Only evaluate admin check if URL explicitly requests spectate mode
  const rawSpectateMode = searchParams.get("spectate");
  const spectateMode = user && isAdmin && (rawSpectateMode === "invisible" || rawSpectateMode === "visible")
    ? rawSpectateMode : null;
  const checkingSpectator = Boolean(user && adminLoading && (rawSpectateMode === "invisible" || rawSpectateMode === "visible"));

  // Classroom Session DB metadata
  const [sessionData, setSessionData] = useState<ClassroomSessionData | null>(null);
  const [loadingSession, setLoadingSession] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const [rememberedAccount, setRememberedAccount] = useState(readClassroomAccountName);
  const [rememberedGuestName, setRememberedGuestName] = useState(readClassroomGuestName);
  const [guestNameDraft, setGuestNameDraft] = useState("");
  const [showAccountDialog, setShowAccountDialog] = useState(false);
  const joinButtonRef = useRef<HTMLButtonElement>(null);
  const userId = user?.id;
  const currentUserId = useRef(userId);
  currentUserId.current = userId;
  const accountUsername = syntheticEmailToUsername(user?.email) || accountProfile?.username?.trim() || "";
  const metadataName = user?.user_metadata?.full_name;
  const accountDisplayName = accountProfile?.full_name?.trim() ||
    (rememberedAccount?.userId === userId ? rememberedAccount?.displayName : "") ||
    (typeof metadataName === "string" ? metadataName.trim() : "") || accountUsername;
  const savedGuestName = rememberedAccount?.displayName || rememberedGuestName;
  const resolvedDisplayName = user ? accountDisplayName || "משתמש" : savedGuestName || guestNameDraft.trim();

  useEffect(() => {
    if (!userId || !accountDisplayName) return;
    const accountName = { userId, username: accountUsername, displayName: accountDisplayName };
    rememberClassroomAccountName(accountName);
    setRememberedAccount(accountName);
  }, [userId, accountUsername, accountDisplayName]);

  // LiveKit Connection & Room state
  const [room, setRoom] = useState<Room | null>(null);
  const roomRef = useRef<Room | null>(null);
  const reconnectRef = useRef<ReturnType<typeof createRecoveryTracker> | null>(null);
  const connectionRequestRef = useRef<AbortController | null>(null);
  const rejoinMediaPreferences = useRef<{ microphone: boolean; camera: boolean } | null>(null);
  const isEndingClassroomRef = useRef(false);
  const classroomEndedByHostRef = useRef(false);
  const [connState, setConnState] = useState<"disconnected" | "connecting" | "connected">("disconnected");
  const [rtcReconnecting, setRtcReconnecting] = useState(false);
  const previousConnection = useRef("disconnected");
  useEffect(() => {
    const state = connState === "connected" && rtcReconnecting ? "reconnecting" : connState;
    if (previousConnection.current !== state) recordFeedback(`class_${state}`);
    previousConnection.current = state;
  }, [connState, rtcReconnecting]);
  const [rejoiningWithAccount, setRejoiningWithAccount] = useState(false);
  const [roomAccountId, setRoomAccountId] = useState<string | null>(null);
  const [roomRole, setRoomRole] = useState<string | null>(null);
  const [isStealthAdmin, setIsStealthAdmin] = useState(false);
  const canManageClassroom = Boolean(user && roomAccountId === user.id && (roomRole === "teacher" || roomRole === "admin"));
  const canRejoinWithAccount = Boolean(user && connState === "connected" && roomAccountId !== user.id);
  const closeAccountDialog = useCallback(() => setShowAccountDialog(false), []);

  useEffect(() => {
    if (!showAccountDialog || !user || connState === "connected") return;
    closeAccountDialog();
    window.requestAnimationFrame(() => joinButtonRef.current?.focus());
  }, [showAccountDialog, user, connState, closeAccountDialog]);

  useEffect(() => () => {
    reconnectRef.current?.finish("cancelled");
    connectionRequestRef.current?.abort();
    connectionRequestRef.current = null;
    void roomRef.current?.disconnect().catch(() => {});
    roomRef.current = null;
  }, [roomCode]);
  const [connError, setConnError] = useState<string | null>(null);
  const [classroomNotice, setClassroomNotice] = useState<{ text: string; type: "info" | "success" | "warn" } | null>(null);
  const [kickTarget, setKickTarget] = useState<CustomParticipantInfo | null>(null);
  const [isKicking, setIsKicking] = useState(false);
  const [cohostGrantPendingIdentity, setCohostGrantPendingIdentity] = useState<string | null>(null);

  useEffect(() => {
    if (!classroomNotice) return;
    const timer = window.setTimeout(() => setClassroomNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [classroomNotice]);

  // User Local Media & Permissions state
  const [isHost, setIsHost] = useState(false);
  const [isDelegatedHost, setIsDelegatedHost] = useState(false);
  const canManageCohosts = isHost && (canManageClassroom || isDelegatedHost);
  const [classroomBoardToken, setClassroomBoardToken] = useState<string | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [camOn, setCamOn] = useState(false);
  const [canUseMic, setCanUseMic] = useState(true);
  const [canUseCam, setCanUseCam] = useState(true);
  const [canUseWhiteboard, setCanUseWhiteboard] = useState(false);
  const [individualPermissions, setIndividualPermissions] = useState<Record<string, { allowMic: boolean; allowCam: boolean }>>({});
  const individualPermissionsRef = useRef<Record<string, { allowMic: boolean; allowCam: boolean }>>({});
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isHandRaised, setIsHandRaised] = useState(false);
  const handStateRef = useRef(new Map<string, boolean>());
  const handSendPendingRef = useRef(false);
  const [handSendPending, setHandSendPending] = useState(false);

  const reportHandFailure = useCallback((error: unknown, operation: string) => {
    reportCaughtError("Classroom hand message failed", error, {
      appArea: "classroom", event: "CLASSROOM_HAND_MESSAGE_FAILED", roomCode, operation
    }, "classroom-server");
  }, [roomCode]);

  const sendHandMessage = useCallback(async (lkRoom: Room, message: object, destination?: string) => {
    await lkRoom.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), {
      reliable: true,
      ...(destination ? { destinationIdentities: [destination] } : {})
    });
  }, []);

  const cancelHandSyncRef = useRef<(() => void) | null>(null);
  const requestHandStates = useCallback((lkRoom: Room) => {
    cancelHandSyncRef.current?.();
    cancelHandSyncRef.current = requestClassroomHandStates(
      () => sendHandMessage(lkRoom, { type: "HAND_STATE_REQUEST" }),
      (error) => reportHandFailure(error, "sync-request")
    );
  }, [reportHandFailure, sendHandMessage]);

  useEffect(() => () => cancelHandSyncRef.current?.(), []);

  useEffect(() => {
    individualPermissionsRef.current = individualPermissions;
  }, [individualPermissions]);

  // Layout & Visibility Options
  const [focusMode, setFocusMode] = useState(false); // Vertical cameras layout on side
  const [showBoard, setShowBoard] = useState(true); // Toggle board visibility
  const [showChat, setShowChat] = useState(false);
  const showChatRef = useRef(false);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const [showParticipants, setShowParticipants] = useState(false);
  const [participantPanelSize, setParticipantPanelSize] = useState({ width: 320, height: 240 });
  const [chatPanelSize, setChatPanelSize] = useState({ width: 320, height: 240 });
  const [inviteCopied, setInviteCopied] = useState(false);
  const [isCameraResizing, setIsCameraResizing] = useState(false);
  const classroomLayoutRef = useRef<HTMLDivElement>(null);
  const [classroomLayoutHeight, setClassroomLayoutHeight] = useState(0);
  const cameraStageRef = useRef<HTMLDivElement>(null);
  const [cameraStageSize, setCameraStageSize] = useState({ width: 0, height: 0 });
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight
  }));

  // Participants & Data Stream state
  const [participants, setParticipants] = useState<CustomParticipantInfo[]>([]);
  const [activeSpeakers, setActiveSpeakers] = useState<string[]>([]);
  const activeSpeakerIdentities = useMemo(() => new Set(activeSpeakers), [activeSpeakers]);
  const [screenShareParticipant, setScreenShareParticipant] = useState<CustomParticipantInfo | null>(null);
  const [presentationParticipant, setPresentationParticipant] = useState<CustomParticipantInfo | null>(null);
  const [presentationTitle, setPresentationTitle] = useState<string | null>(null);
  const [presentationActive, setPresentationActive] = useState(false);
  const [localPresentationLoaded, setLocalPresentationLoaded] = useState(false);
  const [localPresentationLibraryReady, setLocalPresentationLibraryReady] = useState(false);
  const [mediaUploadStatus, setMediaUploadStatus] = useState<ClassroomMediaUploadStatus | null>(null);
  const [classroomSessionId, setClassroomSessionId] = useState<string | null>(null);
  const [classroomAttendanceKey, setClassroomAttendanceKey] = useState<string | null>(null);
  const [presenterIdentity, setPresenterIdentity] = useState<string | null>(null);
  const [presenterEpoch, setPresenterEpoch] = useState(0);
  const [presenterToken, setPresenterToken] = useState<string | null>(null);
  const presenterIdentityRef = useRef<string | null>(null);
  const presenterEpochRef = useRef(0);
  const presentationPublisherRef = useRef<ClassroomPresentationPublisherHandle>(null);
  const drawingBoardRef = useRef<DrawingBoardHandle>(null);
  const presenterTokenRef = useRef<string | null>(null);
  const [stageSplitPercent, setStageSplitPercent] = useState(60);

  useEffect(() => {
    const updateViewportSize = () => setViewportSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", updateViewportSize);
    return () => window.removeEventListener("resize", updateViewportSize);
  }, []);

  useEffect(() => {
    const stage = cameraStageRef.current;
    const layout = classroomLayoutRef.current;
    if (!stage || !layout || typeof ResizeObserver === "undefined") return;
    const updateStageSize = () => {
      const next = { width: stage.clientWidth, height: stage.clientHeight };
      setCameraStageSize((current) => current.width === next.width && current.height === next.height ? current : next);
    };
    const updateLayoutHeight = () => setClassroomLayoutHeight(layout.clientHeight);
    updateStageSize();
    updateLayoutHeight();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === stage) updateStageSize();
        if (entry.target === layout) updateLayoutHeight();
      }
    });
    observer.observe(stage);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [connState]);

  useEffect(() => { presenterIdentityRef.current = presenterIdentity; }, [presenterIdentity]);
  useEffect(() => { presenterEpochRef.current = presenterEpoch; }, [presenterEpoch]);
  useEffect(() => { presenterTokenRef.current = presenterToken; }, [presenterToken]);

  useEffect(() => {
    if (!mediaUploadStatus || mediaUploadStatus.state === "preparing") return;
    const timer = window.setTimeout(() => setMediaUploadStatus(null), 8000);
    return () => window.clearTimeout(timer);
  }, [mediaUploadStatus]);

  // Under-the-hood Draw Game Room (Socket.io) for Whiteboard Syncing
  const [drawSessionId, setDrawSessionId] = useState<string | null>(null);
  const drawSessionIdRef = useRef<string | null>(null);
  useEffect(() => { drawSessionIdRef.current = drawSessionId; }, [drawSessionId]);
  const drawSocketRef = useRef<Socket | null>(null);
  const [drawSocketReady, setDrawSocketReady] = useState(false);
  const [boardInitialYjsUpdate, setBoardInitialYjsUpdate] = useState<string | null>(null);
  const [boardInitialYjsSyncToken, setBoardInitialYjsSyncToken] = useState<string | null>(null);
  const [boardInitialViewport, setBoardInitialViewport] = useState<{ scrollX: number; scrollY: number; zoom: number } | null>(null);

  const deltaListenersRef = useRef<Set<(payload: any) => void>>(new Set());

  const subscribeLiveDeltas = useCallback((cb: (payload: any) => void) => {
    deltaListenersRef.current.add(cb);
    return () => {
      deltaListenersRef.current.delete(cb);
    };
  }, []);

  // Room Level Dynamic Settings (Controlled by Host)
  const [roomSettings, setRoomSettings] = useState({
    allowStudentChat: true,
    allowStudentMic: true,
    allowStudentCam: true,
    allowWhiteboardDraw: false, // By default only host can draw on board
    whiteboardVisible: true
  });

  // In-Room Chat & Reactions
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [privateChatMessages, setPrivateChatMessages] = useState<Record<string, ChatMessage[]>>({});
  const [privateChatInput, setPrivateChatInput] = useState("");
  const [chatTab, setChatTab] = useState<"public" | "private">("public");
  const [selectedPrivateThread, setSelectedPrivateThread] = useState<string | null>(null);
  const [unreadPrivateCounts, setUnreadPrivateCounts] = useState<Record<string, number>>({});
  const chatTabRef = useRef<"public" | "private">("public");
  const selectedPrivateThreadRef = useRef<string | null>(null);
  const chatCacheKey = useMemo(
    () => classroomSessionId && classroomAttendanceKey
      ? classroomChatStorageKey(classroomSessionId, classroomAttendanceKey)
      : null,
    [classroomAttendanceKey, classroomSessionId]
  );
  const chatCacheKeyRef = useRef<string | null>(null);
  const [recentReaction, setRecentReaction] = useState<{ emoji: string; name: string } | null>(null);

  const appendPublicChatMessage = useCallback((message: ChatMessage) => {
    if (
      chatCacheKeyRef.current &&
      !storePublicClassroomChatMessage(chatCacheKeyRef.current, message)
    ) {
      reportTelemetry({
        level: "warn",
        message: "Classroom public chat cache write failed",
        sessionId: roomCode,
        context: { appArea: "classroom", event: "CLASSROOM_PUBLIC_CHAT_CACHE_FAILED", roomCode }
      }, "classroom-server");
    }
    setChatMessages((current) => {
      if (current.some((entry) => entry.id === message.id)) return current;
      return [...current, message].slice(-100);
    });
  }, [roomCode]);

  const appendPrivateChatMessage = useCallback((threadKey: string, message: ChatMessage) => {
    if (
      chatCacheKeyRef.current &&
      !storePrivateClassroomChatMessage(chatCacheKeyRef.current, threadKey, message)
    ) {
      reportTelemetry({
        level: "warn",
        message: "Classroom private chat cache write failed",
        sessionId: roomCode,
        context: { appArea: "classroom", event: "CLASSROOM_PRIVATE_CHAT_CACHE_FAILED", roomCode }
      }, "classroom-server");
    }
    setPrivateChatMessages((current) => {
      const existing = current[threadKey] ?? [];
      if (existing.some((entry) => entry.id === message.id)) return current;
      return { ...current, [threadKey]: [...existing, message].slice(-100) };
    });
  }, [roomCode]);

  useEffect(() => {
    chatCacheKeyRef.current = chatCacheKey;
    if (!chatCacheKey) return;
    const cache = loadClassroomChatCache(chatCacheKey);
    setChatMessages(cache.publicMessages);
    setPrivateChatMessages(cache.privateThreads);
    setUnreadChatCount(0);
    setUnreadPrivateCounts({});
  }, [chatCacheKey]);

  const clearCachedClassroomChats = useCallback(() => {
    if (chatCacheKeyRef.current) clearClassroomChatCache(chatCacheKeyRef.current);
    setChatMessages([]);
    setPrivateChatMessages({});
    setUnreadChatCount(0);
    setUnreadPrivateCounts({});
    setSelectedPrivateThread(null);
    setPrivateChatInput("");
  }, []);

  useEffect(() => {
    showChatRef.current = showChat;
    if (showChat) setUnreadChatCount(0);
  }, [showChat]);

  useEffect(() => {
    chatTabRef.current = chatTab;
    if (chatTab === "private" && selectedPrivateThread) {
      setUnreadPrivateCounts((current) => ({ ...current, [selectedPrivateThread]: 0 }));
    }
  }, [chatTab, selectedPrivateThread]);

  useEffect(() => {
    selectedPrivateThreadRef.current = selectedPrivateThread;
  }, [selectedPrivateThread]);

  // Ephemeral Whiteboard State (Using drawingModule structure)
  const [whiteboardState, setWhiteboardState] = useState<any>({
    status: "playing",
    seats: {},
    canvas: { engine: "excalidraw", version: 0, clearVersion: 0, updatedAt: Date.now(), elements: [], files: {} }
  });

  // Connect socket to game-server when drawSessionId is ready and connected to classroom room
  useEffect(() => {
    setDrawSocketReady(false);
    setBoardInitialYjsUpdate(null);
    setBoardInitialYjsSyncToken(null);
    setBoardInitialViewport(null);
    if (!drawSessionId || connState !== "connected" || !classroomBoardToken) return;
    let cancelled = false;
    let s: Socket | null = null;
    // Telemetry batches share an ingestion timestamp. Measure attempts on the client.
    const socketStarted = performance.now();
    let connectionErrors = 0;

    void (async () => {
      if (cancelled) return;

      reportTelemetry(
        {
          level: "info",
          message: "Classroom drawgame socket connecting",
          sessionId: drawSessionId,
          context: {
            appArea: "classroom",
            event: "CLASSROOM_DRAW_SOCKET_CONNECTING",
            roomCode,
            isGuest: roomAccountId === null
          }
        },
        "game-server"
      );

      s = io(gameServerUrl(), {
        auth: { token: `classroom-board:${classroomBoardToken}`, correlationId: getCorrelationId() },
        transports: ["websocket", "polling"]
      });
      drawSocketRef.current = s;

      s.on("connect", () => {
        if (cancelled) return;
        setBoardInitialYjsUpdate(null);
        setBoardInitialYjsSyncToken(null);
        reportTelemetry(
          {
            level: "info",
            message: "Classroom drawgame socket connected",
            sessionId: drawSessionId,
            context: {
              appArea: "classroom",
              event: "CLASSROOM_DRAW_SOCKET_CONNECTED",
              elapsedMs: Math.round(performance.now() - socketStarted),
              connectionErrors,
              roomCode
            }
          },
          "game-server"
        );

        s?.emit("JOIN_ROOM", { sessionId: drawSessionId }, (reply: any) => {
          if (cancelled) return;
          if (!reply?.ok) {
            console.warn("Failed to join classroom drawgame room:", reply?.error);
            reportTelemetry(
              {
                level: "warn",
                message: "Classroom drawgame JOIN_ROOM failed",
                sessionId: drawSessionId,
                context: {
                  appArea: "classroom",
                  event: "CLASSROOM_DRAW_JOIN_FAILED",
                  error: reply?.error
                }
              },
              "game-server"
            );
            setConnError("לא ניתן להתחבר ללוח השיעור.");
          }
        });
      });

      s.on("connect_error", (err) => {
        if (cancelled) return;
        setDrawSocketReady(false);
        connectionErrors += 1;
        reportTelemetry(
          {
            level: "warn",
            message: "Classroom drawgame socket connect error",
            sessionId: drawSessionId,
            context: {
              appArea: "classroom",
              event: "CLASSROOM_DRAW_SOCKET_ERROR",
              elapsedMs: Math.round(performance.now() - socketStarted),
              connectionErrors,
              error: err.message
            }
          },
          "game-server"
        );
      });

      s.on("ROOM_SNAPSHOT", (snapshot: any) => {
        if (cancelled) return;
        if (snapshot?.gameState) {
          setWhiteboardState(snapshot.gameState);
        }
      });

      s.on("DRAWING_SYNC", (payload: { sessionId?: string; yjsUpdate?: string; syncToken?: string; viewport?: { scrollX: number; scrollY: number; zoom: number } }) => {
        if (cancelled || payload?.sessionId !== drawSessionId || typeof payload.yjsUpdate !== "string") return;
        setBoardInitialYjsUpdate(payload.yjsUpdate);
        setBoardInitialYjsSyncToken(typeof payload.syncToken === "string" ? payload.syncToken : null);
        setBoardInitialViewport(payload.viewport ?? null);
        setDrawSocketReady(true);
      });

      s.on("disconnect", () => {
        if (cancelled) return;
        setBoardInitialYjsUpdate(null);
        setBoardInitialYjsSyncToken(null);
      });

      s.on("LIVE_DELTA", (payload: { from?: string; delta?: any }) => {
        if (cancelled) return;
        deltaListenersRef.current.forEach((cb) => {
          cb(payload);
        });
      });

      s.on("LIVE_DELTA_REJECTED", (payload: { code?: string }) => {
        if (cancelled || payload?.code !== "WHITEBOARD_EDIT_FORBIDDEN") return;
        setConnError("הציור בלוח אינו מורשה עבור משתמש זה.");
      });
      s.on("CLASSROOM_WHITEBOARD_PERMISSION", (payload: { sessionId?: string; allowed?: boolean }) => {
        if (cancelled || payload?.sessionId !== drawSessionId || typeof payload.allowed !== "boolean") return;
        setCanUseWhiteboard(payload.allowed);
      });
    })();

    return () => {
      cancelled = true;
      if (s) {
        s.disconnect();
        drawSocketRef.current = null;
      }
      setDrawSocketReady(false);
      setBoardInitialYjsUpdate(null);
      setBoardInitialYjsSyncToken(null);
      setBoardInitialViewport(null);
    };
  }, [classroomBoardToken, connState, drawSessionId, roomCode, roomAccountId]);


  const classroomRefreshRef = useRef<(() => void) | undefined>();
  useEffect(() => {
    if (!roomCode) return;
    let disposed = false;
    let loaded = false;
    let revision = 0;
    const apply = (updated: ClassroomSessionData | null) => {
      if (!updated || updated.status === "ended") {
        const roomId = updated?.id;
        classroomEndedByHostRef.current = true;
        clearCachedClassroomChats();
        if (roomId) void clearClassroomLibrary(roomId).catch(() => {});
        writePresenterSessionToken(roomCode, null);
        setConnError("השיעור הופסק על ידי המורה.");
        reconnectRef.current?.finish("cancelled");
        roomRef.current?.disconnect();
        roomRef.current = null;
        setRoom(null);
        setConnState("disconnected");
        setMicOn(false);
        setCamOn(false);
        setIsScreenSharing(false);
        if (!isEndingClassroomRef.current) navigate("/classroom-ended", { replace: true });
        return;
      }
      loaded = true;
      setSessionData(updated);
      if (updated.settings) {
        const settings = updated.settings;
        setRoomSettings((prev) => ({ ...prev, ...settings }));
        if (typeof settings.whiteboardVisible === "boolean") setShowBoard(settings.whiteboardVisible);
        if (Number.isFinite(settings.presentationPercent))
          setStageSplitPercent(Math.max(30, Math.min(70, Number(settings.presentationPercent))));
        setPresenterIdentity(typeof settings.presentationPresenterIdentity === "string" ? settings.presentationPresenterIdentity : null);
        setPresenterEpoch(Number.isInteger(settings.presentationPresenterEpoch) ? Number(settings.presentationPresenterEpoch) : 0);
        setPresentationActive(settings.presentationVisible === true);
        setPresentationTitle(typeof settings.presentationTitle === "string" ? settings.presentationTitle : null);
      }
    };
    const recovery = createRealtimeRefresh("classroom", async () => {
      const started = revision;
      const { data, error } = await supabase.from("classroom_sessions")
        .select("*").eq("room_code", roomCode).maybeSingle();
      if (disposed || started !== revision) return true;
      setLoadingSession(false);
      if (error || (!data && !loaded)) {
        if (!loaded) setSessionError("הכיתה הווירטואלית לא נמצאה או שהיא בוטלה.");
        return !error;
      }
      setSessionError(null);
      apply(data as ClassroomSessionData | null);
      return true;
    }, 5000);
    classroomRefreshRef.current = recovery.snapshot;
    recovery.subscribe(() => supabase.channel(`classroom-room-${roomCode}`)
      .on("postgres_changes", {
        event: "UPDATE", schema: "public", table: "classroom_sessions", filter: `room_code=eq.${roomCode}`,
      }, (payload) => {
        revision++;
        setLoadingSession(false);
        setSessionError(null);
        apply(payload.new as ClassroomSessionData);
      })
      );
    recovery.snapshot();
    return () => {
      disposed = true;
      classroomRefreshRef.current = undefined;
      recovery.dispose();
    };
  }, [clearCachedClassroomChats, navigate, roomCode]);

  // Handle participant updates in room (TEACHER ALWAYS FIRST)
  const updateParticipantList = useCallback((lkRoom: Room) => {
    if (roomRef.current !== lkRoom) return;
    const list: CustomParticipantInfo[] = [];

    // Local participant
    const local = lkRoom.localParticipant;
    let localScreenTrack: any = null;
    let localScreenAudioTrack: any = null;
    let localPresentationTrack: any = null;
    let localPresentationAudioTrack: any = null;
    let localVideoTrack: any = null;
    let localAudioTrack: any = null;

    local.trackPublications.forEach((pub) => {
      if (pub.trackName === "classroom-presentation-video" && pub.track) {
        localPresentationTrack = pub.track;
      } else if (pub.trackName === "classroom-presentation-audio" && pub.track) {
        localPresentationAudioTrack = pub.track;
      } else if (
        pub.source === Track.Source.ScreenShare &&
        pub.track &&
        !pub.isMuted &&
        pub.track.mediaStreamTrack?.readyState !== "ended"
      ) {
        localScreenTrack = pub.track;
      } else if (pub.source === Track.Source.ScreenShareAudio && pub.track) {
        localScreenAudioTrack = pub.track;
      } else if (pub.source === Track.Source.Camera && pub.track) {
        localVideoTrack = pub.track;
      } else if (pub.source === Track.Source.Microphone && pub.track) {
        localAudioTrack = pub.track;
      }
    });

    let localMetadata: any = {};
    try {
      localMetadata = JSON.parse(local.metadata || "{}");
    } catch {}

    // Skip stealth invisible admin from participant list & grid
    if (!localMetadata.hidden) {
      const localIsHost = localMetadata.isHost === true;
      const localPerm = individualPermissionsRef.current[local.identity] ?? { allowMic: true, allowCam: true };
      list.push({
        sid: local.sid,
        identity: local.identity,
        participantKey: typeof localMetadata.attendanceKey === "string" ? localMetadata.attendanceKey : `identity:${local.identity}`,
        role: typeof localMetadata.role === "string" ? localMetadata.role : "student",
        name: local.name || "אני",
        isHost: localIsHost,
        cohostKind: localMetadata.classroomHostKind === "delegate" ? "delegate" : localIsHost ? "staff" : undefined,
        delegateId: typeof localMetadata.classroomDelegateId === "string" ? localMetadata.classroomDelegateId : undefined,
        isMe: true,
        isMuted: !local.isMicrophoneEnabled,
        isVideoOff: !local.isCameraEnabled,
        isHandRaised: handStateRef.current.get(local.identity) === true,
        canUseMic: localIsHost || localPerm.allowMic !== false,
        canUseCam: localIsHost || localPerm.allowCam !== false,
        canDrawWhiteboard: localIsHost || localMetadata.canDrawWhiteboard === true,
        screenTrack: localScreenTrack,
        screenAudioTrack: localScreenAudioTrack,
        presentationTrack: localPresentationTrack,
        presentationAudioTrack: localPresentationAudioTrack,
        videoTrack: localVideoTrack,
        audioTrack: localAudioTrack
      });
    }

    // Remote participants
    lkRoom.remoteParticipants.forEach((p) => {
      let pScreenTrack: any = null;
      let pScreenAudioTrack: any = null;
      let pPresentationTrack: any = null;
      let pPresentationAudioTrack: any = null;
      let pVideoTrack: any = null;
      let pAudioTrack: any = null;

      p.trackPublications.forEach((pub) => {
        if (pub.trackName === "classroom-presentation-video" && pub.track) {
          pPresentationTrack = pub.track;
        } else if (pub.trackName === "classroom-presentation-audio" && pub.track) {
          pPresentationAudioTrack = pub.track;
        } else if (
          pub.source === Track.Source.ScreenShare &&
          pub.track &&
          !pub.isMuted &&
          pub.track.mediaStreamTrack?.readyState !== "ended"
        ) {
          pScreenTrack = pub.track;
        } else if (pub.source === Track.Source.ScreenShareAudio && pub.track) {
          pScreenAudioTrack = pub.track;
        } else if (pub.source === Track.Source.Camera && pub.track) {
          pVideoTrack = pub.track;
        } else if (pub.source === Track.Source.Microphone && pub.track) {
          pAudioTrack = pub.track;
        }
      });

      let pMetadata: any = {};
      try {
        pMetadata = JSON.parse(p.metadata || "{}");
      } catch {}

      // Skip stealth invisible admin from remote participants
      if (
        pMetadata.hidden === true ||
        pMetadata.spectateMode === "invisible" ||
        (p.permissions as any)?.hidden === true ||
        (pMetadata.role === "admin" && pMetadata.hidden)
      ) {
        return;
      }

      const pIsHost = Boolean(pMetadata.isHost);
      const pPerm = individualPermissionsRef.current[p.identity] ?? { allowMic: true, allowCam: true };
      list.push({
        sid: p.sid,
        identity: p.identity,
        participantKey: typeof pMetadata.attendanceKey === "string" ? pMetadata.attendanceKey : `identity:${p.identity}`,
        role: typeof pMetadata.role === "string" ? pMetadata.role : "student",
        name: p.name || p.identity,
        isHost: pIsHost,
        cohostKind: pMetadata.classroomHostKind === "delegate" ? "delegate" : pIsHost ? "staff" : undefined,
        delegateId: typeof pMetadata.classroomDelegateId === "string" ? pMetadata.classroomDelegateId : undefined,
        isMe: false,
        isMuted: !p.isMicrophoneEnabled,
        isVideoOff: !p.isCameraEnabled,
        isHandRaised: handStateRef.current.get(p.identity) === true,
        canUseMic: pIsHost || pPerm.allowMic !== false,
        canUseCam: pIsHost || pPerm.allowCam !== false,
        canDrawWhiteboard: pIsHost || pMetadata.canDrawWhiteboard === true,
        screenTrack: pScreenTrack,
        screenAudioTrack: pScreenAudioTrack,
        presentationTrack: pPresentationTrack,
        presentationAudioTrack: pPresentationAudioTrack,
        videoTrack: pVideoTrack,
        audioTrack: pAudioTrack
      });
    });

    // SORT: TEACHER / HOST ALWAYS FIRST IN TOP ROW
    list.sort((a, b) => {
      if (a.isHost && !b.isHost) return -1;
      if (!a.isHost && b.isHost) return 1;
      return a.name.localeCompare(b.name);
    });

    setParticipants(list);

    // Find screen share participant
    const screenSharing = list.find((p) => p.screenTrack != null);
    setScreenShareParticipant(screenSharing || null);
    const presenting = list.find((p) => p.identity === presenterIdentityRef.current && p.presentationTrack != null);
    setPresentationParticipant(presenting || null);
  }, []);

  const privateChatRecipients = useMemo(
    () => participants.filter((participant) =>
      !participant.isMe && (isHost ? !participant.isHost : participant.isHost)
    ),
    [isHost, participants]
  );
  const selectedPrivateRecipient = useMemo(
    () => privateChatRecipients.find((participant) => participant.participantKey === selectedPrivateThread) ?? null,
    [privateChatRecipients, selectedPrivateThread]
  );
  const selectedPrivateMessages = selectedPrivateThread ? privateChatMessages[selectedPrivateThread] ?? [] : [];
  const totalUnreadChatCount = unreadChatCount + Object.values(unreadPrivateCounts).reduce((sum, count) => sum + count, 0);

  // Connect to LiveKit Room
  const connectToRoom = async (rejoinWithAccount = false) => {
    if (!roomCode || authLoading || checkingSpectator || connectionRequestRef.current) return;
    const currentRoom = roomRef.current;
    if (rejoinWithAccount ? !currentRoom || !canRejoinWithAccount : currentRoom) return;
    if (!resolvedDisplayName) {
      setConnError("נא להזין שם תצוגה לפני ההתחברות.");
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    connectionRequestRef.current = controller;
    let connectingRoom: Room | null = null;
    let mediaPreferences = rejoinMediaPreferences.current;
    setConnError(null);
    setRtcReconnecting(false);
    if (rejoinWithAccount) setRejoiningWithAccount(true);
    else setConnState("connecting");

    try {
      const session = (await supabase.auth.getSession()).data.session;
      if (session?.user?.id !== userId) {
        throw new Error("החשבון השתנה. נסו שוב כדי להצטרף לכיתה.");
      }
      const response = await fetch(`${getClassroomServerUrl()}/rtc/classroom-token`, {
        method: "POST",
        credentials: "include",
        signal,
        headers: {
          "Content-Type": "application/json",
          "x-correlation-id": getCorrelationId(),
          ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {})
        },
        body: JSON.stringify({
          roomCode,
          displayName: resolvedDisplayName,
          joinWithAccount: user ? true : undefined,
          spectateMode: spectateMode ?? undefined,
          presenterToken: user ? undefined : readPresenterSessionToken(roomCode) ?? undefined,
          guestAttendanceKey: user ? undefined : getGuestAttendanceKey(roomCode, resolvedDisplayName),
          guestFingerprint: user ? undefined : await classroomGuestFingerprint(roomCode)
        })
      });

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}));
        const errMsg = errJson.message || "ההתחברות לחדר הוידאו נכשלה.";
        reportTelemetry({
          level: "warn",
          message: "Classroom LiveKit token request failed",
          sessionId: roomCode,
          context: { event: "CLASSROOM_TOKEN_FAILED", roomCode, error: errMsg }
        }, "classroom-server");
        throw new Error(errMsg);
      }

      const {
        token,
        serverUrl,
        isHost: tokenIsHost,
        role,
        attendanceKey: issuedAttendanceKey,
        isDelegate,
        canPublishMicrophone,
        canPublishCamera,
        canDrawWhiteboard: issuedCanDrawWhiteboard,
        classroomBoardToken: issuedClassroomBoardToken,
        classroomSessionId: issuedClassroomSessionId,
        drawingSessionId: issuedDrawingSessionId,
        presenterIdentity: issuedPresenterIdentity,
        presenterEpoch: issuedPresenterEpoch,
        presentationVisible: issuedPresentationVisible,
        presentationTitle: issuedPresentationTitle,
        presenterToken: issuedPresenterToken
      } = await response.json();
      if (signal.aborted || classroomEndedByHostRef.current) return;
      if (userId !== currentUserId.current) {
        throw new Error("החשבון השתנה. נסו שוב כדי להצטרף לכיתה.");
      }
      if (userId && issuedAttendanceKey !== `user:${userId}`) {
        throw new Error("לא ניתן להצטרף לכיתה עם החשבון הזה. בדקו שהחשבון פעיל ונסו שוב.");
      }
      if (typeof token !== "string" || !token || typeof serverUrl !== "string" || !serverUrl) {
        throw new Error("לא ניתן להתחבר לחדר הווידאו כרגע. נסו שוב.");
      }
      if (currentRoom) {
        if (roomRef.current !== currentRoom) return;
        mediaPreferences = {
          microphone: currentRoom.localParticipant.isMicrophoneEnabled,
          camera: currentRoom.localParticipant.isCameraEnabled,
        };
        rejoinMediaPreferences.current = mediaPreferences;
        if (!await disconnectFromRoom(true) || signal.aborted || classroomEndedByHostRef.current) return;
      }

      cancelHandSyncRef.current?.();
      handStateRef.current.clear();
      individualPermissionsRef.current = {};
      setIndividualPermissions({});
      setIsHandRaised(false);
      setIsDelegatedHost(Boolean(isDelegate));
      setCanUseWhiteboard(Boolean(issuedCanDrawWhiteboard));
      setCanUseMic(Boolean(canPublishMicrophone));
      setCanUseCam(Boolean(canPublishCamera));
      setClassroomBoardToken(
        typeof issuedClassroomBoardToken === "string" ? issuedClassroomBoardToken : null
      );
      setDrawSessionId(typeof issuedDrawingSessionId === "string" ? issuedDrawingSessionId : null);
      const resolvedClassroomSessionId = issuedClassroomSessionId || sessionData?.id || null;
      const resolvedAttendanceKey = typeof issuedAttendanceKey === "string" ? issuedAttendanceKey : null;
      setClassroomSessionId(resolvedClassroomSessionId);
      setClassroomAttendanceKey(resolvedAttendanceKey);
      chatCacheKeyRef.current = resolvedClassroomSessionId && resolvedAttendanceKey
        ? classroomChatStorageKey(resolvedClassroomSessionId, resolvedAttendanceKey)
        : null;
      if (chatCacheKeyRef.current) {
        const cachedChat = loadClassroomChatCache(chatCacheKeyRef.current);
        setChatMessages(cachedChat.publicMessages);
        setPrivateChatMessages(cachedChat.privateThreads);
        setUnreadChatCount(0);
        setUnreadPrivateCounts({});
      }
      setPresenterIdentity(typeof issuedPresenterIdentity === "string" ? issuedPresenterIdentity : null);
      setPresenterEpoch(Number.isInteger(issuedPresenterEpoch) ? issuedPresenterEpoch : 0);
      setPresentationActive(Boolean(issuedPresentationVisible));
      setPresentationTitle(typeof issuedPresentationTitle === "string" ? issuedPresentationTitle : null);
      setPresenterToken(typeof issuedPresenterToken === "string" ? issuedPresenterToken : null);
      presenterIdentityRef.current = typeof issuedPresenterIdentity === "string" ? issuedPresenterIdentity : null;
      presenterEpochRef.current = Number.isInteger(issuedPresenterEpoch) ? issuedPresenterEpoch : 0;
      presenterTokenRef.current = typeof issuedPresenterToken === "string" ? issuedPresenterToken : null;
      writePresenterSessionToken(roomCode, typeof issuedPresenterToken === "string" ? issuedPresenterToken : null);
      const isUserHost = tokenIsHost === true;
      const isStealthAdmin = role === "admin" && spectateMode === "invisible";
      setIsHost(isUserHost);

      reportTelemetry({
        level: "info",
        message: "Classroom LiveKit token issued",
        sessionId: roomCode,
        context: { event: "CLASSROOM_TOKEN_ISSUED", roomCode, role, isUserHost }
      }, "classroom-server");

      const lkRoom = new Room({
        adaptiveStream: true,
        dynacast: true
      });
      connectingRoom = lkRoom;
      signal.addEventListener("abort", () => {
        void lkRoom.disconnect().catch(() => {});
      }, { once: true });

      // Handle LiveKit Data Channel Messages (Chat, Reactions, Hand Raise, Controls)
      lkRoom.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: Participant) => {
        try {
          const str = new TextDecoder().decode(payload);
          const msg = JSON.parse(str);
          const senderIsHost = participantIsHost(participant);

          if (msg.type === "CLASSROOM_DELEGATE_ENROLLMENT" && !participant) {
            if (msg.roomCode !== roomCode || typeof msg.enrollmentCode !== "string") return;
            void fetch(`${getClassroomServerUrl()}/rtc/classroom-delegate/activate`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ roomCode, enrollmentCode: msg.enrollmentCode })
            })
              .then(async (response) => {
                if (!response.ok) throw new Error("delegate activation failed");
                return response.json();
              })
              .then(() => {
                setIsDelegatedHost(true);
                const currentSessionId = drawSessionIdRef.current;
                if (drawSocketRef.current && currentSessionId) {
                  drawSocketRef.current.emit("CLASSROOM_WHITEBOARD_POLICY_REFRESH", { sessionId: currentSessionId });
                }
              })
              .catch(() => setConnError("לא ניתן לשמור את הרשאת המנחה."));
            return;
          }

          if (msg.type === "PRESENTATION_STATE" && !participant) {
            const started = msg.action === "started";
            setPresentationActive(started);
            setPresentationTitle(started && typeof msg.title === "string" ? msg.title : null);
            if (typeof msg.presenterIdentity === "string") {
              setPresenterIdentity(msg.presenterIdentity);
              presenterIdentityRef.current = msg.presenterIdentity;
            }
            if (Number.isInteger(msg.presenterEpoch)) {
              setPresenterEpoch(msg.presenterEpoch);
              presenterEpochRef.current = msg.presenterEpoch;
            }
            return;
          }

          if (msg.type === "PRESENTATION_VISIBILITY" && !participant) {
            setPresentationActive(msg.visible === true);
            if (typeof msg.presenterIdentity === "string") {
              setPresenterIdentity(msg.presenterIdentity);
              presenterIdentityRef.current = msg.presenterIdentity;
            }
            if (Number.isInteger(msg.presenterEpoch)) {
              setPresenterEpoch(msg.presenterEpoch);
              presenterEpochRef.current = msg.presenterEpoch;
            }
            return;
          }

          if (msg.type === "PRESENTER_ASSIGNED" && !participant) {
            const nextPresenterIdentity = typeof msg.presenterIdentity === "string" ? msg.presenterIdentity : null;
            setPresenterIdentity(nextPresenterIdentity);
            presenterIdentityRef.current = nextPresenterIdentity;
            if (Number.isInteger(msg.presenterEpoch)) {
              setPresenterEpoch(msg.presenterEpoch);
              presenterEpochRef.current = msg.presenterEpoch;
            }
            setPresentationActive(msg.visible === true);
            if (msg.presenterIdentity !== lkRoom.localParticipant.identity) {
              setPresenterToken(null);
              presenterTokenRef.current = null;
              writePresenterSessionToken(roomCode, null);
            }
            return;
          }

          if (msg.type === "PRESENTER_CAPABILITY" && !participant) {
            if (msg.presenterIdentity !== lkRoom.localParticipant.identity || typeof msg.presenterToken !== "string") return;
            setPresenterIdentity(msg.presenterIdentity);
            setPresenterEpoch(Number(msg.presenterEpoch) || 0);
            setPresenterToken(msg.presenterToken);
            presenterIdentityRef.current = msg.presenterIdentity;
            presenterEpochRef.current = Number(msg.presenterEpoch) || 0;
            presenterTokenRef.current = msg.presenterToken;
            writePresenterSessionToken(roomCode, msg.presenterToken);
            return;
          }

          if (msg.type === "CLASSROOM_ENDED" && !participant) {
            classroomEndedByHostRef.current = true;
            return;
          }

          if (msg.type === "WHITEBOARD_PERMISSION_CHANGED" && !participant) {
            if (typeof msg.targetIdentity !== "string" || typeof msg.allowed !== "boolean") return;
            setParticipants((current) => current.map((entry) =>
              entry.identity === msg.targetIdentity ? { ...entry, canDrawWhiteboard: msg.allowed } : entry
            ));
            if (lkRoom.localParticipant.identity === msg.targetIdentity) {
              setClassroomNotice({
                text: msg.allowed ? "המורה אישר/ה לך לצייר בלוח." : "הרשאת הציור שלך הוסרה.",
                type: msg.allowed ? "success" : "warn"
              });
            }
            return;
          }

          if (HOST_CONTROL_MESSAGE_TYPES.has(msg.type) && !senderIsHost) {
            return;
          }

          if (msg.type === "CHAT") {
            if (!validChatText(msg.text)) return;
            if (!showChatRef.current) setUnreadChatCount((current) => current + 1);
            appendPublicChatMessage({
              id: typeof msg.messageId === "string" && msg.messageId.length <= 128 ? msg.messageId : crypto.randomUUID(),
              senderName: participant?.name || participant?.identity || "משתתף",
              text: msg.text.trim(),
              timestamp: Number.isFinite(msg.timestamp) ? Number(msg.timestamp) : Date.now(),
              isHost: senderIsHost
            });
          } else if (msg.type === "PRIVATE_CHAT") {
            if (isStealthAdmin || !participant || !validChatText(msg.text)) return;
            const localIsHost = participantIsHost(lkRoom.localParticipant) || Boolean(tokenIsHost);
            if ((localIsHost && senderIsHost) || (!localIsHost && !senderIsHost)) return;
            const senderKey = classroomParticipantKey(participant);
            if (!senderKey) return;
            appendPrivateChatMessage(senderKey, {
              id: typeof msg.messageId === "string" && msg.messageId.length <= 128 ? msg.messageId : crypto.randomUUID(),
              senderName: participant.name || participant.identity,
              text: msg.text.trim(),
              timestamp: Number.isFinite(msg.timestamp) ? Number(msg.timestamp) : Date.now(),
              isHost: senderIsHost
            });
            if (
              !showChatRef.current ||
              chatTabRef.current !== "private" ||
              selectedPrivateThreadRef.current !== senderKey
            ) {
              setUnreadPrivateCounts((current) => ({
                ...current,
                [senderKey]: (current[senderKey] ?? 0) + 1
              }));
            }
          } else if (msg.type === "REACTION") {
            setRecentReaction({ emoji: msg.emoji, name: participant?.name || participant?.identity || "משתתף" });
            setTimeout(() => setRecentReaction(null), 3000);
          } else if (msg.type === "HAND_STATE_REQUEST" || msg.type === "HAND_RAISE") {
            if (isStealthAdmin && msg.type === "HAND_STATE_REQUEST") return;
            const changed = receiveClassroomHandMessage(
              handStateRef.current, msg, participant?.identity, lkRoom.localParticipant.identity,
              (message, destination) => {
                void sendHandMessage(lkRoom, message, destination)
                  .catch((error) => reportHandFailure(error, "sync-response"));
              }
            );
            if (changed) updateParticipantList(lkRoom);
          } else if (msg.type === "TOGGLE_BOARD") {
            setShowBoard(Boolean(msg.show));
          } else if (msg.type === "STAGE_LAYOUT" && !participant && Number.isFinite(msg.presentationPercent)) {
            setStageSplitPercent(Math.max(30, Math.min(70, Number(msg.presentationPercent))));
          } else if (msg.type === "KICK") {
            if (participant && lkRoom.localParticipant.identity === msg.targetIdentity) {
              setConnError("הוצאת מהכיתה על ידי המורה.");
              void disconnectFromRoom();
            }
          } else if (msg.type === "SET_PARTICIPANT_PERMISSIONS") {
            if (typeof msg.targetIdentity === "string") {
              const current = individualPermissionsRef.current[msg.targetIdentity] ?? { allowMic: true, allowCam: true };
              const next = {
                allowMic: typeof msg.allowMic === "boolean" ? msg.allowMic : current.allowMic,
                allowCam: typeof msg.allowCam === "boolean" ? msg.allowCam : current.allowCam
              };
              const updatedRecord = { ...individualPermissionsRef.current, [msg.targetIdentity]: next };
              individualPermissionsRef.current = updatedRecord;
              setIndividualPermissions(updatedRecord);

              if (lkRoom.localParticipant.identity === msg.targetIdentity && !isStealthAdmin) {
                if (typeof msg.allowMic === "boolean") {
                  setCanUseMic(msg.allowMic);
                  if (!msg.allowMic) {
                    void lkRoom.localParticipant.setMicrophoneEnabled(false).catch(() => {});
                    setMicOn(false);
                    setClassroomNotice({ text: "המיקרופון שלך נחסם על ידי המורה.", type: "warn" });
                  } else {
                    setClassroomNotice({ text: "המורה אישר/ה לך להשתמש במיקרופון.", type: "success" });
                  }
                }
                if (typeof msg.allowCam === "boolean") {
                  setCanUseCam(msg.allowCam);
                  if (!msg.allowCam) {
                    void lkRoom.localParticipant.setCameraEnabled(false).catch(() => {});
                    setCamOn(false);
                    setClassroomNotice({ text: "המצלמה שלך נחסמה על ידי המורה.", type: "warn" });
                  } else {
                    setClassroomNotice({ text: "המורה אישר/ה לך לפתוח מצלמה.", type: "success" });
                  }
                }
              }
              window.queueMicrotask(() => updateParticipantList(lkRoom));
            }
          } else if (msg.type === "SET_ALL_PERMISSIONS") {
            const updatedRecord = { ...individualPermissionsRef.current };
            lkRoom.remoteParticipants.forEach((p) => {
              const current = updatedRecord[p.identity] ?? { allowMic: true, allowCam: true };
              updatedRecord[p.identity] = {
                allowMic: typeof msg.allowMic === "boolean" ? msg.allowMic : current.allowMic,
                allowCam: typeof msg.allowCam === "boolean" ? msg.allowCam : current.allowCam
              };
            });
            const localId = lkRoom.localParticipant.identity;
            const currentLocal = updatedRecord[localId] ?? { allowMic: true, allowCam: true };
            updatedRecord[localId] = {
              allowMic: typeof msg.allowMic === "boolean" ? msg.allowMic : currentLocal.allowMic,
              allowCam: typeof msg.allowCam === "boolean" ? msg.allowCam : currentLocal.allowCam
            };
            individualPermissionsRef.current = updatedRecord;
            setIndividualPermissions(updatedRecord);

            const isLocalHost = participantIsHost(lkRoom.localParticipant) || tokenIsHost || isUserHost;
            if (!isLocalHost && !isStealthAdmin) {
              if (typeof msg.allowMic === "boolean") {
                setCanUseMic(msg.allowMic);
                if (!msg.allowMic) {
                  void lkRoom.localParticipant.setMicrophoneEnabled(false).catch(() => {});
                  setMicOn(false);
                  setClassroomNotice({ text: "המיקרופונים בכיתה נחסמו על ידי המורה.", type: "warn" });
                } else {
                  setClassroomNotice({ text: "המיקרופונים בכיתה אושרו על ידי המורה.", type: "success" });
                }
              }
              if (typeof msg.allowCam === "boolean") {
                setCanUseCam(msg.allowCam);
                if (!msg.allowCam) {
                  void lkRoom.localParticipant.setCameraEnabled(false).catch(() => {});
                  setCamOn(false);
                  setClassroomNotice({ text: "המצלמות בכיתה נחסמו על ידי המורה.", type: "warn" });
                } else {
                  setClassroomNotice({ text: "המצלמות בכיתה אושרו על ידי המורה.", type: "success" });
                }
              }
            }
            window.queueMicrotask(() => updateParticipantList(lkRoom));
          }
        } catch (e) {
          console.error("Data channel parse error", e);
        }
      });

      lkRoom.on(RoomEvent.ParticipantConnected, (participant) => {
        updateParticipantList(lkRoom);
        if (isStealthAdmin) return;
        // Push as well as answer requests: joining peers may miss the first exchange.
        void sendHandMessage(lkRoom, {
          type: "HAND_RAISE",
          handRaised: handStateRef.current.get(lkRoom.localParticipant.identity) === true
        }, participant.identity).catch((error) => reportHandFailure(error, "join-sync"));
      });
      lkRoom.on(RoomEvent.ParticipantDisconnected, (participant) => {
        handStateRef.current.delete(participant.identity);
        updateParticipantList(lkRoom);
      });
      const reconnect = createRecoveryTracker("classroom_reconnect", { sessionId: roomCode });
      signal.addEventListener("abort", () => reconnect.finish("cancelled"), { once: true });
      observeClassroomConnection(lkRoom, {
        current: () => !signal.aborted && roomRef.current === lkRoom,
        reconnecting: active => {
          if (active) reconnect.begin();
          setRtcReconnecting(active);
        },
        recovered: () => {
          reconnect.finish("recovered");
          classroomRefreshRef.current?.();
          // Republish our own state, then hydrate peers, including anyone who joined while offline.
          const localIdentity = lkRoom.localParticipant.identity;
          for (const identity of handStateRef.current.keys()) {
            if (identity !== localIdentity) handStateRef.current.delete(identity);
          }
          updateParticipantList(lkRoom);
          void sendHandMessage(lkRoom, {
            type: "HAND_RAISE",
            handRaised: handStateRef.current.get(lkRoom.localParticipant.identity) === true
          }).catch((error) => reportHandFailure(error, "reconnect"));
          requestHandStates(lkRoom);
        },
        disconnected: (reason) => {
          reconnect.finish("failed");
          classroomRefreshRef.current?.();
          cancelHandSyncRef.current?.();
          handStateRef.current.clear();
          setIsHandRaised(false);
          lkRoom.removeAllListeners();
          setParticipants([]);
          setActiveSpeakers([]);
          setRoomAccountId(null);
          setRoomRole(null);
          setIsHost(false);
          setIsStealthAdmin(false);
          setClassroomAttendanceKey(null);
          roomRef.current = null;
          setRoom(null);
          setConnState("disconnected");
          setMicOn(false);
          setCamOn(false);
          setIsScreenSharing(false);
          setPresentationActive(false);
          setPresentationTitle(null);
          if (reason !== DisconnectReason.PARTICIPANT_REMOVED && reason !== DisconnectReason.ROOM_DELETED) {
            if (!classroomEndedByHostRef.current && !isEndingClassroomRef.current) {
              setConnError(classroomDisconnectMessage(reason));
            }
            return;
          }
          writePresenterSessionToken(roomCode, null);

          if (!isEndingClassroomRef.current) {
            const classroomEnded =
              classroomEndedByHostRef.current || reason === DisconnectReason.ROOM_DELETED;
            const wasRemoved = !classroomEnded && reason === DisconnectReason.PARTICIPANT_REMOVED;
            setConnError(wasRemoved ? "הוסרת מהכיתה על ידי המורה." : "השיעור הופסק על ידי המורה.");
            navigate("/classroom-ended", {
              replace: true,
              state: wasRemoved ? { reason: "removed", roomCode } : undefined
            });
          }
        }
      });
      lkRoom.on(RoomEvent.TrackPublished, () => updateParticipantList(lkRoom));
      lkRoom.on(RoomEvent.TrackSubscribed, () => updateParticipantList(lkRoom));
      lkRoom.on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (publication.source === Track.Source.ScreenShare) {
          if (publication.trackName === "classroom-presentation-video") {
            setPresentationParticipant((current) => current?.identity === participant.identity ? { ...current, presentationTrack: undefined } : current);
          } else {
            setScreenShareParticipant((current) =>
              current?.identity === participant.identity ? null : current
            );
          }
        }
        window.queueMicrotask(() => updateParticipantList(lkRoom));
      });
      lkRoom.on(RoomEvent.TrackUnsubscribed, (_track, publication, participant) => {
        if (publication.source === Track.Source.ScreenShare) {
          if (publication.trackName === "classroom-presentation-video") {
            setPresentationParticipant((current) => current?.identity === participant.identity ? { ...current, presentationTrack: undefined } : current);
          } else {
            setScreenShareParticipant((current) =>
              current?.identity === participant.identity ? null : current
            );
          }
        }
        window.queueMicrotask(() => updateParticipantList(lkRoom));
      });
      lkRoom.on(RoomEvent.LocalTrackPublished, () => updateParticipantList(lkRoom));
      lkRoom.on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (publication.source === Track.Source.ScreenShare) {
          if (publication.trackName === "classroom-presentation-video") {
            setPresentationParticipant((current) => current?.isMe ? { ...current, presentationTrack: undefined } : current);
          } else {
            setIsScreenSharing(false);
            setScreenShareParticipant((current) => current?.isMe ? null : current);
          }
        }
        window.queueMicrotask(() => updateParticipantList(lkRoom));
      });
      lkRoom.on(RoomEvent.TrackMuted, () => updateParticipantList(lkRoom));
      lkRoom.on(RoomEvent.TrackUnmuted, () => updateParticipantList(lkRoom));
      lkRoom.on(RoomEvent.ParticipantMetadataChanged, (_previousMetadata, participant) => {
        if (participant.identity === lkRoom.localParticipant.identity) {
          setIsHost(participantIsHost(participant));
        }
        updateParticipantList(lkRoom);
      });
      lkRoom.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        setActiveSpeakers(speakers.map((s) => s.identity));
      });

      // Connect to LiveKit room with timeout safety to prevent hanging on WebRTC PC connection errors
      let connectTimeout: number | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          connectTimeout = window.setTimeout(() => reject(new Error("לא ניתן להתחבר לחדר הווידאו בזמן. בדקו את החיבור ונסו שוב.")), 10000);
        });
        await Promise.race([lkRoom.connect(serverUrl, token), timeout]);
      } finally {
        window.clearTimeout(connectTimeout);
      }
      if (signal.aborted || classroomEndedByHostRef.current) return;
      reconnectRef.current = reconnect;
      roomRef.current = lkRoom;
      rejoinMediaPreferences.current = null;
      setRoom(lkRoom);
      setRoomAccountId(userId ?? null);
      setRoomRole(role);
      setIsStealthAdmin(isStealthAdmin);
      setConnState("connected");
      if (!user && !savedGuestName) {
        rememberClassroomGuestName(resolvedDisplayName);
        setRememberedGuestName(resolvedDisplayName);
      }
      requestHandStates(lkRoom);
      reportTelemetry(
        {
          level: "info",
          message: "Classroom LiveKit room connected successfully",
          sessionId: roomCode,
          context: {
            appArea: "classroom",
            event: "CLASSROOM_RTC_CONNECTED",
            roomCode,
            isUserHost
          }
        },
        "classroom-server"
      );

      // ADMIN STEALTH MODE vs Normal participant
      if (isStealthAdmin) {
        setMicOn(false);
        setCamOn(false);
        void lkRoom.localParticipant.setMicrophoneEnabled(false).catch(() => {});
        void lkRoom.localParticipant.setCameraEnabled(false).catch(() => {});
      } else {
        // Normal participant: Try enabling mic and cam safely in background so errors NEVER block entry!
        setTimeout(async () => {
          if (roomRef.current !== lkRoom) return;
          if (mediaPreferences?.microphone !== false && canPublishMicrophone) {
            try {
              await lkRoom.localParticipant.setMicrophoneEnabled(true);
              if (roomRef.current === lkRoom) setMicOn(true);
            } catch (mErr) {
              console.warn("Could not start microphone source", mErr);
              if (roomRef.current === lkRoom) setMicOn(false);
            }
          } else {
            setMicOn(false);
          }

          if (roomRef.current !== lkRoom) return;
          if (mediaPreferences?.camera !== false && canPublishCamera) {
            try {
              await lkRoom.localParticipant.setCameraEnabled(true);
              if (roomRef.current === lkRoom) setCamOn(true);
            } catch (cErr) {
              console.warn("Could not start video source", cErr);
              if (roomRef.current === lkRoom) setCamOn(false);
            }
          } else {
            setCamOn(false);
          }
          if (roomRef.current === lkRoom) updateParticipantList(lkRoom);
        }, 50);
      }

      updateParticipantList(lkRoom);

    } catch (err: any) {
      if (signal.aborted) return;
      console.error(err);
      reportTelemetry(
        {
          level: "error",
          message: "Classroom LiveKit room connection error",
          sessionId: roomCode,
          context: {
            appArea: "classroom",
            event: "CLASSROOM_RTC_CONNECT_ERROR",
            roomCode,
            error: err.message || String(err)
          },
          stack: err.stack
        },
        "classroom-server"
      );

      setConnError(err instanceof Error ? err.message : "לא ניתן להתחבר לשיעור. נסו שוב.");
      if (!roomRef.current) setConnState("disconnected");
    } finally {
      if (connectingRoom && roomRef.current !== connectingRoom) {
        connectingRoom.removeAllListeners();
        void connectingRoom.disconnect().catch(() => {});
      }
      if (connectionRequestRef.current === controller) {
        connectionRequestRef.current = null;
        setRejoiningWithAccount(false);
      }
    }
  };

  const disconnectFromRoom = async (switchingAccount = false) => {
    const currentRoom = roomRef.current;
    if (!currentRoom) return false;
    cancelHandSyncRef.current?.();
    handStateRef.current.clear();
    setIsHandRaised(false);
    if (currentRoom.localParticipant.identity === presenterIdentityRef.current && presenterTokenRef.current) {
      await classroomRequest("/rtc/classroom-presenter-leave", {
        roomCode,
        presenterEpoch: presenterEpochRef.current,
        presenterToken: presenterTokenRef.current
      }).catch(() => null);
    }
    if (roomRef.current !== currentRoom) return false;
    clearCachedClassroomChats();
    reconnectRef.current?.finish("cancelled");
    roomRef.current = null;
    setRoom(null);
    setConnState(switchingAccount ? "connecting" : "disconnected");
    setRoomAccountId(null);
    setRoomRole(null);
    setIsHost(false);
    setIsStealthAdmin(false);
    setParticipants([]);
    setActiveSpeakers([]);
    setMicOn(false);
    setCamOn(false);
    setIsScreenSharing(false);
    setPresentationActive(false);
    setPresentationTitle(null);
    setClassroomAttendanceKey(null);
    currentRoom.removeAllListeners();
    await currentRoom.disconnect().catch(() => {});
    return true;
  };

  const leaveClassroom = async () => {
    await disconnectFromRoom();

    if (canManageClassroom) {
      navigate(roomRole === "admin" ? "/admin" : "/teacher");
      return;
    }

    navigate("/classroom-ended", {
      replace: true,
      state: { reason: "left", roomCode }
    });
  };

  const classroomRequest = useCallback(async (path: string, body: Record<string, unknown>) => {
    const { data } = await supabase.auth.getSession();
    const response = await fetch(`${getClassroomServerUrl()}${path}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(data.session?.access_token ? { Authorization: `Bearer ${data.session.access_token}` } : {})
      },
      body: JSON.stringify(body)
    });
    if ([401, 403, 404, 409].includes(response.status)) classroomRefreshRef.current?.();
    return response;
  }, []);

  const handleLocalPresentationChange = useCallback((snapshot: {
    ready: boolean;
    hasMedia: boolean;
    title: string | null;
  }) => {
    setLocalPresentationLibraryReady(snapshot.ready);
    setLocalPresentationLoaded(snapshot.hasMedia);
    if (snapshot.hasMedia && room?.localParticipant.identity === presenterIdentity) {
      setPresentationTitle(snapshot.title);
    }
  }, [presenterIdentity, room]);

  const requestMediaHidden = useCallback(() => {
    if (!presentationActive) return;
    void classroomRequest("/rtc/classroom-presentation-visibility", { roomCode, visible: false });
  }, [classroomRequest, presentationActive, roomCode]);

  useEffect(() => {
    const identity = room?.localParticipant.identity;
    if (!identity || identity !== presenterIdentity || !presenterToken || !localPresentationLibraryReady) return;
    void classroomRequest("/rtc/classroom-presenter-ready", {
      roomCode,
      presenterEpoch,
      presenterToken,
      hasMedia: localPresentationLoaded
    }).catch(() => {});
  }, [classroomRequest, localPresentationLibraryReady, localPresentationLoaded, presentationActive, presenterEpoch, presenterIdentity, presenterToken, room, roomCode]);

  useEffect(() => {
    if (!isHost || !room || !presenterIdentity) return;
    if (room.localParticipant.identity === presenterIdentity || participants.some((participant) => participant.identity === presenterIdentity)) return;
    const expectedIdentity = presenterIdentity;
    const expectedEpoch = presenterEpoch;
    const timer = window.setTimeout(() => {
      void classroomRequest("/rtc/classroom-presenter-elect", {
        roomCode,
        expectedPresenterIdentity: expectedIdentity,
        expectedPresenterEpoch: expectedEpoch
      }).catch(() => {});
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [classroomRequest, isHost, participants, presenterEpoch, presenterIdentity, room, roomCode]);

  // Broadcast Whiteboard Deltas via Socket.io to under-the-hood drawgame room
  const handleLocalBoardDelta = useCallback(
    (delta: any) => {
      if (drawSocketRef.current && drawSessionId) {
        drawSocketRef.current.emit("LIVE_DELTA", {
          sessionId: drawSessionId,
          delta
        });
      }
    },
    [drawSessionId]
  );

  const acknowledgeBoardSync = useCallback((syncToken: string) => {
    if (!drawSocketRef.current || !drawSessionId) return;
    drawSocketRef.current.emit("DRAWING_SYNC_ACK", {
      sessionId: drawSessionId,
      syncToken
    });
  }, [drawSessionId]);

  // Clearing is a host-authorized canonical drawing operation.
  const clearBoard = useCallback(() => new Promise<boolean>((resolve) => {
    if (!drawSocketRef.current || !drawSessionId || !isHost) {
      resolve(false);
      return;
    }
    drawSocketRef.current.emit(
      "INTENT_GAME",
      { sessionId: drawSessionId, intent: { type: "CLEAR_CANVAS" } },
      (ack: { ok?: boolean; error?: { message?: string } }) => {
        if (!ack?.ok) setConnError(ack?.error?.message ?? "ניקוי הלוח נכשל");
        resolve(ack?.ok === true);
      }
    );
  }), [drawSessionId, isHost]);

  const drawingPlayers = useMemo(() => participants.map((participant) => ({
    userId: participant.identity,
    displayName: participant.name
  })), [participants]);

  const drawingMode = useMemo(() => ({
    kind: "canonical" as const,
    defaultTextAlign: "right" as const,
    initialSync: boardInitialYjsUpdate && boardInitialYjsSyncToken
      ? { update: boardInitialYjsUpdate, token: boardInitialYjsSyncToken }
      : null,
    initialViewport: boardInitialViewport,
    viewportRole: classroomDrawingViewportRole({
      isHost,
      canUseWhiteboard,
      localIdentity: room?.localParticipant.identity,
      presenterIdentity
    }),
    canClear: isHost,
    sendDelta: handleLocalBoardDelta,
    acknowledgeSync: acknowledgeBoardSync,
    subscribe: subscribeLiveDeltas,
    clear: clearBoard
  }), [
    acknowledgeBoardSync,
    boardInitialViewport,
    boardInitialYjsSyncToken,
    boardInitialYjsUpdate,
    clearBoard,
    handleLocalBoardDelta,
    isHost,
    canUseWhiteboard,
    presenterIdentity,
    room,
    subscribeLiveDeltas
  ]);

  // Toggle Microphone
  const toggleMic = async () => {
    if (!room || isStealthAdmin) return;
    if (!isHost && !canUseMic) {
      setConnError("המיקרופון חסום כעת על ידי המורה.");
      return;
    }
    const nextState = !micOn;
    try {
      await room.localParticipant.setMicrophoneEnabled(nextState);
      setMicOn(nextState);
      updateParticipantList(room);
    } catch (err) {
      console.warn("Could not toggle microphone", err);
      setMicOn(room.localParticipant.isMicrophoneEnabled);
      updateParticipantList(room);
    }
  };

  // Toggle Camera
  const toggleCam = async () => {
    if (!room || isStealthAdmin) return;
    if (!isHost && !canUseCam) {
      setConnError("המצלמה חסומה כעת על ידי המורה.");
      return;
    }
    const nextState = !camOn;
    try {
      await room.localParticipant.setCameraEnabled(nextState);
      setCamOn(nextState);
      updateParticipantList(room);
    } catch (err) {
      console.warn("Could not toggle camera", err);
      setCamOn(room.localParticipant.isCameraEnabled);
      updateParticipantList(room);
    }
  };

  // Toggle Screen Sharing
  const toggleScreenShare = async () => {
    if (!room || isStealthAdmin) return;
    if (presentationActive && !isScreenSharing) {
      setConnError("יש לעצור את מצגת המדיה לפני התחלת שיתוף מסך.");
      return;
    }
    const canShare = room.localParticipant.identity === presenterIdentity && Boolean(presenterToken);
    if (!canShare && !isScreenSharing) {
      setConnError("שיתוף מסך זמין רק למגיש/ה הנוכחי/ת.");
      return;
    }
    try {
      const nextState = !isScreenSharing;
      await room.localParticipant.setScreenShareEnabled(nextState);
      setIsScreenSharing(nextState);
      updateParticipantList(room);
    } catch (err) {
      console.error("Screen share toggle failed", err);
      setConnError("לא ניתן להתחיל שיתוף מסך. בדוק את הרשאות הדפדפן ונסה שוב.");
    }
  };

  // Keep hand state independent of media and protected participant metadata.
  const toggleHandRaise = async () => {
    if (!room || isStealthAdmin || handSendPendingRef.current || connState !== "connected") return;
    const currentRoom = room;
    const identity = room.localParticipant.identity;
    const next = handStateRef.current.get(identity) !== true;
    handSendPendingRef.current = true;
    setHandSendPending(true);
    try {
      await sendHandMessage(room, { type: "HAND_RAISE", handRaised: next });
      if (roomRef.current !== currentRoom) return;
      handStateRef.current.set(identity, next);
      setIsHandRaised(next);
      updateParticipantList(room);
    } catch (error) {
      reportHandFailure(error, "toggle");
      if (roomRef.current === currentRoom) {
        setClassroomNotice({ text: "לא ניתן לעדכן את היד. נסה שוב.", type: "warn" });
      }
    } finally {
      handSendPendingRef.current = false;
      setHandSendPending(false);
    }
  };

  // Send In-Room Chat Message
  const sendChatMessage = async () => {
    const text = chatInput.trim();
    if (!room || !text) return;
    const canChat = isHost || roomSettings.allowStudentChat;
    if (!canChat) {
      setClassroomNotice({ text: "הצ'אט הכיתתי סגור כעת על ידי המורה.", type: "warn" });
      return;
    }
    if (text.length > 1000) {
      setClassroomNotice({ text: "הודעת הצ'אט ארוכה מדי.", type: "warn" });
      return;
    }

    const message: ChatMessage = {
      id: crypto.randomUUID(),
      senderName: room.localParticipant.name || "אני",
      text,
      timestamp: Date.now(),
      isHost
    };
    const payload = JSON.stringify({
      type: "CHAT",
      messageId: message.id,
      text: message.text,
      timestamp: message.timestamp
    });

    try {
      await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
      appendPublicChatMessage(message);
      setChatInput("");
    } catch {
      reportTelemetry({
        level: "warn",
        message: "Classroom public chat delivery failed",
        sessionId: roomCode,
        context: { appArea: "classroom", event: "CLASSROOM_PUBLIC_CHAT_SEND_FAILED", roomCode }
      }, "classroom-server");
      setClassroomNotice({ text: "לא ניתן לשלוח את ההודעה כרגע.", type: "warn" });
    }
  };

  const sendPrivateChatMessage = async () => {
    const text = privateChatInput.trim();
    if (isStealthAdmin || !room || !selectedPrivateRecipient || !text) return;
    if (text.length > 1000) {
      setClassroomNotice({ text: "הודעת הצ'אט ארוכה מדי.", type: "warn" });
      return;
    }
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      senderName: room.localParticipant.name || "אני",
      text,
      timestamp: Date.now(),
      isHost
    };
    try {
      await room.localParticipant.publishData(
        new TextEncoder().encode(JSON.stringify({
          type: "PRIVATE_CHAT",
          messageId: message.id,
          text: message.text,
          timestamp: message.timestamp
        })),
        { reliable: true, topic: "classroom-private-chat", destinationIdentities: [selectedPrivateRecipient.identity] }
      );
      appendPrivateChatMessage(selectedPrivateRecipient.participantKey, message);
      setPrivateChatInput("");
    } catch {
      reportTelemetry({
        level: "warn",
        message: "Classroom private chat delivery failed",
        sessionId: roomCode,
        context: { appArea: "classroom", event: "CLASSROOM_PRIVATE_CHAT_SEND_FAILED", roomCode }
      }, "classroom-server");
      setClassroomNotice({ text: "לא ניתן לשלוח את ההודעה הפרטית כרגע.", type: "warn" });
    }
  };

  // Send Emoji Reaction
  const sendReaction = async (emoji: string) => {
    if (!room || isStealthAdmin) return;
    const payload = JSON.stringify({
      type: "REACTION",
      senderName: room.localParticipant.name || "משתתף",
      emoji
    });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), {
      reliable: false
    });
    setRecentReaction({ emoji, name: "אני" });
    setTimeout(() => setRecentReaction(null), 3000);
  };

  // HOST ACTION: Toggle Board Visibility
  const toggleBoardVisibility = async () => {
    if (!room || !sessionData || !isHost || !(canManageClassroom || isDelegatedHost)) return;
    const next = !showBoard;
    setShowBoard(next);
    setRoomSettings((current) => ({ ...current, whiteboardVisible: next }));
    const response = await classroomRequest("/rtc/classroom-settings", {
      roomCode: sessionData.room_code,
      settings: { whiteboardVisible: next }
    });
    if (!response.ok) {
      setShowBoard(!next);
      setRoomSettings((current) => ({ ...current, whiteboardVisible: !next }));
      setConnError("לא ניתן לעדכן את תצוגת לוח השרטוט.");
      return;
    }
    const payload = JSON.stringify({ type: "TOGGLE_BOARD", show: next });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
  };

  const sendPresentationPageToWhiteboard = useCallback(async (page: Blob, title: string) => {
    if (!showBoard && isHost) {
      await toggleBoardVisibility();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
    return await drawingBoardRef.current?.insertImage(page, title) ?? false;
  }, [isHost, showBoard, toggleBoardVisibility]);

  const toggleMediaBoardVisibility = async () => {
    if (!isHost || !presenterIdentity) return;
    if (!presentationActive && screenShareParticipant) {
      setConnError("יש לעצור את שיתוף המסך לפני הצגת לוח המדיה.");
      return;
    }
    const response = await classroomRequest("/rtc/classroom-presentation-visibility", {
      roomCode,
      visible: !presentationActive
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      setConnError(body.error === "presenter_unavailable" ? "אין כרגע מגיש זמין." : "לא ניתן לשנות את תצוגת לוח המדיה.");
    }
  };

  const transferPresentation = async (targetIdentity: string) => {
    const response = await classroomRequest("/rtc/classroom-presenter-transfer", { roomCode, targetIdentity });
    if (!response.ok) setConnError("לא ניתן להעביר את זכויות ההצגה למשתתף שנבחר.");
  };

  const updateStageSplit = (presentationPercent: number) => {
    const next = Math.max(30, Math.min(70, presentationPercent));
    setStageSplitPercent(next);
  };

  const publishStageSplit = async (presentationPercent: number) => {
    if (!isHost) return;
    const response = await classroomRequest("/rtc/classroom-stage-layout", {
      roomCode,
      presentationPercent: Math.max(30, Math.min(70, presentationPercent))
    });
    if (!response.ok) setConnError("לא ניתן לעדכן את גודל הלוחות אצל המשתתפים.");
  };

  // HOST ACTION: Individual Mic Permission Toggle
  const toggleIndividualMicPermission = useCallback(async (targetIdentity: string, currentAllowed: boolean) => {
    if (!room || !isHost) return;
    const nextAllow = !currentAllowed;
    const current = individualPermissionsRef.current[targetIdentity] ?? { allowMic: true, allowCam: true };
    const updatedRecord = {
      ...individualPermissionsRef.current,
      [targetIdentity]: { ...current, allowMic: nextAllow }
    };
    individualPermissionsRef.current = updatedRecord;
    setIndividualPermissions(updatedRecord);
    setParticipants((prev) =>
      prev.map((p) => (p.identity === targetIdentity ? { ...p, canUseMic: nextAllow } : p))
    );
    const payload = JSON.stringify({
      type: "SET_PARTICIPANT_PERMISSIONS",
      targetIdentity,
      allowMic: nextAllow
    });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
  }, [isHost, room]);

  // HOST ACTION: Individual Cam Permission Toggle
  const toggleIndividualCamPermission = useCallback(async (targetIdentity: string, currentAllowed: boolean) => {
    if (!room || !isHost) return;
    const nextAllow = !currentAllowed;
    const current = individualPermissionsRef.current[targetIdentity] ?? { allowMic: true, allowCam: true };
    const updatedRecord = {
      ...individualPermissionsRef.current,
      [targetIdentity]: { ...current, allowCam: nextAllow }
    };
    individualPermissionsRef.current = updatedRecord;
    setIndividualPermissions(updatedRecord);
    setParticipants((prev) =>
      prev.map((p) => (p.identity === targetIdentity ? { ...p, canUseCam: nextAllow } : p))
    );
    const payload = JSON.stringify({
      type: "SET_PARTICIPANT_PERMISSIONS",
      targetIdentity,
      allowCam: nextAllow
    });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
  }, [isHost, room]);

  const toggleIndividualWhiteboardPermission = async (targetIdentity: string, currentAllowed: boolean) => {
    if (!room || !isHost || !drawSessionId) return;
    const allowed = !currentAllowed;
    const response = await classroomRequest("/rtc/classroom-whiteboard-permission", {
      roomCode,
      targetIdentity,
      allowed
    });
    if (!response.ok) {
      setConnError("לא ניתן לעדכן את הרשאת הלוח למשתתף.");
      return;
    }
    setParticipants((current) => current.map((entry) =>
      entry.identity === targetIdentity ? { ...entry, canDrawWhiteboard: allowed } : entry
    ));
    drawSocketRef.current?.emit("CLASSROOM_WHITEBOARD_POLICY_REFRESH", {
      sessionId: drawSessionId
    });
  };

  // HOST ACTION: Kick Participant
  const kickParticipant = async (blockRejoin: boolean) => {
    if (!room || !isHost || !kickTarget || isKicking) return;
    setIsKicking(true);
    try {
      const response = await classroomRequest("/rtc/classroom-remove-participant", {
        roomCode,
        targetIdentity: kickTarget.identity,
        blockRejoin
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setConnError(body.message || "לא ניתן להוציא את המשתתף.");
        return;
      }
      setKickTarget(null);
      setClassroomNotice({
        type: "success",
        text: blockRejoin
          ? `${kickTarget.name} הוצא/ה מהכיתה ולא יוכל/תוכל להצטרף מחדש.`
          : `${kickTarget.name} הוצא/ה מהכיתה ויכול/ה להצטרף מחדש.`
      });
    } finally {
      setIsKicking(false);
    }
  };

  // HOST ACTION: Grant Host Status
  const grantHostStatus = async (identity: string) => {
    if (!room || !canManageCohosts || cohostGrantPendingIdentity) return;
    if (!window.confirm("להעניק סמכויות מנחה מלאות למשתתף זה?")) return;
    setCohostGrantPendingIdentity(identity);
    try {
      const response = await classroomRequest("/rtc/classroom-promote", { roomCode, targetIdentity: identity });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || typeof body.delegateId !== "string") {
        setConnError(body.message || "לא ניתן להעניק סמכויות מנחה.");
        return;
      }
      setParticipants((current) => current.map((participant) =>
        participant.identity === identity
          ? {
              ...participant,
              isHost: true,
              cohostKind: "delegate",
              delegateId: body.delegateId,
              canUseMic: true,
              canUseCam: true,
              canDrawWhiteboard: true
            }
          : participant
      ));
      setClassroomNotice({
        type: "success",
        text: body.reusedActiveDelegate
          ? "הרשאת המנחה השותף שוחזרה בהצלחה."
          : "הרשאת המנחה השותף הוענקה בהצלחה."
      });
      if (drawSocketRef.current && drawSessionId) {
        drawSocketRef.current.emit("CLASSROOM_WHITEBOARD_POLICY_REFRESH", { sessionId: drawSessionId });
      }
    } catch {
      setConnError("לא ניתן להעניק סמכויות מנחה.");
    } finally {
      setCohostGrantPendingIdentity(null);
    }
  };

  const revokeDelegatedCohost = async (delegateId: string) => {
    if (!canManageCohosts || !window.confirm("להסיר את הרשאות המנחה השותף? המשתתף/ת יישאר/תישאר בכיתה.")) return;
    const response = await classroomRequest("/rtc/classroom-cohost/revoke", { roomCode, delegateId });
    if (!response.ok) {
      setConnError("לא ניתן להסיר את הרשאות המנחה השותף.");
      return;
    }
    if (drawSocketRef.current && drawSessionId) {
      drawSocketRef.current.emit("CLASSROOM_WHITEBOARD_POLICY_REFRESH", { sessionId: drawSessionId });
    }
  };

  // HOST ACTIONS: Class-wide Media Permission Toggles
  const persistClassWideMediaPermission = async (
    key: "allowStudentMic" | "allowStudentCam",
    allow: boolean
  ): Promise<boolean> => {
    try {
      // Use the same persisted settings and LiveKit enforcement as the room
      // settings panel. Notify browsers only after the server confirms it.
      const response = await classroomRequest("/rtc/classroom-settings", {
        roomCode,
        settings: { [key]: allow }
      });
      if (!response.ok) throw new Error(`Classroom media update failed: ${response.status}`);
      setRoomSettings((current) => ({ ...current, [key]: allow }));
      return true;
    } catch (error) {
      setConnError("לא ניתן לאשר את עדכון הרשאות המדיה. נסו שוב.");
      reportCaughtError("Classroom media permissions update failed", error, {
        appArea: "classroom", operation: "media-permissions", setting: key
      });
      return false;
    }
  };

  const setClassWideMicPermission = async (allow: boolean) => {
    if (!room || !isHost) return;
    if (!await persistClassWideMediaPermission("allowStudentMic", allow)) return;
    const updatedRecord: Record<string, { allowMic: boolean; allowCam: boolean }> = { ...individualPermissionsRef.current };
    participants.forEach((p) => {
      if (!p.isHost) {
        const current = updatedRecord[p.identity] ?? { allowMic: true, allowCam: true };
        updatedRecord[p.identity] = { ...current, allowMic: allow };
      }
    });
    individualPermissionsRef.current = updatedRecord;
    setIndividualPermissions(updatedRecord);
    setParticipants((prev) =>
      prev.map((p) => (p.isHost ? p : { ...p, canUseMic: allow }))
    );
    const payload = JSON.stringify({
      type: "SET_ALL_PERMISSIONS",
      allowMic: allow
    });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
  };

  const setClassWideCamPermission = async (allow: boolean) => {
    if (!room || !isHost) return;
    if (!await persistClassWideMediaPermission("allowStudentCam", allow)) return;
    const updatedRecord: Record<string, { allowMic: boolean; allowCam: boolean }> = { ...individualPermissionsRef.current };
    participants.forEach((p) => {
      if (!p.isHost) {
        const current = updatedRecord[p.identity] ?? { allowMic: true, allowCam: true };
        updatedRecord[p.identity] = { ...current, allowCam: allow };
      }
    });
    individualPermissionsRef.current = updatedRecord;
    setIndividualPermissions(updatedRecord);
    setParticipants((prev) =>
      prev.map((p) => (p.isHost ? p : { ...p, canUseCam: allow }))
    );
    const payload = JSON.stringify({
      type: "SET_ALL_PERMISSIONS",
      allowCam: allow
    });
    await room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
  };

  // HOST ACTION: Clear Whiteboard
  const clearWhiteboard = async () => {
    if (!isHost) return;
    if (drawSocketRef.current && drawSessionId) {
      drawSocketRef.current.emit("INTENT_GAME", {
        sessionId: drawSessionId,
        intent: { type: "CLEAR_CANVAS" }
      });
    }
  };

  // HOST ACTION: Toggle Room Setting
  const toggleRoomSetting = async (key: keyof typeof roomSettings) => {
    if (!sessionData || !isHost || !(canManageClassroom || isDelegatedHost)) return;
    const updated = { ...roomSettings, [key]: !roomSettings[key] };
    setRoomSettings(updated);
    const response = await classroomRequest("/rtc/classroom-settings", {
      roomCode: sessionData.room_code,
      settings: { [key]: updated[key] }
    });
    if (!response.ok) {
      setRoomSettings(roomSettings);
      setConnError("לא ניתן לעדכן את הגדרות הכיתה.");
      return;
    }
    if (key === "allowWhiteboardDraw" && drawSocketRef.current && drawSessionId) {
      drawSocketRef.current.emit("CLASSROOM_WHITEBOARD_POLICY_REFRESH", { sessionId: drawSessionId });
    }
  };

  // HOST ACTION: End Class & Destroy Room
  const endClassroomSession = async () => {
    if (!sessionData || !isHost || !canManageClassroom) return;
    if (!window.confirm("לסיים את השיעור ולסגור את החדר לכל המשתתפים?")) return;

    isEndingClassroomRef.current = true;

    const { data } = await supabase.auth.getSession();
    if (!data.session?.access_token) {
      isEndingClassroomRef.current = false;
      setConnError("סיום השיעור זמין רק למשתמש מורשה.");
      return;
    }
    let response: Response;
    try {
      response = await fetch(`${getClassroomServerUrl()}/rtc/classroom-end`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${data.session.access_token}`
        },
        body: JSON.stringify({ roomCode: sessionData.room_code })
      });
    } catch {
      isEndingClassroomRef.current = false;
      setConnError("לא ניתן לסיים את השיעור. בדוק את החיבור ונסה שוב.");
      return;
    }
    if (!response.ok) {
      isEndingClassroomRef.current = false;
      const body = await response.json().catch(() => ({}));
      setConnError(body.message || "לא ניתן לסיים את השיעור.");
      return;
    }

    if (classroomSessionId) await clearClassroomLibrary(classroomSessionId).catch(() => {});
    writePresenterSessionToken(roomCode || sessionData.room_code, null);
    void disconnectFromRoom();
    navigate(isAdmin ? "/admin" : "/teacher");
  };

  // Copy Invite Link
  const copyInviteLink = async () => {
    const url = `${window.location.origin}/classroom/${roomCode}`;
    try {
      await navigator.clipboard.writeText(url);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 2000);
    } catch {
      window.prompt("העתק קישור להזמנה:", url);
    }
  };

  if (loadingSession) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-slate-800 dark:bg-slate-950 dark:text-white">
        <div className="flex flex-col items-center gap-3">
          <div className="size-10 animate-spin rounded-full border-4 border-indigo-500 border-t-transparent" />
          <p className="text-sm font-bold text-slate-600 dark:text-slate-300">טוען נתוני כיתה וירטואלית…</p>
        </div>
      </div>
    );
  }

  if (sessionError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md rounded-2xl border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-6 text-center shadow-2xl backdrop-blur-md">
          <SchoolLogo className="mx-auto mb-4 w-40" />
          <h2 className="flex items-center justify-center gap-2 text-xl font-black text-rose-800 dark:text-rose-200">
            <AlertCircle className="size-5 shrink-0" aria-hidden />
            לא ניתן להתחבר לכיתה
          </h2>
          <p className="mt-2 text-sm text-rose-700/90 dark:text-rose-300/80">{sessionError}</p>
          <button
            className="mt-6 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 font-bold text-white text-xs shadow-sm"
            onClick={() => navigate("/home")}
          >
            חזרה ללוח המשחקים
          </button>
        </div>
      </div>
    );
  }

  const localIsPresenter = room?.localParticipant.identity === presenterIdentity;
  const hasPresentationPane = screenShareParticipant != null || presentationActive;
  const isMainContentActive = hasPresentationPane || showBoard;
  const beginStageResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isHost || !showBoard) return;
    const stage = event.currentTarget.parentElement;
    if (!stage) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const updateFromPointer = (clientX: number) => {
      const rect = stage.getBoundingClientRect();
      // The classroom uses RTL layout, so the presentation starts at the right edge.
      updateStageSplit(Math.round(((rect.right - clientX) / rect.width) * 100));
    };
    const onMove = (moveEvent: PointerEvent) => updateFromPointer(moveEvent.clientX);
    const onUp = (upEvent: PointerEvent) => {
      updateFromPointer(upEvent.clientX);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      const rect = stage.getBoundingClientRect();
      void publishStageSplit(Math.round(((rect.right - upEvent.clientX) / rect.width) * 100));
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp, { once: true });
  };

  const cameraStageWidth = cameraStageSize.width || viewportSize.width;
  const cameraStageHeight = cameraStageSize.height || viewportSize.height;
  const showSignIn = !authLoading && !user;
  const canStartJoining = !authLoading && !checkingSpectator && connState === "disconnected";
  const classroomTitle = sessionData?.title || "כיתה וירטואלית";
  const panelsStacked = viewportSize.width < 768;
  const panelAxis = panelsStacked ? "height" : "width";
  const openPanelCount = Number(showParticipants) + Number(showChat);
  const panelSpace = panelsStacked
    ? (classroomLayoutHeight || viewportSize.height) * 0.7
    : viewportSize.width - 300;
  const maxPanelSize = Math.min(480, Math.floor(panelSpace / Math.max(1, openPanelCount)));
  const minPanelSize = Math.min(maxPanelSize, panelsStacked ? 170 : 224);
  const clampPanelSize = (size: number) => Math.min(maxPanelSize, Math.max(minPanelSize, size));

  return (
    <div className="h-screen supports-[height:100dvh]:h-dvh bg-slate-100 text-slate-800 dark:bg-slate-950 dark:text-slate-100 flex flex-col font-sans overflow-hidden" dir="rtl">
      <style>{`
        #feedback-trigger-btn,
        button#feedback-trigger-btn {
          display: none !important;
        }
      `}</style>
      
      {/* HEADER BAR */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800/80 bg-white/90 dark:bg-slate-900/60 px-3 py-2.5 sm:px-4 backdrop-blur-md shrink-0 shadow-sm">
        <div className="flex min-w-0 items-center gap-3">
          {connState === "connected" ? (
            <SchoolLogo className="w-[4.5rem] sm:w-24" />
          ) : (
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-600 shadow-sm dark:border-indigo-500/30 dark:bg-indigo-600/20 dark:text-indigo-400">
              <Radio className="size-4 animate-pulse" aria-hidden />
            </div>
          )}
          <div className="min-w-0">
            <h1 className="flex max-w-[15rem] items-center gap-2 text-base font-black text-slate-900 dark:text-white sm:max-w-[24rem]">
              <span className="truncate">{classroomTitle}</span>
              {isHost && (
                <span className="shrink-0 rounded-md bg-amber-100 dark:bg-amber-500/20 border border-amber-300 dark:border-amber-500/30 px-2 py-0.5 text-xs font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1">
                  <Crown className="size-3" /> מנחה
                </span>
              )}
              {isStealthAdmin && (
                <span className="shrink-0 rounded-md bg-indigo-100 dark:bg-indigo-500/20 border border-indigo-300 dark:border-indigo-500/30 px-2 py-0.5 text-xs font-bold text-indigo-800 dark:text-indigo-300">
                  🕵️ צופה בסתר
                </span>
              )}
            </h1>
            <p className="truncate text-xs font-semibold text-slate-500 dark:text-slate-400">
              מנחה: {sessionData?.teacher_name}
            </p>
          </div>
        </div>

        {rtcReconnecting && connState === "connected" && (
          <span role="status" className="text-sm font-bold text-amber-700 dark:text-amber-300">
            החיבור נקטע, מתחברים מחדש…
          </span>
        )}
        {recentReaction && (
          <div className="flex items-center gap-2 rounded-xl border border-indigo-300 dark:border-indigo-500/30 bg-indigo-50 dark:bg-indigo-500/10 px-3 py-1 text-xs font-bold text-indigo-800 dark:text-indigo-300 animate-bounce shadow-sm">
            <Sparkles className="size-3.5 text-indigo-500 dark:text-indigo-400" />
            <span>{recentReaction.name}: {recentReaction.emoji}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {/* HOST BOARD VISIBILITY TOGGLE BUTTON */}
          {isHost && connState === "connected" && (
            <button
              onClick={toggleBoardVisibility}
              className={cn(
                "rounded-xl border px-3 py-1.5 font-bold text-xs flex items-center gap-1.5 transition duration-200 shadow-sm",
                showBoard
                  ? "bg-indigo-600/90 border-indigo-500 text-white"
                  : "border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/50 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-400"
              )}
            >
              {showBoard ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              {showBoard ? "הסתר לוח שרטוט" : "הצג לוח שרטוט ✏️"}
            </button>
          )}

          {isHost && connState === "connected" && presenterIdentity && (
            <button
              onClick={() => void toggleMediaBoardVisibility()}
              disabled={!presentationActive && Boolean(screenShareParticipant)}
              className={cn(
                "rounded-xl border px-3 py-1.5 font-bold text-xs flex items-center gap-1.5 transition duration-200 shadow-sm",
                presentationActive
                  ? "bg-fuchsia-600/90 border-fuchsia-500 text-white"
                  : "border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/50 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
              )}
            >
              {presentationActive ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              {presentationActive ? "הסתר לוח מדיה" : "הצג לוח מדיה"}
            </button>
          )}

          {localIsPresenter && connState === "connected" && !isScreenSharing && (
            <button
              onClick={() => presentationPublisherRef.current?.openMaterialPicker()}
              disabled={mediaUploadStatus?.state === "preparing"}
              className="rounded-xl border border-fuchsia-300 dark:border-fuchsia-500/50 bg-fuchsia-50 dark:bg-fuchsia-500/10 px-3 py-1.5 text-xs font-bold text-fuchsia-800 dark:text-fuchsia-100 transition hover:bg-fuchsia-100 dark:hover:bg-fuchsia-500/20 flex items-center gap-1.5 disabled:cursor-wait disabled:opacity-60 shadow-sm"
              title="הוספת קובץ לספריית חומרי המדיה המקומית"
            >
              <Upload className="size-3.5" /> הוסף חומרים ללוח המדיה
            </button>
          )}

          {isHost && hasPresentationPane && showBoard && (
            <label className="hidden items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/60 px-3 py-1.5 text-xs font-bold text-slate-700 dark:text-slate-200 lg:flex shadow-sm">
              גודל מצגת
              <input
                type="range"
                min="30"
                max="70"
                value={stageSplitPercent}
                onChange={(event) => updateStageSplit(Number(event.target.value))}
                onPointerUp={(event) => void publishStageSplit(Number((event.target as HTMLInputElement).value))}
                onKeyUp={(event) => void publishStageSplit(Number((event.target as HTMLInputElement).value))}
                className="w-24 accent-fuchsia-500"
                aria-label="גודל המצגת ביחס ללוח"
              />
            </label>
          )}

          {/* FOCUS MODE TOGGLE BUTTON */}
          {connState === "connected" && isMainContentActive && (
            <button
              onClick={() => setFocusMode(!focusMode)}
              className={cn(
                "rounded-xl border px-3 py-1.5 font-bold text-xs flex items-center gap-1.5 transition duration-200 shadow-sm",
                focusMode
                  ? "bg-indigo-600 border-indigo-500 text-white"
                  : "border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/50 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300"
              )}
            >
              {focusMode ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              {focusMode ? "מצב רגיל" : "מצב פוקוס 🔍"}
            </button>
          )}

          {isHost && (
            <button
              onClick={copyInviteLink}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/50 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-bold text-xs px-3 py-1.5 flex items-center gap-1.5 shadow-sm"
            >
              {inviteCopied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
              {inviteCopied ? "קישור הועתק!" : "העתק קישור להזמנה"}
            </button>
          )}

          <ThemeToggle />

          {(showSignIn || canRejoinWithAccount) && (
            <button
              type="button"
              onClick={() => setShowAccountDialog(true)}
              disabled={connState === "connecting" || rejoiningWithAccount}
              aria-haspopup="dialog"
              className="flex min-h-10 items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 text-xs font-bold text-indigo-700 transition-colors hover:bg-indigo-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50 dark:border-indigo-400/25 dark:bg-indigo-400/10 dark:text-indigo-200 dark:hover:bg-indigo-400/20"
            >
              <LogIn className="size-3.5" aria-hidden />
              {rejoiningWithAccount ? "מצטרפים מחדש…" : canRejoinWithAccount ? "הצטרפות עם החשבון" : "התחברות עם חשבון"}
            </button>
          )}

          {connState === "connected" && (
            <button
              onClick={() => void leaveClassroom()}
              disabled={rejoiningWithAccount}
              className="rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs px-3 py-1.5 flex items-center gap-1.5 shadow-sm disabled:opacity-50"
            >
              <LogOut className="size-3.5" />
              יציאה מהכיתה
            </button>
          )}
        </div>
      </header>

      {showAccountDialog && (showSignIn || canRejoinWithAccount) && (
        <ClassroomSignInDialog
          classroomTitle={classroomTitle}
          rememberedUsername={rememberedAccount?.username ?? ""}
          accountName={canRejoinWithAccount ? resolvedDisplayName : null}
          rejoinDisabled={checkingSpectator}
          onClose={closeAccountDialog}
          onRejoin={() => {
            closeAccountDialog();
            void connectToRoom(true);
          }}
        />
      )}

      {connState === "connected" && connError && (
        <div className="fixed left-4 top-20 z-50 flex max-w-md items-center gap-2 rounded-xl border border-rose-300 dark:border-rose-500/40 bg-white/95 dark:bg-slate-950/95 px-3 py-2 text-xs font-bold text-rose-700 dark:text-rose-200 shadow-xl backdrop-blur-md" role="alert">
          <AlertCircle className="size-4 shrink-0 text-rose-500 dark:text-rose-400" />
          <p>{connError}</p>
          <button onClick={() => setConnError(null)} className="mr-1 rounded px-1 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-500/20" aria-label="סגור הודעת שגיאה">×</button>
        </div>
      )}

      {connState === "connected" && classroomNotice && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            "fixed left-4 z-50 flex max-w-md items-center gap-2 rounded-xl border bg-white/95 dark:bg-slate-950/95 px-3.5 py-2.5 text-xs font-bold shadow-xl transition-all backdrop-blur-md",
            connError ? "top-32" : "top-20",
            classroomNotice.type === "warn"
              ? "border-amber-300 dark:border-amber-500/50 text-amber-800 dark:text-amber-200"
              : classroomNotice.type === "success"
              ? "border-emerald-300 dark:border-emerald-500/50 text-emerald-800 dark:text-emerald-200"
              : "border-indigo-300 dark:border-indigo-500/50 text-indigo-800 dark:text-indigo-200"
          )}
        >
          {classroomNotice.type === "warn" ? (
            <AlertCircle className="size-4 shrink-0 text-amber-500 dark:text-amber-400" />
          ) : classroomNotice.type === "success" ? (
            <Check className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Sparkles className="size-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
          )}
          <p>{classroomNotice.text}</p>
          <button onClick={() => setClassroomNotice(null)} className="mr-1 rounded px-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="סגור הודעה">×</button>
        </div>
      )}

      {connState === "connected" && mediaUploadStatus && (
        <div
          role={mediaUploadStatus.state === "error" ? "alert" : "status"}
          aria-live="polite"
          className={cn(
            "fixed left-4 z-50 flex max-w-md items-center gap-2 rounded-xl border bg-white/95 dark:bg-slate-950/95 px-3 py-2 text-xs font-bold shadow-xl transition-all backdrop-blur-md",
            connError ? "top-32" : "top-20",
            mediaUploadStatus.state === "error"
              ? "border-rose-300 dark:border-rose-500/40 text-rose-800 dark:text-rose-200"
              : mediaUploadStatus.state === "success"
                ? "border-emerald-300 dark:border-emerald-500/40 text-emerald-800 dark:text-emerald-200"
                : "border-fuchsia-300 dark:border-fuchsia-500/40 text-fuchsia-800 dark:text-fuchsia-100"
          )}
        >
          {mediaUploadStatus.state === "error" ? <AlertCircle className="size-4 shrink-0 text-rose-500 dark:text-rose-400" /> : mediaUploadStatus.state === "success" ? <Check className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" /> : <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" />}
          <p>{mediaUploadStatus.message}</p>
          <button onClick={() => setMediaUploadStatus(null)} className="mr-1 rounded px-1 hover:bg-slate-100 dark:hover:bg-white/10" aria-label="סגור הודעת העלאה">×</button>
        </div>
      )}

      {/* DISCONNECTED ENTRY / GUEST FORM */}
      {connState !== "connected" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-6">
          <div className="m-auto w-full max-w-md shrink-0 rounded-3xl border border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/80 p-5 shadow-xl backdrop-blur-xl sm:p-8">
            <div className="mb-5 text-center">
              <SchoolLogo className="mx-auto mb-3 w-40 sm:w-48" />
              <h2 className="text-xl font-black text-slate-900 dark:text-white">הצטרפות לכיתה הווירטואלית</h2>
            </div>

            {connError && (
              <div role="alert" className="mb-4 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs font-bold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                <AlertCircle className="size-4 shrink-0 text-rose-500 dark:text-rose-400" />
                <p>{connError}</p>
              </div>
            )}

            <form
              onSubmit={(event) => {
                event.preventDefault();
                void connectToRoom();
              }}
              className="space-y-4"
            >
              {showSignIn && !savedGuestName && (
                <label className="flex flex-col gap-2 text-sm font-bold text-slate-700 dark:text-slate-200">
                  שם לתצוגה בכיתה
                  <input
                    type="text"
                    autoComplete="name"
                    dir="auto"
                    required
                    maxLength={80}
                    disabled={!canStartJoining}
                    placeholder="שם מלא"
                    value={guestNameDraft}
                    onChange={(event) => setGuestNameDraft(event.target.value)}
                    className="min-h-11 w-full rounded-xl border border-slate-300 bg-slate-50 px-4 py-2.5 text-base text-slate-900 outline-none placeholder:text-right focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/25 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                </label>
              )}

              <button
                ref={joinButtonRef}
                type="submit"
                disabled={!canStartJoining || !resolvedDisplayName}
                className="min-h-11 w-full rounded-xl bg-indigo-600 px-4 py-3 text-sm font-black text-white shadow-sm transition-colors hover:bg-indigo-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50"
              >
                {connState === "connecting" ? "מתחברים לכיתה…" : user ? "הצטרפות לכיתה" : "הצטרפות כאורח"}
              </button>
            </form>

            {showSignIn && (
              <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setShowAccountDialog(true)}
                  disabled={!canStartJoining}
                  aria-haspopup="dialog"
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-bold text-indigo-700 transition-colors hover:border-indigo-300 hover:bg-indigo-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50 dark:border-slate-700 dark:text-indigo-200 dark:hover:border-indigo-400/50 dark:hover:bg-indigo-400/10"
                >
                  <LogIn className="size-4" aria-hidden /> התחברות עם חשבון
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* CONNECTED CLASSROOM MAIN VIEW */}
      {connState === "connected" && (
        <div ref={classroomLayoutRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row">
          
          {/* MAIN CLASSROOM WORKSPACE */}
          <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden bg-slate-50/70 dark:bg-slate-950/90 p-3 gap-3 md:order-last">
            
            {/* DYNAMIC CAMERAS CONTAINER & MAIN CONTENT */}
            <div ref={cameraStageRef} className={cn("flex-1 min-h-0 min-w-0 flex gap-3 overflow-hidden", focusMode && isMainContentActive ? "flex-row" : "flex-col")}>

              <ClassroomCameraRail
                participants={participants}
                activeSpeakerIdentities={activeSpeakerIdentities}
                focusMode={focusMode}
                isMainContentActive={isMainContentActive}
                stageRef={cameraStageRef}
                stageWidth={cameraStageWidth}
                stageHeight={cameraStageHeight}
                viewerIsHost={isHost}
                onToggleMicPermission={toggleIndividualMicPermission}
                onToggleCamPermission={toggleIndividualCamPermission}
                onResizingChange={setIsCameraResizing}
              />

              {/* MAIN CONTENT FRAME: EXCALIDRAW BOARD OR SHARED SCREEN */}
              <div
                className={cn(
                  "flex-1 min-h-0 min-w-0 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-sm flex relative",
                  hasPresentationPane && showBoard ? "flex-row gap-px bg-slate-200 dark:bg-slate-800" : "flex-col",
                  !isMainContentActive && "hidden"
                )}
              >
                  {connState === "connected" && roomCode && classroomSessionId && (
                    <ClassroomPresentationPublisher
                      ref={presentationPublisherRef}
                      room={room}
                      roomCode={roomCode}
                      sessionId={classroomSessionId}
                      canPresent={Boolean(localIsPresenter && presenterToken && !isScreenSharing)}
                      visible={presentationActive}
                      presenterEpoch={presenterEpoch}
                      presenterToken={presenterToken}
                      classroomRequest={classroomRequest}
                      onPresentationChange={handleLocalPresentationChange}
                      onUploadStatus={setMediaUploadStatus}
                      canSendToWhiteboard={drawSocketReady && canUseWhiteboard}
                      onSendPageToWhiteboard={sendPresentationPageToWhiteboard}
                      onRequestHidden={requestMediaHidden}
                      onError={setConnError}
                      showBoard={showBoard}
                      presentationPercent={stageSplitPercent}
                    />
                  )}

                  {screenShareParticipant && (
                    <div className={cn("h-full min-h-0 min-w-0 overflow-hidden bg-black flex items-center justify-center relative", showBoard ? "shrink-0" : "flex-1")} style={showBoard ? { flexBasis: `${stageSplitPercent}%` } : undefined}>
                      <div className="absolute top-2 right-2 bg-white/90 dark:bg-slate-950/80 px-3 py-1 rounded-lg text-xs font-bold text-indigo-700 dark:text-indigo-300 z-10 border border-slate-200 dark:border-slate-800 flex items-center gap-1.5 shadow-sm backdrop-blur-sm">
                        <Monitor className="size-3.5 text-indigo-400" />
                        {`מסך משותף מאת: ${screenShareParticipant.name}`}
                      </div>
                      <video
                        ref={(el) => {
                          if (el && screenShareParticipant?.screenTrack) {
                            screenShareParticipant.screenTrack.attach(el);
                          }
                        }}
                        autoPlay
                        playsInline
                        className="block max-h-full max-w-full object-contain"
                      />
                      {screenShareParticipant?.screenAudioTrack && !screenShareParticipant.isMe && (
                        <audio
                          ref={(el) => {
                            if (el && screenShareParticipant?.screenAudioTrack) {
                              screenShareParticipant.screenAudioTrack.attach(el);
                            }
                          }}
                          autoPlay
                        />
                      )}
                    </div>
                  )}

                  {presentationActive && !localIsPresenter && !screenShareParticipant && (
                    <div className={cn("min-w-0 bg-slate-100 dark:bg-black", showBoard ? "shrink-0" : "flex-1")} style={showBoard ? { flexBasis: `${stageSplitPercent}%` } : undefined}>
                      <ClassroomPresentationReceiver
                        videoTrack={presentationParticipant?.presentationTrack}
                        audioTrack={presentationParticipant?.presentationAudioTrack}
                        title={presentationTitle}
                        presenterName={participants.find((participant) => participant.identity === presenterIdentity)?.name ?? null}
                      />
                    </div>
                  )}

                  {isHost && hasPresentationPane && showBoard && (
                    // The presentation is the first flex item in the RTL stage, so it occupies
                    // `stageSplitPercent` from the physical right edge.
                    <div
                      role="separator"
                      aria-label="שנה את גודל המצגת ביחס ללוח"
                      aria-orientation="vertical"
                      onPointerDown={beginStageResize}
                      className="absolute inset-y-0 z-40 w-2 -translate-x-1/2 cursor-col-resize bg-transparent hover:bg-fuchsia-400/70 active:bg-fuchsia-300"
                      style={{ right: `${stageSplitPercent}%` }}
                    />
                  )}

                  {/*
                    Keep the collaborative board mounted while it is hidden or a screen is
                    being shared. Unmounting it destroys the local Yjs document and drops its
                    live-delta subscription, causing a later mount to reopen from the older
                    connection-time snapshot.
                  */}
                  <div
                    className={cn(
                      "relative overflow-hidden min-w-0 bg-white",
                      hasPresentationPane ? "shrink-0" : "flex-1",
                      !showBoard && "hidden"
                    )}
                    style={hasPresentationPane ? { flexBasis: `${100 - stageSplitPercent}%` } : undefined}
                    aria-hidden={!showBoard}
                  >
                    {drawSocketReady ? (
                      <DrawingBoard
                        ref={drawingBoardRef}
                        gameState={whiteboardState}
                        mode={drawingMode}
                        mySeat={canUseWhiteboard ? "player" : null}
                        myUserId={room?.localParticipant.identity || null}
                        hideTopBar={true}
                        isVisible={showBoard}
                        isContainerResizing={isCameraResizing}
                        players={drawingPlayers}
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center bg-slate-50 dark:bg-slate-950 text-sm text-slate-600 dark:text-slate-300">
                        טוען את לוח השיעור...
                      </div>
                    )}
                  </div>
                </div>
            </div>

            {/* BOTTOM CONTROL BAR */}
            <div className="border-t border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 rounded-2xl p-2.5 flex items-center justify-between flex-wrap gap-2 shrink-0 backdrop-blur-md shadow-sm">
              
              {/* Side Panels Toggles — first in RTL flex layout, so they stay on the right. */}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowChat((current) => !current)}
                  aria-pressed={showChat}
                  className={cn(
                    "relative flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm",
                    showChat
                      ? "bg-indigo-600 text-white"
                      : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                  )}
                >
                  <MessageSquare className="size-3.5" />
                  צ'אט
                  {totalUnreadChatCount > 0 && !showChat && (
                    <span className="flex min-w-5 h-5 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-black text-white" aria-label={`${totalUnreadChatCount} הודעות חדשות`}>
                      {totalUnreadChatCount > 99 ? "99+" : totalUnreadChatCount}
                    </span>
                  )}
                </button>

                <button
                  onClick={() => setShowParticipants((current) => !current)}
                  aria-pressed={showParticipants}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm",
                    showParticipants
                      ? "bg-indigo-600 text-white"
                      : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                  )}
                >
                  <Users className="size-3.5" />
                  משתתפים ({participants.length})
                </button>
              </div>

              {/* Media Toggles */}
              <div className="flex items-center gap-2">
                {!isStealthAdmin ? (
                  <>
                    {canUseMic || isHost ? (
                      <button
                        onClick={toggleMic}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm",
                          micOn
                            ? "bg-emerald-600 text-white"
                            : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                        )}
                      >
                        {micOn ? <Mic className="size-3.5" /> : <MicOff className="size-3.5" />}
                        {micOn ? "מיקרופון פעיל" : "מיקרופון כבוי"}
                      </button>
                    ) : (
                      <button
                        onClick={() => setConnError("המיקרופון חסום כעת על ידי המורה.")}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700/50 hover:bg-slate-200 dark:hover:bg-slate-800 transition duration-200 shadow-sm"
                        title="המיקרופון חסום על ידי המורה"
                      >
                        <MicOff className="size-3.5 text-rose-500 dark:text-rose-400" />
                        <span>מיקרופון חסום</span>
                      </button>
                    )}

                    {canUseCam || isHost ? (
                      <button
                        onClick={toggleCam}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm",
                          camOn
                            ? "bg-emerald-600 text-white"
                            : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                        )}
                      >
                        {camOn ? <VideoIcon className="size-3.5" /> : <VideoOff className="size-3.5" />}
                        {camOn ? "מצלמה פעילה" : "מצלמה כבויה"}
                      </button>
                    ) : (
                      <button
                        onClick={() => setConnError("המצלמה חסומה כעת על ידי המורה.")}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700/50 hover:bg-slate-200 dark:hover:bg-slate-800 transition duration-200 shadow-sm"
                        title="המצלמה חסומה על ידי המורה"
                      >
                        <VideoOff className="size-3.5 text-rose-500 dark:text-rose-400" />
                        <span>מצלמה חסומה</span>
                      </button>
                    )}

                    {localIsPresenter && presenterToken && (
                      <button
                        onClick={toggleScreenShare}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm",
                          isScreenSharing
                            ? "bg-indigo-600 text-white"
                            : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                        )}
                      >
                        {isScreenSharing ? <MonitorOff className="size-3.5" /> : <Monitor className="size-3.5" />}
                        {isScreenSharing ? "עצור שיתוף" : "שתף מסך"}
                      </button>
                    )}

                    <button
                      onClick={toggleHandRaise}
                      disabled={handSendPending || connState !== "connected"}
                      aria-pressed={isHandRaised}
                      aria-busy={handSendPending}
                      className={cn(
                        "flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition duration-200 shadow-sm disabled:opacity-50 disabled:cursor-wait",
                        isHandRaised
                          ? "bg-amber-600 text-white"
                          : "border border-slate-200 dark:border-transparent bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      )}
                    >
                      <Hand className="size-3.5" />
                      {isHandRaised ? "הורד יד" : "הרם יד ✋"}
                    </button>
                  </>
                ) : (
                  <div className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 text-xs font-bold flex items-center gap-1.5 border border-slate-200 dark:border-transparent shadow-sm">
                    🕵️ מצב צפייה בסתר בלבד (ללא מיקרופון/מצלמה)
                  </div>
                )}
              </div>

              {/* Emoji Quick Reactions */}
              {!isStealthAdmin && (
                <div className="flex items-center gap-1 border-x border-slate-200 dark:border-slate-800 px-3">
                  {["👏", "👍", "❤️", "❓", "😊"].map((emoji) => (
                    <button
                      key={emoji}
                      onClick={() => sendReaction(emoji)}
                      className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-sm transition duration-150"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}

            </div>
          </div>

          {showChat && (
            <ClassroomSidePanel
              id="classroom-chat"
              title="צ'אט"
              icon={<MessageSquare className="size-4 text-indigo-600 dark:text-indigo-400" />}
              stacked={panelsStacked}
              size={clampPanelSize(chatPanelSize[panelAxis])}
              minSize={minPanelSize}
              maxSize={maxPanelSize}
              onResize={(size) => setChatPanelSize((current) => ({ ...current, [panelAxis]: size }))}
              onClose={() => setShowChat(false)}
            >
              <div className="mt-2 grid shrink-0 grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setChatTab("public")}
                  className={cn(
                    "rounded-xl px-2 py-2 text-xs font-black transition",
                    chatTab === "public"
                      ? "bg-indigo-600 text-white"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                  )}
                >
                  כיתתי {unreadChatCount > 0 ? `(${unreadChatCount})` : ""}
                </button>
                <button
                  type="button"
                  onClick={() => setChatTab("private")}
                  className={cn(
                    "rounded-xl px-2 py-2 text-xs font-black transition",
                    chatTab === "private"
                      ? "bg-indigo-600 text-white"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                  )}
                >
                  פרטי {Object.values(unreadPrivateCounts).reduce((sum, count) => sum + count, 0) > 0 ? `(${Object.values(unreadPrivateCounts).reduce((sum, count) => sum + count, 0)})` : ""}
                </button>
              </div>

              {chatTab === "public" ? (
                <>
                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-1 py-2">
                    {chatMessages.length === 0 ? (
                      <p className="text-xs text-slate-500 text-center py-6">אין הודעות בצ'אט עדיין.</p>
                    ) : chatMessages.map((msg) => (
                      <div key={msg.id} className="rounded-xl bg-slate-50 dark:bg-slate-950/80 p-2.5 border border-slate-200 dark:border-slate-800/80 flex flex-col gap-1 shrink-0 shadow-sm">
                        <div className="flex items-center justify-between text-[11px] font-bold text-slate-500 dark:text-slate-400">
                          <span className="text-indigo-600 dark:text-indigo-300 flex items-center gap-1 font-bold">
                            {msg.senderName} {msg.isHost && <Crown className="size-3 text-amber-500 dark:text-amber-400 inline" />}
                          </span>
                          <span>{new Date(msg.timestamp).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" })}</span>
                        </div>
                        <p className="break-words text-xs font-semibold leading-relaxed text-slate-800 dark:text-slate-200">{msg.text}</p>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 shrink-0">
                    <input
                      type="text"
                      maxLength={1000}
                      placeholder={isHost || roomSettings.allowStudentChat ? "רשום הודעה..." : "הצ'אט נעול למשתתפים"}
                      disabled={!isHost && !roomSettings.allowStudentChat}
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void sendChatMessage()}
                      className="min-w-0 flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50 shadow-sm"
                    />
                    <button
                      disabled={(!isHost && !roomSettings.allowStudentChat) || !chatInput.trim()}
                      onClick={() => void sendChatMessage()}
                      className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white disabled:opacity-50 shadow-sm"
                    >
                      שלח
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="mt-2 flex max-h-[42%] min-h-0 flex-col">
                    <p className="mb-2 text-[11px] font-bold text-slate-500 dark:text-slate-400">
                      {isHost ? "בחרו תלמיד/ה לשיחה פרטית" : "בחרו איש צוות לשיחה פרטית"}
                    </p>
                    <div className="min-h-0 max-h-28 space-y-1 overflow-y-auto overscroll-contain">
                      {privateChatRecipients.map((participant) => (
                        <button
                          key={participant.participantKey}
                          type="button"
                          onClick={() => {
                            setSelectedPrivateThread(participant.participantKey);
                            setUnreadPrivateCounts((current) => ({ ...current, [participant.participantKey]: 0 }));
                          }}
                          className={cn(
                            "flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-right text-xs font-bold transition",
                            selectedPrivateThread === participant.participantKey
                              ? "bg-indigo-100 text-indigo-900 dark:bg-indigo-500/20 dark:text-indigo-100"
                              : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/10"
                          )}
                        >
                          <span>{participant.name}{participant.isHost ? " · צוות" : ""}</span>
                          {unreadPrivateCounts[participant.participantKey] ? (
                            <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] text-white">{unreadPrivateCounts[participant.participantKey]}</span>
                          ) : null}
                        </button>
                      ))}
                      {privateChatRecipients.length === 0 ? (
                        <p className="rounded-xl bg-slate-50 px-3 py-3 text-center text-xs font-semibold text-slate-500 dark:bg-slate-950/60 dark:text-slate-400">
                          {isHost ? "אין משתתפים זמינים כרגע." : "אין איש צוות זמין כרגע."}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-1 py-2">
                    {!selectedPrivateThread ? (
                      <p className="text-xs text-slate-500 text-center py-6">בחרו נמען כדי לפתוח שיחה פרטית.</p>
                    ) : selectedPrivateMessages.length === 0 ? (
                      <p className="text-xs text-slate-500 text-center py-6">אין הודעות פרטיות עדיין.</p>
                    ) : selectedPrivateMessages.map((msg) => (
                      <div key={msg.id} className="rounded-xl border border-violet-200 bg-violet-50 p-2.5 dark:border-violet-400/20 dark:bg-violet-500/10">
                        <div className="flex items-center justify-between text-[11px] font-bold text-violet-700 dark:text-violet-200">
                          <span>{msg.senderName}</span>
                          <span>{new Date(msg.timestamp).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" })}</span>
                        </div>
                        <p className="mt-1 break-words text-xs font-semibold leading-relaxed text-slate-800 dark:text-slate-100">{msg.text}</p>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 shrink-0">
                    <input
                      type="text"
                      maxLength={1000}
                      placeholder={selectedPrivateRecipient ? `הודעה פרטית ל${selectedPrivateRecipient.name}...` : "בחרו נמען מחובר"}
                      disabled={!selectedPrivateRecipient}
                      value={privateChatInput}
                      onChange={(e) => setPrivateChatInput(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && void sendPrivateChatMessage()}
                      className="min-w-0 flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50 shadow-sm"
                    />
                    <button
                      disabled={!selectedPrivateRecipient || !privateChatInput.trim()}
                      onClick={() => void sendPrivateChatMessage()}
                      className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold text-white disabled:opacity-50 shadow-sm"
                    >
                      שלח
                    </button>
                  </div>
                </>
              )}
            </ClassroomSidePanel>
          )}

          {showParticipants && (
            <ClassroomSidePanel
              id="classroom-participants"
              title="משתתפי הכיתה"
              icon={<Users className="size-4 text-indigo-600 dark:text-indigo-400" />}
              stacked={panelsStacked}
              size={clampPanelSize(participantPanelSize[panelAxis])}
              minSize={minPanelSize}
              maxSize={maxPanelSize}
              onResize={(size) => setParticipantPanelSize((current) => ({ ...current, [panelAxis]: size }))}
              onClose={() => setShowParticipants(false)}
              bodyClassName="gap-3 overflow-y-auto overscroll-contain pt-2"
            >
              {/* HOST GLOBAL ACTIONS PANEL */}
              {isHost && (
                <div className="rounded-2xl border border-amber-300 dark:border-amber-500/20 bg-amber-50 dark:bg-amber-500/5 p-3 flex shrink-0 flex-col gap-2 shadow-sm">
                  <span className="text-xs font-black text-amber-800 dark:text-amber-300 flex items-center gap-1 mb-1">
                    <Shield className="size-3.5" /> בקרת מורים
                  </span>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => void setClassWideMicPermission(false)}
                      className="py-1.5 px-2 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-transparent text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1 justify-center shadow-sm"
                    >
                      <MicOff className="size-3 text-rose-500 dark:text-rose-400" />
                      חסום מיקרופונים
                    </button>

                    <button
                      onClick={() => void setClassWideMicPermission(true)}
                      className="py-1.5 px-2 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-transparent text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1 justify-center shadow-sm"
                    >
                      <Mic className="size-3 text-emerald-600 dark:text-emerald-400" />
                      אפשר מיקרופונים
                    </button>

                    <button
                      onClick={() => void setClassWideCamPermission(false)}
                      className="py-1.5 px-2 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-transparent text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1 justify-center shadow-sm"
                    >
                      <VideoOff className="size-3 text-rose-500 dark:text-rose-400" />
                      חסום מצלמות
                    </button>

                    <button
                      onClick={() => void setClassWideCamPermission(true)}
                      className="py-1.5 px-2 rounded-xl bg-white hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-transparent text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1 justify-center shadow-sm"
                    >
                      <VideoIcon className="size-3 text-emerald-600 dark:text-emerald-400" />
                      אפשר מצלמות
                    </button>
                  </div>

                  {(canManageClassroom || isDelegatedHost) && <div className="flex flex-col gap-1.5 text-[11px] font-bold text-slate-700 dark:text-slate-300 mt-2">
                    <label className="flex items-center justify-between">
                      <span>אפשר צ'אט לתלמידים:</span>
                      <input
                        type="checkbox"
                        checked={roomSettings.allowStudentChat}
                        onChange={() => toggleRoomSetting("allowStudentChat")}
                        className="rounded accent-indigo-600"
                      />
                    </label>

                    <label className="flex items-center justify-between">
                      <span>אפשר לתלמידים לצייר בלוח:</span>
                      <input
                        type="checkbox"
                        checked={roomSettings.allowWhiteboardDraw}
                        onChange={() => toggleRoomSetting("allowWhiteboardDraw")}
                        className="rounded accent-indigo-600"
                      />
                    </label>
                  </div>}

                  <button
                    onClick={clearWhiteboard}
                    className="w-full py-1.5 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-slate-800 dark:hover:bg-slate-700 border border-rose-200 dark:border-transparent text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-1.5 justify-center shadow-sm"
                  >
                    <Trash2 className="size-3.5" />
                    נקה/בטל לוח שרטוט
                  </button>

                  {canManageClassroom && <button
                    onClick={endClassroomSession}
                    className="w-full mt-1 font-black text-xs py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white shadow-sm"
                  >
                    סיים שיעור וסגור כיתה
                  </button>}
                </div>
              )}

              {/* PARTICIPANTS LIST */}
              <div className="shrink-0 space-y-2">
                {participants.map((p) => {
                  const isSpeaking = activeSpeakers.includes(p.identity);
                  return (
                  <div key={p.sid} className={cn("flex items-center justify-between rounded-xl bg-slate-50 dark:bg-slate-950/60 p-2 border text-xs font-bold shadow-sm", isSpeaking ? "border-emerald-400/70 bg-emerald-50 dark:bg-emerald-950/20" : "border-slate-200 dark:border-slate-800")}>
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="relative flex size-2 shrink-0 rounded-full bg-emerald-500">
                        {isSpeaking && <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400" />}
                      </span>
                      <span className="truncate text-slate-800 dark:text-slate-200" title={p.name}>{p.name}</span>
                      {p.isHost && <span role="img" aria-label="מנחה" title="מנחה"><Crown className="size-3 text-amber-500 dark:text-amber-400" /></span>}
                      {p.identity === presenterIdentity && <span className="rounded bg-fuchsia-100 dark:bg-fuchsia-500/15 px-1.5 py-0.5 text-[9px] font-bold text-fuchsia-800 dark:text-fuchsia-300">מגיש</span>}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                    {isHost && p.identity !== presenterIdentity && (
                      <button
                        onClick={() => void transferPresentation(p.identity)}
                        title={p.isMe ? "קח/י זכויות הצגה" : "הפוך/י משתתף זה למגיש/ה"}
                        className="p-1 rounded bg-fuchsia-100 dark:bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300 hover:bg-fuchsia-200 dark:hover:bg-fuchsia-500/20"
                      >
                        <Radio className="size-3.5" />
                      </button>
                    )}

                    {isHost && (canManageClassroom || isDelegatedHost) && !p.isMe && (
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => toggleIndividualMicPermission(p.identity, p.canUseMic)}
                          title={p.canUseMic ? "הרשאת מיקרופון פעילה - לחץ לחסימה" : "מיקרופון חסום - לחץ להרשאה"}
                          className={cn("p-1 rounded", p.canUseMic ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-400 dark:hover:bg-emerald-500/20" : "bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20")}
                        >
                          {p.canUseMic ? <Mic className="size-3.5" /> : <MicOff className="size-3.5" />}
                        </button>

                        {!p.isHost && <button
                          onClick={() => void toggleIndividualWhiteboardPermission(p.identity, p.canDrawWhiteboard)}
                          title={p.canDrawWhiteboard ? "הרשאת לוח פעילה - לחץ להסרה" : "הלוח חסום - לחץ להרשאה"}
                          className={cn("p-1 rounded", p.canDrawWhiteboard ? "bg-indigo-100 text-indigo-700 hover:bg-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:hover:bg-indigo-500/20" : "bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20")}
                        >
                          {p.canDrawWhiteboard ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                        </button>}

                        <button
                          onClick={() => toggleIndividualCamPermission(p.identity, p.canUseCam)}
                          title={p.canUseCam ? "הרשאת מצלמה פעילה - לחץ לחסימה" : "מצלמה חסומה - לחץ להרשאה"}
                          className={cn("p-1 rounded", p.canUseCam ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-400 dark:hover:bg-emerald-500/20" : "bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20")}
                        >
                          {p.canUseCam ? <VideoIcon className="size-3.5" /> : <VideoOff className="size-3.5" />}
                        </button>

                        {canManageCohosts && (p.cohostKind === "delegate" && p.delegateId ? (
                          <button
                            onClick={() => void revokeDelegatedCohost(p.delegateId!)}
                            title="הסר הרשאות מנחה שותף"
                            className="p-1 rounded bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20"
                          >
                            <Crown className="size-3.5" />
                          </button>
                        ) : !p.isHost ? (
                          <button
                            onClick={() => void grantHostStatus(p.identity)}
                            disabled={cohostGrantPendingIdentity === p.identity}
                            title="הענק הרשאות מנחה שותף"
                            className="p-1 rounded bg-amber-100 text-amber-700 hover:bg-amber-200 disabled:cursor-wait disabled:opacity-60 dark:bg-amber-500/10 dark:text-amber-400 dark:hover:bg-amber-500/20"
                          >
                            <Crown className="size-3.5" />
                          </button>
                        ) : null)}

                        <button
                          onClick={() => setKickTarget(p)}
                          title="הוצא מהכיתה"
                          className="p-1 rounded bg-rose-100 text-rose-700 hover:bg-rose-200 dark:bg-rose-500/10 dark:text-rose-400 dark:hover:bg-rose-500/20"
                        >
                          <UserX className="size-3.5" />
                        </button>
                      </div>
                    )}
                    </div>
                  </div>
                  );
                })}
              </div>
            </ClassroomSidePanel>
          )}
        </div>
      )}

      {kickTarget && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="kick-participant-title"
          onClick={() => !isKicking && setKickTarget(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 text-right shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="kick-participant-title" className="text-base font-black text-slate-900 dark:text-white">
              להוציא את {kickTarget.name} מהכיתה
            </h2>
            <p className="mt-2 text-sm leading-6 text-slate-600 dark:text-slate-300">
              בחרו אם זו הוצאה זמנית או חסימה מהצטרפות מחדש לכיתה זו.
            </p>
            <div className="mt-5 flex flex-col gap-2">
              <button
                type="button"
                disabled={isKicking}
                onClick={() => void kickParticipant(false)}
                className="rounded-xl border border-amber-300 dark:border-amber-500/50 bg-amber-50 dark:bg-amber-500/10 px-4 py-3 text-sm font-bold text-amber-800 dark:text-amber-100 transition hover:bg-amber-100 dark:hover:bg-amber-500/20 disabled:cursor-wait disabled:opacity-60 shadow-sm"
              >
                הוצאה זמנית — אפשר להצטרף שוב
              </button>
              <button
                type="button"
                disabled={isKicking}
                onClick={() => void kickParticipant(true)}
                className="rounded-xl bg-rose-600 px-4 py-3 text-sm font-bold text-white transition hover:bg-rose-500 disabled:cursor-wait disabled:opacity-60 shadow-sm"
              >
                הוצאה וחסימה מהצטרפות מחדש
              </button>
              <button
                type="button"
                disabled={isKicking}
                onClick={() => setKickTarget(null)}
                className="px-4 py-2 text-sm font-bold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white transition disabled:opacity-60"
              >
                ביטול
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
