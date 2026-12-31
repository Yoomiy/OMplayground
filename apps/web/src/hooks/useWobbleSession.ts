import { gameFrameUrl, shouldTryServiceFrame } from "@/lib/gameFrame";
import { useEmbeddedFrameDiagnostics } from "./useEmbeddedFrameDiagnostics";
import {
  createEmbeddedRecovery,
  EmbeddedGameError,
  type EmbeddedStage,
} from "@/lib/embeddedGameRecovery";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { supabase } from "@/lib/supabase";
import { ChatDeliveryError } from "./useChatOutbox";
import { getCorrelationId } from "@/utils/correlation";
import {
  isWobbleConfig,
  isWobbleView,
  wobbleError,
  wobbleServiceUrl,
  type WobbleConfig,
  type WobbleControl,
  type WobbleView,
} from "@/lib/wobbleProtocol";

const terminalCodes = new Set([
  "SESSION_COMPLETED",
  "SESSION_CLOSED",
  "REMOVED_FROM_ROOM",
  "RECESS_DENIED",
  "PROFILE_DISABLED",
  "GENDER_MISMATCH",
  "REPLACEMENT_TAB",
  "NOT_IN_ROSTER",
]);

export function useWobbleSession(sessionId: string, backHref: string) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [mounted, setMounted] = useState<{ id: string; url: URL } | null>(null);
  const mountedAttempt = mounted?.id;
  const [startupState, setStartupState] = useState<{
    attempt: string;
    stage: EmbeddedStage;
  } | null>(null);
  const readyBridge = useRef<string | null>(null);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const invitationCode = params.get("invite") ?? undefined;
  const participation = params.get("mode") === "player" ? "player" : "observer";
  const [config, setConfig] = useState<WobbleConfig | null>(null);
  const [admitted, setAdmitted] = useState(false);
  const [view, setView] = useState<WobbleView | null>(null);
  const [ended, setEnded] = useState(false);
  const [terminalError, setTerminalError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("טוען משחק…");
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const service = useMemo(() => {
    try {
      return {
        url: wobbleServiceUrl(import.meta.env.VITE_WOBBLE_SERVICE_URL, import.meta.env.DEV),
        error: null,
      };
    } catch (err) {
      return {
        url: null,
        error: err instanceof Error ? err.message : "כתובת שרת המשחק אינה תקינה",
      };
    }
  }, []);
  const primaryId = useMemo(() => crypto.randomUUID(), [sessionId, retry]);
  const [backup, setBackup] = useState<{ primaryId: string; id: string } | null>(null);
  const forceServiceFrame = backup?.primaryId === primaryId;
  const bridgeId = forceServiceFrame ? backup.id : primaryId;
  const src = useMemo(() => {
    if (mounted?.id !== bridgeId) return undefined;
    const url = new URL(mounted.url);
    url.search = new URLSearchParams({
      parentOrigin: window.location.origin,
      bridgeId,
      sessionId,
    }).toString();
    return url.href;
  }, [mounted, bridgeId, sessionId]);

  const diagnostics = useEmbeddedFrameDiagnostics(frame, src);
  useEffect(() => {
    if (!service.url) return;
    let frameWindow: Window | null = null;
    const abort = new AbortController();
    let cancelled = false;
    let inFlight = false;
    let started = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnecting = false;
    let terminal = false;
    let viewReceived = false;
    setAdmitted(false);
    setView(null);
    setEnded(false);
    setTerminalError(false);
    setError(null);
    setStatus("טוען משחק…");
    let frameOrigin = service.url;
    const startup = createEmbeddedRecovery({
      game: "wobble",
      origin: service.url,
      sessionId,
      attemptId: bridgeId,
      fallbackOf: forceServiceFrame ? primaryId : undefined,
      frame: () => frame.current,
      signal: abort.signal,
      onStage: (stage) => setStartupState({ attempt: bridgeId, stage }),
      onFailure: (code) => {
        terminal = true;
        clearTimeout(retryTimer);
        setMounted(null);
        if (shouldTryServiceFrame(code, started, frameOrigin, window.location.origin, service.url!)) {
          abort.abort();
          setBackup({ primaryId, id: crypto.randomUUID() });
          return;
        }
        setTerminalError(terminalCodes.has(code));
        setError(wobbleError(code));
        setStatus("");
        abort.abort();
      },
    });
    diagnostics.current = startup;
    const finish = (code: string) => {
      terminal = true;
      setTerminalError(true);
      reconnecting = false;
      clearTimeout(retryTimer);
      abort.abort();
      setView((previous) =>
        previous
          ? {
              ...previous,
              ended: true,
              paused: false,
              pending: false,
              canControl: false,
              canManageSession: false,
              canRemovePlayers: false,
            }
          : null,
      );
      setStatus("");
      if (code === "SESSION_COMPLETED") {
        setEnded(true);
        setError(null);
      } else setError(wobbleError(code));
    };
    const post = (message: Record<string, unknown>) => {
      // React StrictMode can clean up while the iframe is still about:blank.
      if (started)
        frameWindow?.postMessage(
          {
            source: "playground-app",
            version: 1,
            bridgeId,
            sessionId,
            ...message,
          },
          frameOrigin,
        );
    };

    const launch = async () => {
      if (cancelled || inFlight || terminal) return;
      inFlight = true;
      try {
        if (reconnecting) {
          const config = await startup.request("/api/wobble/config", { cache: "no-store" });
          if (!config.ok) throw new EmbeddedGameError("SERVICE_UNAVAILABLE", config.status);
          const settings = await config.json();
          if (!isWobbleConfig(settings)) throw new EmbeddedGameError("SERVICE_OUTDATED");
          setConfig(settings);
        }
        const { data } = await supabase.auth.getSession();
        if (cancelled || terminal) return;
        if (!data.session?.access_token) throw new Error("UNAUTHORIZED");
        const response = await startup.request("/api/wobble/launch", {
          method: "POST",
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
          headers: {
            Authorization: `Bearer ${data.session.access_token}`,
            "Content-Type": "application/json",
            "X-Correlation-ID": getCorrelationId(),
          },
          body: JSON.stringify({ sessionId, invitationCode, participation }),
        });
        const result = await response.json().catch(() => {
          throw new EmbeddedGameError("INVALID_SERVICE_RESPONSE", response.status);
        });
        if (!response.ok)
          throw new EmbeddedGameError(
            typeof result.code === "string" ? result.code : "CONNECTION_FAILED",
            response.status,
          );
        if (cancelled || terminal) return;
        if (
          result.version !== 1 ||
          result.sessionId !== sessionId ||
          typeof result.ticket !== "string" ||
          result.ticket.length > 2048
        )
          throw new Error("BAD_LAUNCH");
        setStatus(reconnecting ? "מתחבר מחדש…" : "מצטרף לחדר…");
        post({ kind: "launch", sessionId, ticket: result.ticket });
      } catch (err) {
        if (cancelled || terminal) return;
        const code =
          err instanceof Error && err.name === "TimeoutError"
            ? "SERVICE_UNAVAILABLE"
            : err instanceof Error
              ? err.message
              : "CONNECTION_FAILED";
        if (terminalCodes.has(code)) {
          if (!viewReceived) return startup.fail(err);
          startup.report(code);
          finish(code);
          return;
        }
        if (
          reconnecting &&
          [
            "CONNECTION_FAILED",
            "SESSION_RECOVERING",
            "PLATFORM_UNAVAILABLE",
            "SERVICE_UNAVAILABLE",
            "Failed to fetch",
            "fetch failed",
          ].includes(code)
        ) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void launch(), 1500);
        } else startup.fail(err);
      } finally {
        inFlight = false;
      }
    };
    const receive = (event: MessageEvent) => {
      if (
        cancelled ||
        startup.failed ||
        terminal ||
        event.source !== frame.current?.contentWindow ||
        event.origin !== frameOrigin
      )
        return;
      const message = event.data;
      if (
        !message ||
        message.source !== "wobble-frame" ||
        message.version !== 1 ||
        message.bridgeId !== bridgeId ||
        message.sessionId !== sessionId
      )
        return;
      if (message.kind === "bootstrap") startup.mark("bootstrap");
      if (message.kind === "ready" && !started) {
        startup.mark("ready");
        frameWindow = frame.current?.contentWindow ?? null;
        startup.joining();
        started = true;
        readyBridge.current = bridgeId;
        void launch();
      }
      if (message.kind === "state" && isWobbleView(message.state, sessionId)) {
        viewReceived = true;
        clearTimeout(retryTimer);
        startup.live();
        reconnecting = false;
        setError(null);
        setAdmitted(true);
        setView(message.state);
        setStatus("");
        if (
          message.state.rematchClosed?.reason === "declined" &&
          message.state.rematchClosed.userId === message.state.selfUserId
        ) {
          navigate(backHref, { replace: true });
          return;
        }
        if (message.state.ended) finish("SESSION_COMPLETED");
      }
      if (message.kind === "exit") navigate(backHref);
      if (message.kind === "error" && typeof message.code === "string") {
        if (["CLIENT_START_FAILED", "GRAPHICS_LOST"].includes(message.code)) {
          startup.fail(new EmbeddedGameError(message.code));
          return;
        }
        if (!viewReceived) {
          startup.fail(new EmbeddedGameError(message.code));
          return;
        }
        startup.report(message.code);
        if (terminalCodes.has(message.code)) {
          finish(message.code);
          return;
        }
        if (message.code === "SESSION_SAVED") {
          setStatus(wobbleError(message.code));
          setError(null);
        } else setError(wobbleError(message.code));
      }
      if (message.kind === "disconnected" && !terminal) {
        setAdmitted(false);
        reconnecting = true;
        clearTimeout(retryTimer);
        startup.joining();
        setStatus("החיבור נקטע. מתחבר מחדש…");
        retryTimer = setTimeout(() => void launch(), 1000);
      }
    };
    window.addEventListener("message", receive);
    void startup.prepare(isWobbleConfig).then((settings) => {
      if (settings && !cancelled && !terminal) {
        if (isWobbleConfig(settings)) setConfig(settings);
        const url = gameFrameUrl("wobble", service.url!, window.location.origin, settings, forceServiceFrame ? undefined : import.meta.env.VITE_WOBBLE_FRAME_RELEASE);
        frameOrigin = url.origin;
        startup.frameOrigin(frameOrigin);
        setMounted({ id: bridgeId, url });
      }
    });
    return () => {
      cancelled = true;
      startup.exit();
      abort.abort();
      clearTimeout(retryTimer);
      startup.stop();
      post({ kind: "dispose" });
      window.removeEventListener("message", receive);
      if (readyBridge.current === bridgeId) readyBridge.current = null;
    };
  }, [sessionId, invitationCode, participation, service.url, primaryId, forceServiceFrame, bridgeId, navigate, backHref]);

  const post = useCallback(
    (message: Record<string, unknown>) => {
      if (mounted?.id === bridgeId && readyBridge.current === bridgeId)
        frame.current?.contentWindow?.postMessage(
          { source: "playground-app", version: 1, bridgeId, sessionId, ...message },
          mounted.url.origin,
        );
    },
    [mounted, bridgeId, sessionId],
  );
  const control = (control: WobbleControl) => post({ kind: "control", control });
  const copyInvite = async () => {
    const { data, error } = await supabase.rpc("get_game_invite_code", { p_session_id: sessionId });
    if (error || typeof data !== "string") {
      setError("לא ניתן לקבל קישור הזמנה כרגע");
      return;
    }
    const link = `${window.location.origin}/join/${encodeURIComponent(data)}`;
    try {
      await navigator.clipboard.writeText(link);
      setInviteLink(null);
      setCopied(true);
    } catch {
      setCopied(false);
      setInviteLink(link);
    }
  };

  const requestSocial = useCallback(
    async (kind: "chat" | "voice", message?: string, messageId?: string, signal?: AbortSignal) => {
      if (!service.url) throw new Error("כתובת שרת המשחק עדיין לא הוגדרה");
      const { data } = await supabase.auth.getSession();
      if (!data.session?.access_token) throw new Error("יש להתחבר מחדש");
      const response = await fetch(`${service.url}/api/wobble/${kind}`, {
        method: "POST",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${data.session.access_token}`,
          "Content-Type": "application/json",
          "X-Correlation-ID": getCorrelationId(),
        },
        body: JSON.stringify({
          sessionId,
          ...(message !== undefined ? { message, messageId } : {}),
        }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new ChatDeliveryError(
          wobbleError(result.code),
          response.status >= 500 || response.status === 429,
        );
      return result as { token?: string; serverUrl?: string };
    },
    [sessionId, service.url],
  );
  const voiceRequest = useMemo<{ pending: Promise<{ token: string; serverUrl: string }> | null }>(
    () => ({ pending: null }),
    [requestSocial],
  );
  const requestVoiceToken = useCallback(() => {
    if (voiceRequest.pending) return voiceRequest.pending;
    const pending = requestSocial("voice").then((result) => {
      if (typeof result.token !== "string" || typeof result.serverUrl !== "string")
        throw new Error("לא ניתן להתחבר לצ׳אט הקולי");
      return { token: result.token, serverUrl: result.serverUrl };
    });
    voiceRequest.pending = pending;
    void pending
      .finally(() => {
        if (voiceRequest.pending === pending) voiceRequest.pending = null;
      })
      .catch(() => {});
    return pending;
  }, [requestSocial, voiceRequest]);
  const sendChat = useCallback(
    async (message: string, messageId?: string, signal?: AbortSignal) => {
      await requestSocial("chat", message, messageId, signal);
    },
    [requestSocial],
  );
  const startupStage = startupState?.attempt === bridgeId ? startupState.stage : "service";
  return {
    frame,
    bridgeId,
    src,
    startupStage,
    admitted,
    frameReady: startupStage === "live",
    view: mountedAttempt === bridgeId ? view : null,
    ended,
    config,
    post,
    error: (startupState?.attempt === bridgeId ? error : null) ?? service.error,
    status,
    copied,
    inviteLink,
    control,
    copyInvite,
    retry: terminalError ? undefined : () => setRetry((value) => value + 1),
    requestVoiceToken,
    sendChat,
  };
}
