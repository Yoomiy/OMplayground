import { createRecoveryTracker } from "@/utils/flowDiagnostics";
import { createRealtimeRefresh, legacyPolling } from "@/lib/realtimeRefresh";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";
import {
  dmRpc,
  cursorArgs,
  MESSAGE_PAGE_SIZE,
  mergeMessagePage,
  type Message,
  type Participant,
  type Thread,
} from "@/lib/directMessages";
import { FeatureRequestError, FeatureRetryGate } from "@/lib/featureRecovery";
export type PrivateMessageRow = Message;
export type InboxThread = Thread;
function useInboxState(userId?: string) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [unreadTotal, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);
  type Connection = "connecting" | "live" | "degraded";
  const [threadConnection, setThreadConnection] = useState<Connection>("connecting");
  const [historyConnection, setHistoryConnection] = useState<Connection>("connecting");
  const [error, setError] = useState("");
  const [conversationError, setConversationError] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [partner, setPartner] = useState<Participant | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [hasThreads, setHasThreads] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [arrivals, setArrivals] = useState<Message[]>([]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const alive = useRef(true);
  const [diagnostics] = useState(() => ({
    list: createRecoveryTracker("inbox_list"),
    thread: createRecoveryTracker("inbox_thread"),
    send: createRecoveryTracker("inbox_send"),
  }));
  const threadVersion = useRef(0),
    historyVersion = useRef(0);
  const baseline = useRef(false),
    seen = useRef(new Set<string>()),
    incomingBeforeBaseline = useRef(new Set<string>());
  const requests = useRef(new Map<string, { text: string; id: string }>());
  const threadRows = useRef(threads);
  threadRows.current = threads;
  const historyRows = useRef(messages);
  historyRows.current = messages;
  const historyMore = useRef(false);
  const hasHistoryRef = useRef(false);
  type HistoryRequest = { id: string; version: number; controller: AbortController; promise: Promise<boolean> };
  const historyRequests = useRef<{ latest?: HistoryRequest; older?: HistoryRequest }>({});
  const historyRetryGate = useRef(new FeatureRetryGate());
  const historyRecoveryRef = useRef<ReturnType<typeof createRealtimeRefresh> | null>(null);
  const retryGate = useRef(new FeatureRetryGate());
  const loadHistory = useCallback(async (older = false, manual = false) => {
    const id = activeRef.current;
    if (!id || (older && (!hasHistoryRef.current || !historyRows.current.length))) return true;
    const slot = older ? "older" : "latest";
    const version = historyVersion.current;
    const pending = historyRequests.current[slot];
    if (pending?.id === id && pending.version === version) {
      if (older) return pending.promise;
      await pending.promise;
      if (!alive.current || activeRef.current !== id || historyVersion.current !== version) return true;
      const trailing = historyRequests.current.latest;
      if (trailing?.id === id && trailing.version === version) return trailing.promise;
    }
    if (!historyRetryGate.current.allows(manual)) return false;
    const request: HistoryRequest = { id, version, controller: new AbortController(), promise: Promise.resolve(true) };
    historyRequests.current[slot] = request;
    if (older) historyMore.current = true;
    (older ? setLoadingHistory : setLoadingConversation)(true);
    request.promise = (async () => {
      try {
        const cursor = older ? historyRows.current.at(-1) : undefined;
        const newestBeforeRefresh = historyRows.current[0];
        const signal = AbortSignal.any([request.controller.signal, AbortSignal.timeout(10000)]);
        let data = await dmRpc<{ partner: Participant; messages: Message[] }>(
          "get_private_thread",
          { p_partner: id, ...cursorArgs(cursor) },
          signal,
        );
        // A long realtime outage must not leave a gap above previously loaded history.
        if (!older && historyMore.current && newestBeforeRefresh) {
          let collected: Message[] = [];
          while (true) {
            const page = data.messages.slice(0, MESSAGE_PAGE_SIZE);
            collected = mergeMessagePage(collected, page);
            const oldest = page.at(-1);
            if (data.messages.length <= MESSAGE_PAGE_SIZE || !oldest ||
              (oldest.created_at.localeCompare(newestBeforeRefresh.created_at) ||
                oldest.id.localeCompare(newestBeforeRefresh.id)) <= 0) break;
            data = await dmRpc<{ partner: Participant; messages: Message[] }>(
              "get_private_thread", { p_partner: id, ...cursorArgs(oldest) }, signal,
            );
          }
          data = { ...data, messages: collected };
        }
        if (!alive.current || version !== historyVersion.current || id !== activeRef.current) return true;
        if (!older) diagnostics.thread.finish("recovered", id);
        historyRetryGate.current.success();
        setPartner(data.partner);
        (older ? setHistoryError : setConversationError)("");
        if (older || !historyMore.current) {
          hasHistoryRef.current = data.messages.length > MESSAGE_PAGE_SIZE;
          setHasHistory(hasHistoryRef.current);
        }
        const page = !older && historyMore.current ? data.messages : data.messages.slice(0, MESSAGE_PAGE_SIZE);
        setMessages((previous) => {
          const pageIds = new Set(page.map((message) => message.id));
          const next = mergeMessagePage(older || historyMore.current ? previous : previous.filter((message) => pageIds.has(message.id)), page);
          historyRows.current = next;
          return next;
        });
        return true;
      } catch (e) {
        if (!alive.current || id !== activeRef.current || version !== historyVersion.current) return true;
        if (!older) diagnostics.thread.begin(id, e instanceof FeatureRequestError && e.authExpired);
        historyRetryGate.current.fail(e);
        (older ? setHistoryError : setConversationError)(e instanceof Error ? e.message : "לא ניתן לטעון את השיחה כרגע");
        return false;
      } finally {
        if (historyRequests.current[slot] === request) {
          delete historyRequests.current[slot];
          if (alive.current && version === historyVersion.current)
            (older ? setLoadingHistory : setLoadingConversation)(false);
        }
      }
    })();
    return request.promise;
  }, [diagnostics]);
  const refetch = useCallback(
    async (older = false, manual = false, includeHistory = true) => {
      if (!userId || !retryGate.current.allows(manual)) return;
      const version = ++threadVersion.current;
      setLoading(true);
      try {
        const cursor = older ? threadRows.current.at(-1)?.lastMessage : undefined;
        const data = await dmRpc<{ threads: Thread[]; unread_total: number }>(
          "list_private_threads",
          cursorArgs(cursor),
          AbortSignal.timeout(10_000),
        );
        if (!alive.current || version !== threadVersion.current) return;
        if (!older) diagnostics.list.finish("recovered");
        retryGate.current.success();
        const next = data.threads.slice(0, 30);
        if (!older) {
          const incoming = next
            .map((t) => t.lastMessage)
            .filter((m) => m.to_kid_id === userId && !m.is_read && !seen.current.has(m.id) &&
              (baseline.current || incomingBeforeBaseline.current.has(m.id)));
          if (incoming.length)
            setArrivals((previous) => [...previous, ...incoming].slice(-30));
          baseline.current = true;
          incomingBeforeBaseline.current.clear();
        }
        for (const t of next) seen.current.add(t.lastMessage.id);
        if (seen.current.size > 2000) seen.current = new Set([...seen.current].slice(-1000));
        setThreads((previous) =>
          [...new Map([...previous, ...next].map((t) => [t.partnerId, t])).values()].sort(
            (a, b) =>
              b.lastMessage.created_at.localeCompare(a.lastMessage.created_at) ||
              b.lastMessage.id.localeCompare(a.lastMessage.id),
          ),
        );
        if (older || threadRows.current.length <= 30) setHasThreads(data.threads.length > 30);
        setUnread(data.unread_total);
        setError("");
        if (!older && includeHistory && !await loadHistory(false, manual))
          historyRecoveryRef.current?.snapshot();
        return true;
      } catch (e) {
        if (alive.current && version === threadVersion.current) {
          if (!older) diagnostics.list.begin("", e instanceof FeatureRequestError && e.authExpired);
          retryGate.current.fail(e);
          setError(e instanceof Error ? e.message : "לא ניתן לעדכן הודעות כרגע");
        }
      } finally {
        if (alive.current && version === threadVersion.current) setLoading(false);
      }
    },
    [userId, loadHistory, diagnostics],
  );
  useEffect(() => {
    alive.current = true;
    if (!userId) return;
    const historyRecovery = createRealtimeRefresh(
      "inbox-history", () => loadHistory(), 15_000, setHistoryConnection,
    );
    historyRecoveryRef.current = historyRecovery;
    const recovery = createRealtimeRefresh(
      "inbox", async () => (await refetch(false, false, false)) === true, 15_000, setThreadConnection,
    );
    const onMessage = (payload: { eventType: string; new: unknown }) => {
      const message = payload.new as Partial<Message>;
      const partnerId = message.from_kid_id === userId ? message.to_kid_id : message.from_kid_id;
      if (!partnerId || partnerId === activeRef.current) historyRecovery.refresh();
      if (payload.eventType === "INSERT" && message.to_kid_id === userId) {
        if (!baseline.current && typeof message.id === "string")
          incomingBeforeBaseline.current.add(message.id);
        recovery.refreshInBackground();
      } else {
        recovery.refresh();
      }
    };
    recovery.subscribe(() => supabase.channel(`inbox:${userId}`)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "private_messages", filter: `to_kid_id=eq.${userId}`,
      }, onMessage)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "private_messages", filter: `from_kid_id=eq.${userId}`,
      }, onMessage),
      (status) => {
        recovery.status(status);
        historyRecovery.status(status);
      },
    );
    const timer = legacyPolling("home") ? window.setInterval(() => {
      recovery.snapshot();
      historyRecovery.snapshot();
    }, 15_000) : undefined;
    return () => {
      alive.current = false;
      ++threadVersion.current;
      ++historyVersion.current;
      for (const request of Object.values(historyRequests.current)) request?.controller.abort();
      historyRequests.current = {};
      window.clearInterval(timer);
      recovery.dispose();
      historyRecovery.dispose();
      historyRecoveryRef.current = null;
    };
  }, [userId, refetch, loadHistory]);
  const select = useCallback(
    (id: string, show = true) => {
      activeRef.current = id;
      ++historyVersion.current;
      for (const request of Object.values(historyRequests.current)) request?.controller.abort();
      historyRequests.current = {};
      historyMore.current = false;
      hasHistoryRef.current = false;
      historyRows.current = [];
      setActive(id);
      setPartner(null);
      setMessages([]);
      setError("");
      setConversationError("");
      setHasHistory(false);
      setLoadingHistory(false);
      setLoadingConversation(false);
      setHistoryError("");
      historyRetryGate.current.success();
      retryGate.current.success();
      if (show) setOpen(true);
      const recovery = historyRecoveryRef.current;
      if (recovery) recovery.snapshot();
      else void loadHistory();
    },
    [loadHistory],
  );
  async function send() {
    const id = activeRef.current,
      text = id ? (drafts[id] ?? "").trim() : "";
    if (!id || !text || sending[id]) return;
    const prior = requests.current.get(id);
    const request = prior?.text === text ? prior : { text, id: crypto.randomUUID() };
    if (prior && prior !== request) diagnostics.send.finish("cancelled", prior.id);
    requests.current.set(id, request);
    setSending((p) => ({ ...p, [id]: true }));
    setError("");
    try {
      await dmRpc("send_private_message", { p_to: id, p_content: text, p_request_id: request.id });
      if (!alive.current) return;
      diagnostics.send.finish("recovered", request.id);
      setDrafts((p) => (p[id]?.trim() === text ? { ...p, [id]: "" } : p));
      requests.current.delete(id);
      void refetch();
    } catch (e) {
      if (alive.current) {
        diagnostics.send.begin(request.id, e instanceof FeatureRequestError && e.authExpired);
        setError((e as Error).message);
      }
    } finally {
      if (alive.current) setSending((p) => ({ ...p, [id]: false }));
    }
  }
  const markRead = useCallback(
    async (ids: string[]) => {
      try {
        await dmRpc("mark_private_messages_read", { p_ids: ids });
        if (alive.current) {
          setMessages((previous) =>
            previous.map((message) =>
              ids.includes(message.id) ? { ...message, is_read: true } : message,
            ),
          );
          void refetch();
        }
      } catch (e) {
        if (alive.current) setError((e as Error).message);
      }
    },
    [refetch],
  );
  return {
    threads,
    messages,
    loading,
    connection: active && historyConnection === "degraded" ? historyConnection : threadConnection,
    error: conversationError || error,
    unreadTotal,
    refetch: () => refetch(false, true),
    loadThreads: () => refetch(true, true),
    hasThreads,
    open,
    setOpen,
    active,
    partner,
    select,
    hasHistory,
    loadingHistory,
    loadingConversation,
    historyError,
    loadHistory: async (manual = false) => { await loadHistory(true, manual); },
    drafts,
    setDraft: (text: string) => {
      if (active) setDrafts((p) => ({ ...p, [active]: text }));
    },
    sending,
    send,
    markRead,
    arrivals,
  };
}
const InboxContext = createContext<ReturnType<typeof useInboxState> | null>(null);
function UserInbox({ children, userId }: { children: ReactNode; userId?: string }) {
  const value = useInboxState(userId);
  return <InboxContext.Provider value={value}>{children}</InboxContext.Provider>;
}
export function InboxProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return (
    <UserInbox key={user?.id ?? "anonymous"} userId={user?.id}>
      {children}
    </UserInbox>
  );
}
export function useInbox() {
  const value = useContext(InboxContext);
  if (!value) throw new Error("InboxProvider required");
  return value;
}
