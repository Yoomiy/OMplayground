import React, { Suspense, useEffect, useRef, useState, useCallback, forwardRef, useImperativeHandle } from "react";
import type { DrawingState } from "@playground/game-logic";
import {
  createYjsCanvasSession,
  uint8ArrayToBase64,
  base64ToUint8Array,
  populateYElements,
  populateYAssets,
  replaceYElements,
  clearYAssets,
  deduplicateYElements,
  sanitizeExcalidrawElements,
  yjsToExcalidraw,
  ExcalidrawBinding,
  encodeAwarenessUpdate,
  applyAwarenessUpdate,
  removeAwarenessStates,
  YJS_ORIGIN_SYSTEM,
  YJS_ORIGIN_REMOTE,
  YJS_ORIGIN_LOCAL,
  Y
} from "./yjsSyncHelper";
import { isImageDataUrl, MAX_IMAGES_PER_BOARD, prepareImageForBoard } from "./drawingImages";
import { cn } from "@/lib/cn";
import { reportCaughtError } from "@/utils/telemetry";
import { drawingReady, type DrawingMode, type DrawingViewport } from "./drawingMode";
import {
  DrawingViewportPublisher,
  VIEWPORT_HEARTBEAT_INTERVAL_MS,
  drawingViewportFromAppState,
  sameDrawingViewport
} from "./drawingViewportSync";
import {
  createLocalDrawingSnapshot,
  LocalDrawingPersistenceQueue
} from "./localDrawingPersistence";

// Import Excalidraw CSS
import "@excalidraw/excalidraw/index.css";

// Lazy load Excalidraw
const ExcalidrawLazy = React.lazy(() =>
  import("@excalidraw/excalidraw").then((m) => ({ default: m.Excalidraw }))
);
const ExcalidrawComponent = ExcalidrawLazy as any;
const FOLLOW_HOST_VIEWPORT_BODY_CLASS = "classroom-whiteboard-following-host-focus";

export interface DrawingCanvasProps {
  gameState: DrawingState;
  mode: DrawingMode;
  mySeat: string | null;
  myUserId: string | null;
  showToast: (msg: string) => void;
  isFullscreen?: boolean;
  fillAvailableHeight?: boolean;
  isContainerResizing?: boolean;
  players?: { userId: string; displayName: string }[];
  isVisible?: boolean;
}

export interface DrawingCanvasRef {
  exportPNG: () => Promise<void>;
  clearCanvas: () => void;
  insertImage: (source: Blob, title?: string) => Promise<boolean>;
}

export const DrawingCanvas = forwardRef<DrawingCanvasRef, DrawingCanvasProps>(({
  gameState,
  mode,
  mySeat,
  myUserId,
  showToast,
  isFullscreen,
  fillAvailableHeight = false,
  isContainerResizing = false,
  players,
  isVisible = true
}, ref) => {
  const canonicalMode = mode.kind === "canonical" ? mode : null;
  const localMode = mode.kind === "local" ? mode : null;
  const modeKind = mode.kind;
  const viewportRole = canonicalMode?.viewportRole ?? "independent";
  const subscribeCanonical = canonicalMode?.subscribe;
  const initialYjsUpdate = canonicalMode?.initialSync?.update ?? null;
  const initialYjsSyncToken = canonicalMode?.initialSync?.token ?? null;
  const initialViewport = canonicalMode?.initialViewport ?? null;
  const [excalidrawAPI, setExcalidrawAPI] = useState<any>(null);
  const [excalidrawSceneReady, setExcalidrawSceneReady] = useState(false);
  const [boundToken, setBoundToken] = useState<string | null>(null);
  const canonicalReady = drawingReady(mode.kind, initialYjsSyncToken, boundToken);
  const currentToken = useRef(initialYjsSyncToken);
  React.useLayoutEffect(() => {
    currentToken.current = initialYjsSyncToken;
  }, [initialYjsSyncToken]);
  const excalidrawSceneReadyRef = useRef(false);
  const interactionSurfaceRef = useRef<HTMLDivElement>(null);
  const containerResizingRef = useRef(isContainerResizing);
  const wasContainerResizingRef = useRef(isContainerResizing);
  containerResizingRef.current = isContainerResizing;

  // User details for awareness
  const myPlayer = players?.find((p) => p.userId === myUserId);
  const myDisplayName = myPlayer?.displayName || (myUserId === "solo" ? "משתתף" : mySeat ? `משתתף (${mySeat})` : "משתתף");

  type AuthoritativeYjsSession = ReturnType<typeof createYjsCanvasSession> & {
    canonicalSyncToken?: string;
  };

  const createSession = (
    update?: string | null,
    syncToken?: string | null,
    localUpdates: Uint8Array[] = []
  ): AuthoritativeYjsSession => {
    const session = createYjsCanvasSession("משתתף", "#6366f1");
    if (update) {
      Y.applyUpdate(session.ydoc, base64ToUint8Array(update), YJS_ORIGIN_REMOTE);
    }
    for (const localUpdate of localUpdates) {
      Y.applyUpdate(session.ydoc, localUpdate, YJS_ORIGIN_SYSTEM);
    }
    return { ...session, canonicalSyncToken: syncToken ?? undefined };
  };

  const [yjsSession, setYjsSession] = useState<AuthoritativeYjsSession>(() =>
    createSession(initialYjsUpdate, initialYjsSyncToken, localMode?.initialUpdates)
  );
  const yjsSessionRef = useRef(yjsSession);
  const authoritativeDocumentsRef = useRef(new WeakSet<object>());
  const serverSyncReadyRef = useRef(mode.kind === "local");
  const sendDeltaRef = useRef(canonicalMode?.sendDelta);
  const acknowledgeSyncRef = useRef(canonicalMode?.acknowledgeSync);
  const persistSnapshotRef = useRef(localMode?.persistSnapshot);
  const yjsDestroyTimersRef = useRef(new Map<object, number>());
  const appliedInitialSyncTokenRef = useRef(initialYjsSyncToken);

  const discardRemoteAwareness = useCallback((session: AuthoritativeYjsSession) => {
    const remoteClientIds = [...session.awareness.getStates().keys()].filter(
      (clientId) => clientId !== session.awareness.clientID
    );
    if (remoteClientIds.length > 0) {
      removeAwarenessStates(session.awareness, remoteClientIds, YJS_ORIGIN_REMOTE);
    }
  }, []);

  // DRAWING_SYNC replaces the complete canonical document after a rejected
  // mutation or clear. It is never merged with a browser-owned checkpoint.
  useEffect(() => {
    if (!canonicalMode || !initialYjsUpdate || !initialYjsSyncToken) return;
    if (appliedInitialSyncTokenRef.current === initialYjsSyncToken) return;
    try {
      serverSyncReadyRef.current = false;
      setBoundToken(null);
      appliedInitialSyncTokenRef.current = initialYjsSyncToken;
      // Awareness is not part of a Yjs document update. Always discard the
      // old document's remote cursors before its binding is replaced; this is
      // also a safe fallback if a stale server-side awareness ID was missed.
      discardRemoteAwareness(yjsSession);
      const replacement = createSession(initialYjsUpdate, initialYjsSyncToken);
      authoritativeDocumentsRef.current.add(replacement.ydoc);
      setYjsSession(replacement);
    } catch (err) {
      console.error("Failed to apply canonical drawing state:", err);
      reportCaughtError("Canonical drawing state apply failed", err, { appArea: "drawing", operation: "canonical-state-apply" });
    }
  }, [discardRemoteAwareness, initialYjsSyncToken, initialYjsUpdate, modeKind, yjsSession]);

  useEffect(() => {
    sendDeltaRef.current = canonicalMode?.sendDelta;
    acknowledgeSyncRef.current = canonicalMode?.acknowledgeSync;
    persistSnapshotRef.current = localMode?.persistSnapshot;
  }, [canonicalMode?.acknowledgeSync, canonicalMode?.sendDelta, localMode?.persistSnapshot]);

  useEffect(() => {
    if (modeKind !== "canonical" || initialYjsSyncToken) return;
    serverSyncReadyRef.current = false;
    setBoundToken(null);
  }, [initialYjsSyncToken, modeKind]);

  useEffect(() => {
    yjsSessionRef.current = yjsSession;
  }, [yjsSession]);


  // Update Yjs Awareness user info dynamically when the display name changes
  useEffect(() => {
    if (!yjsSession) return;
    yjsSession.awareness.setLocalState({
      user: {
        name: myDisplayName,
        color: "#6366f1"
      }
    });
  }, [yjsSession, myDisplayName]);

  // Clean up Yjs session on component unmount
  useEffect(() => {
    const pendingDestroy = yjsDestroyTimersRef.current.get(yjsSession.ydoc);
    if (pendingDestroy !== undefined) {
      window.clearTimeout(pendingDestroy);
      yjsDestroyTimersRef.current.delete(yjsSession.ydoc);
    }
    return () => {
      const sessionToDestroy = yjsSession;
      const destroyTimer = window.setTimeout(() => {
        yjsDestroyTimersRef.current.delete(sessionToDestroy.ydoc);
        sessionToDestroy.destroy();
      }, 0);
      yjsDestroyTimersRef.current.set(sessionToDestroy.ydoc, destroyTimer);
    };
  }, [yjsSession]);

  const bindingRef = useRef<ExcalidrawBinding | null>(null);

  // Excalidraw must start from the same source as the binding. A persisted
  // checkpoint can be stale, but the initial canonical Yjs update is already
  // available before the component mounts.
  const initialData = useRef<any>(null);
  if (!initialData.current && canonicalMode) {
    initialData.current = {
      elements: sanitizeExcalidrawElements(yjsToExcalidraw(yjsSession.yElements)),
      files: Object.fromEntries(yjsSession.yAssets.entries()),
      appState: {
        viewBackgroundColor: "#ffffff",
        currentItemTextAlign: canonicalMode.defaultTextAlign
      }
    };
  } else if (!initialData.current && localMode?.initialUpdates?.length) {
    initialData.current = {
      elements: sanitizeExcalidrawElements(yjsToExcalidraw(yjsSession.yElements)),
      files: Object.fromEntries(yjsSession.yAssets.entries()),
      appState: { viewBackgroundColor: "#ffffff" }
    };
  } else if (!initialData.current && gameState.canvas) {
    initialData.current = {
      elements: sanitizeExcalidrawElements(gameState.canvas.elements || []),
      files: gameState.canvas.files || {},
      appState: {
        viewBackgroundColor: "#ffffff"
      }
    };
  }

  // Bind Excalidraw API to Yjs Document
  useEffect(() => {
    if (!excalidrawAPI || !yjsSession || !excalidrawSceneReady) return;
    const { ydoc, yElements, yAssets, awareness } = yjsSession;

    // Populate initial elements into Yjs if brand new document and initial elements exist
    if (
      mode.kind === "local" &&
      yElements.length === 0 &&
      !authoritativeDocumentsRef.current.has(ydoc) &&
      initialData.current
    ) {
      if (initialData.current.elements?.length > 0) {
        populateYElements(yElements, initialData.current.elements, YJS_ORIGIN_SYSTEM);
      }
      if (initialData.current.files && Object.keys(initialData.current.files).length > 0) {
        populateYAssets(yAssets, initialData.current.files, YJS_ORIGIN_SYSTEM);
      }
    }

    // y-excalidraw normally writes every file received from Excalidraw straight
    // into Yjs. Images arrive at their original size, so that is too late to
    // compress them safely. Elements still use the binding; assets are added by
    // handleLocalChange only after they pass the board size budget.
    const elementOnlyApi = new Proxy(excalidrawAPI, {
      get(target, property, receiver) {
        if (property === "onChange") {
          return (listener: (elements: readonly any[], appState: any, files: Record<string, never>) => void) =>
            target.onChange((elements: readonly any[], appState: any) => listener(elements, appState, {}));
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const binding = new ExcalidrawBinding(yElements, yAssets, elementOnlyApi, awareness);
    bindingRef.current = binding;

    let readyFrame: number | undefined;
    if (canonicalMode && yjsSession.canonicalSyncToken) {
      serverSyncReadyRef.current = false;
      readyFrame = window.requestAnimationFrame(() => {
        if (currentToken.current !== yjsSession.canonicalSyncToken) return;
        serverSyncReadyRef.current = true;
        setBoundToken(yjsSession.canonicalSyncToken ?? null);
        if (yjsSession.canonicalSyncToken) {
          acknowledgeSyncRef.current?.(yjsSession.canonicalSyncToken);
        }
      });
    }

    return () => {
      if (readyFrame !== undefined) window.cancelAnimationFrame(readyFrame);
      binding.destroy();
      bindingRef.current = null;
    };
  }, [excalidrawAPI, excalidrawSceneReady, modeKind, yjsSession]);

  // Image compression & file count guards
  const processingFileIdsRef = useRef(new WeakMap<object, Map<string, string>>());
  const observedFileIdsRef = useRef(new WeakMap<object, Set<string>>());
  const imageReconcileTimerRef = useRef<number | null>(null);
  const latestImageChangeRef = useRef<{ elements: readonly any[]; files: any } | null>(null);
  const rejectedImageElementIdsRef = useRef(new Set<string>());
  const localClearVersionRef = useRef(gameState.canvas.clearVersion);
  const localPersistenceRef = useRef(new LocalDrawingPersistenceQueue());
  const draftWarningShownRef = useRef(false);

  const reconcileImageAssets = useCallback(
    (_elements: readonly any[], files: any) => {
      const fileIds = Object.keys(files);
      const activeImageFileIds = new Set<string>();
      const rejectedImageFileIds = new Set<string>();
      for (const element of _elements) {
        if (element?.type !== "image" || element.isDeleted) continue;
        if (typeof element.fileId !== "string") continue;
        if (activeImageFileIds.has(element.fileId)) continue;
        if (activeImageFileIds.size < MAX_IMAGES_PER_BOARD) {
          activeImageFileIds.add(element.fileId);
        } else {
          rejectedImageFileIds.add(element.fileId);
        }
      }

      if (rejectedImageFileIds.size > 0) {
        showToast("הגעת למגבלת התמונות בלוח (מקסימום 10)");
        const newlyRejectedFileIds = [...rejectedImageFileIds].filter(
          (id) => !rejectedImageElementIdsRef.current.has(id)
        );
        newlyRejectedFileIds.forEach((id) => rejectedImageElementIdsRef.current.add(id));
        if (newlyRejectedFileIds.length > 0) {
          window.queueMicrotask(() => {
            const currentElements = excalidrawAPI.getSceneElements();
            excalidrawAPI.updateScene({
              elements: currentElements.map((element: any) =>
                newlyRejectedFileIds.includes(element.fileId)
                  ? { ...element, isDeleted: true, version: (element.version ?? 0) + 1 }
                  : element
              )
            });
          });
        }
      }

      const processingFiles = processingFileIdsRef.current.get(yjsSession.ydoc) ?? new Map<string, string>();
      processingFileIdsRef.current.set(yjsSession.ydoc, processingFiles);

      for (const id of fileIds) {
        const fileData = files[id];
        if (
          !activeImageFileIds.has(id) ||
          !fileData ||
          !isImageDataUrl(fileData.dataURL) ||
          yjsSession.yAssets.has(id)
        ) continue;
        if (processingFiles.get(id) === fileData.dataURL) continue;

        processingFiles.set(id, fileData.dataURL);
        void prepareImageForBoard(fileData.dataURL)
          .then((dataURL) => {
            if (yjsSessionRef.current !== yjsSession || yjsSession.yAssets.has(id)) return;
            if (!dataURL) {
              showToast("לא ניתן להוסיף את התמונה: היא גדולה מדי עבור הלוח");
              return;
            }
            yjsSession.ydoc.transact(() => {
              yjsSession.yAssets.set(id, { ...fileData, dataURL });
            }, YJS_ORIGIN_LOCAL);
          })
          .catch((err) => {
            console.error("Image preparation failed", err);
            reportCaughtError("Drawing image preparation failed", err, { appArea: "drawing", operation: "image-prepare" });
            showToast("לא ניתן לעבד את התמונה");
          });
      }

      // Assets are intentionally managed outside y-excalidraw's default file
      // binding. Remove assets no longer referenced by a live image so a board
      // cannot accumulate image data through repeated insert/delete cycles.
      if (bindingRef.current) {
        const staleAssetIds = [...yjsSession.yAssets.keys()].filter((id) => !activeImageFileIds.has(id));
        if (staleAssetIds.length > 0) {
          yjsSession.ydoc.transact(() => {
            staleAssetIds.forEach((id) => yjsSession.yAssets.delete(id));
          }, YJS_ORIGIN_LOCAL);
        }
      }
    },
    [excalidrawAPI, showToast, yjsSession]
  );

  const handleLocalChange = useCallback(
    (_elements: readonly any[], _appState: any, files: any) => {
      if (!excalidrawSceneReadyRef.current) {
        excalidrawSceneReadyRef.current = true;
        setExcalidrawSceneReady(true);
      }
      if (!excalidrawAPI || !files || !yjsSession || mySeat === null) return;
      const fileIds = Object.keys(files);
      if (fileIds.length === 0 && yjsSession.yAssets.size === 0) return;

      latestImageChangeRef.current = { elements: _elements, files };
      const previousFileIds = observedFileIdsRef.current.get(yjsSession.ydoc) ?? new Set<string>();
      const hasNewFile = fileIds.some((id) => !previousFileIds.has(id));
      observedFileIdsRef.current.set(yjsSession.ydoc, new Set(fileIds));

      if (imageReconcileTimerRef.current !== null) {
        window.clearTimeout(imageReconcileTimerRef.current);
        imageReconcileTimerRef.current = null;
      }
      if (hasNewFile) {
        reconcileImageAssets(_elements, files);
        return;
      }
      imageReconcileTimerRef.current = window.setTimeout(() => {
        imageReconcileTimerRef.current = null;
        const latest = latestImageChangeRef.current;
        if (latest) reconcileImageAssets(latest.elements, latest.files);
      }, 250);
    },
    [excalidrawAPI, mySeat, reconcileImageAssets, yjsSession]
  );

  useEffect(() => () => {
    if (imageReconcileTimerRef.current !== null) {
      window.clearTimeout(imageReconcileTimerRef.current);
      imageReconcileTimerRef.current = null;
    }
    latestImageChangeRef.current = null;
  }, [yjsSession]);

  useEffect(() => {
    if (!excalidrawAPI || viewportRole !== "publish" || !canonicalReady) return;
    const publisher = new DrawingViewportPublisher((viewport) => {
      sendDeltaRef.current?.({ viewport });
    });
    const publishCurrent = (heartbeat: boolean) => {
      const viewport = drawingViewportFromAppState(excalidrawAPI.getAppState());
      if (!viewport) return;
      if (heartbeat) publisher.heartbeat(viewport);
      else publisher.update(viewport);
    };
    const unsubscribe = excalidrawAPI.onScrollChange(
      (scrollX: number, scrollY: number, zoom: unknown) => {
        const viewport = drawingViewportFromAppState({ scrollX, scrollY, zoom });
        if (viewport) publisher.update(viewport);
      }
    );

    // Seed/reseed the server cache after initial binding, reconnect, or a
    // publisher-role change. The sync token dependency makes this explicit.
    publishCurrent(true);
    const heartbeat = window.setInterval(
      () => publishCurrent(true),
      VIEWPORT_HEARTBEAT_INTERVAL_MS
    );
    return () => {
      window.clearInterval(heartbeat);
      unsubscribe();
      publisher.dispose();
    };
  }, [canonicalReady, excalidrawAPI, initialYjsSyncToken, viewportRole]);

  React.useLayoutEffect(() => {
    const blockInteraction = viewportRole === "follow" || (modeKind === "canonical" && !canonicalReady);
    interactionSurfaceRef.current?.toggleAttribute("inert", blockInteraction);
    document.body.classList.toggle(FOLLOW_HOST_VIEWPORT_BODY_CLASS, viewportRole === "follow");
    if (!blockInteraction) return () => document.body.classList.remove(FOLLOW_HOST_VIEWPORT_BODY_CLASS);
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && interactionSurfaceRef.current?.contains(activeElement)) {
      activeElement.blur();
    }
    return () => document.body.classList.remove(FOLLOW_HOST_VIEWPORT_BODY_CLASS);
  }, [canonicalReady, modeKind, viewportRole]);

  const interaction = canonicalMode?.onInteraction;
  const editable = canonicalReady && mySeat !== null && canonicalMode?.canClear === true;
  React.useLayoutEffect(() => {
    const surface = interactionSurfaceRef.current;
    if (surface) interaction?.(editable && !surface.hasAttribute("inert"), !initialYjsSyncToken);
  }, [interaction, editable, initialYjsSyncToken, viewportRole]);

  // Emit local Yjs updates and Awareness changes
  useEffect(() => {
    if (!yjsSession || mySeat === null) return;
    const { ydoc, awareness } = yjsSession;
    if (modeKind === "local" && localMode?.draftStore && !localMode.initialUpdates?.length) {
      void localMode.draftStore.replaceWithSnapshot(Y.encodeStateAsUpdate(ydoc)).catch(() => {
        if (!draftWarningShownRef.current) {
          draftWarningShownRef.current = true;
          showToast("שמירת החירום המקומית אינה זמינה; השמירה המקוונת תמשיך לפעול");
        }
      });
    }

    const handleDocUpdate = (update: Uint8Array, origin: any) => {
      if (modeKind === "canonical" && !serverSyncReadyRef.current) return;
      if (modeKind === "local" && origin !== YJS_ORIGIN_SYSTEM && origin !== YJS_ORIGIN_REMOTE) {
        localPersistenceRef.current.markDirty();
        void localMode?.draftStore?.append(update).catch(() => {
          if (!draftWarningShownRef.current) {
            draftWarningShownRef.current = true;
            showToast("שמירת החירום המקומית אינה זמינה; השמירה המקוונת תמשיך לפעול");
          }
        });
      }
      // Only broadcast local user drawing edits (skip remote updates and system initializations)
      if (modeKind === "canonical" && origin !== YJS_ORIGIN_REMOTE && origin !== YJS_ORIGIN_SYSTEM) {
        sendDeltaRef.current?.({
          yjsUpdate: uint8ArrayToBase64(update)
        });
      }
    };

    const handleAwarenessUpdate = ({ added, updated, removed }: any, origin: any) => {
      if (modeKind !== "canonical" || !serverSyncReadyRef.current) return;
      if (origin !== YJS_ORIGIN_REMOTE && origin !== YJS_ORIGIN_SYSTEM) {
        const changedClients = [...added, ...updated, ...removed];
        if (changedClients.length > 0) {
          const encoded = encodeAwarenessUpdate(awareness, changedClients);
          sendDeltaRef.current?.({
            yjsAwareness: uint8ArrayToBase64(encoded),
            yjsAwarenessClientIds: changedClients
          });
        }
      }
    };

    ydoc.on("update", handleDocUpdate);
    awareness.on("update", handleAwarenessUpdate);

    return () => {
      if (modeKind === "canonical" && serverSyncReadyRef.current) {
        sendDeltaRef.current?.({ yjsAwarenessRemove: [awareness.clientID] });
      }
      ydoc.off("update", handleDocUpdate);
      awareness.off("update", handleAwarenessUpdate);
    };
  }, [localMode?.draftStore, localMode?.initialUpdates, modeKind, mySeat, showToast, yjsSession]);

  // Subscribe to remote live deltas and Yjs sync messages
  const lastHostViewportRef = useRef<DrawingViewport | null>(null);

  useEffect(() => {
    if (!subscribeCanonical || !yjsSession) return;
    const { ydoc, yElements, awareness } = yjsSession;

    const unsubscribe = subscribeCanonical((payload) => {
      if (!payload) return;
      const delta = payload.delta || payload;

      const yjsUpdate = delta.yjsUpdate;
      const yjsAwareness = delta.yjsAwareness;
      const yjsAwarenessRemove = delta.yjsAwarenessRemove;

      // Handle Yjs document update
      if (yjsUpdate) {
        try {
          const bytes = base64ToUint8Array(yjsUpdate);
          Y.applyUpdate(ydoc, bytes, YJS_ORIGIN_REMOTE);
          deduplicateYElements(yElements);
        } catch (err) {
          console.error("Failed to apply remote Yjs update:", err);
          reportCaughtError("Remote drawing update apply failed", err, { appArea: "drawing", operation: "yjs-update" });
        }
      }

      // Handle Yjs awareness update
      if (yjsAwareness) {
        try {
          const bytes = base64ToUint8Array(yjsAwareness);
          applyAwarenessUpdate(awareness, bytes, YJS_ORIGIN_REMOTE);
        } catch (err) {
          console.error("Failed to apply remote Yjs awareness:", err);
          reportCaughtError("Remote drawing awareness apply failed", err, { appArea: "drawing", operation: "yjs-awareness" });
        }
      }

      if (Array.isArray(yjsAwarenessRemove)) {
        const clientIds = yjsAwarenessRemove.filter((clientId: unknown) => Number.isSafeInteger(clientId));
        if (clientIds.length > 0) {
          removeAwarenessStates(awareness, clientIds, YJS_ORIGIN_REMOTE);
        }
      }

      // Handle host viewport focus sync
      if (delta.viewport && viewportRole === "follow" && excalidrawAPI) {
        const viewport = drawingViewportFromAppState(delta.viewport);
        if (!viewport || sameDrawingViewport(lastHostViewportRef.current, viewport)) return;
        lastHostViewportRef.current = viewport;
        excalidrawAPI.updateScene({
          appState: {
            scrollX: viewport.scrollX,
            scrollY: viewport.scrollY,
            zoom: { value: viewport.zoom }
          },
          commitToHistory: false
        });
      }
    });

    return () => {
      unsubscribe();
    };
  }, [discardRemoteAwareness, excalidrawAPI, subscribeCanonical, viewportRole, yjsSession]);

  useEffect(() => {
    if (!initialViewport || viewportRole !== "follow" || !excalidrawAPI) return;
    lastHostViewportRef.current = initialViewport;
    excalidrawAPI.updateScene({
      appState: {
        scrollX: initialViewport.scrollX,
        scrollY: initialViewport.scrollY,
        zoom: { value: initialViewport.zoom }
      },
      commitToHistory: false
    });
  }, [excalidrawAPI, initialViewport, viewportRole]);

  const persistLocalSnapshot = useCallback(() => {
    if (!localMode) return;
    void localPersistenceRef.current.flush(
      () => createLocalDrawingSnapshot(
        sanitizeExcalidrawElements(yjsToExcalidraw(yjsSession.yElements)),
        Object.fromEntries(yjsSession.yAssets.entries()),
        localClearVersionRef.current
      ),
      async (snapshot) => {
        await persistSnapshotRef.current?.(snapshot);
        if (localMode?.draftStore) {
          await localMode.draftStore.replaceWithSnapshot(Y.encodeStateAsUpdate(yjsSession.ydoc));
        }
      }
    ).catch(() => {
        showToast("שמירת הלוח נכשלה. השינוי הבא יפעיל שמירה נוספת.");
      });
  }, [localMode, showToast, yjsSession]);

  useEffect(() => {
    if (!localMode) return;
    const interval = window.setInterval(persistLocalSnapshot, 2_000);
    return () => {
      window.clearInterval(interval);
      persistLocalSnapshot();
    };
  }, [localMode, persistLocalSnapshot]);

  // Expose exportPNG function to parent via ref
  useImperativeHandle(ref, () => ({
    clearCanvas: () => {
      if (!localMode) return;
      localClearVersionRef.current += 1;
      replaceYElements(yjsSession.yElements, [], YJS_ORIGIN_LOCAL);
      clearYAssets(yjsSession.yAssets, YJS_ORIGIN_LOCAL);
      localPersistenceRef.current.markDirty();
    },
    exportPNG: async () => {
      if (!excalidrawAPI) return;
      try {
        showToast("מכין קובץ לייצוא...");
        const elements = excalidrawAPI.getSceneElements();
        const files = excalidrawAPI.getFiles();
        const appState = excalidrawAPI.getAppState();

        const { exportToBlob } = await import("@excalidraw/excalidraw");

        const blob = await exportToBlob({
          elements,
          appState: {
            ...appState,
            exportBackground: true,
            viewBackgroundColor: "#ffffff"
          },
          files,
          getDimensions: (width: number, height: number) => ({ width: width * 1.5, height: height * 1.5 })
        });

        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `whiteboard-${Date.now()}.png`;
        a.click();
        window.URL.revokeObjectURL(url);
        showToast("הקובץ יוצא בהצלחה!");
      } catch (err) {
        console.error("Export failed", err);
        reportCaughtError("Drawing export failed", err, { appArea: "drawing", operation: "export" });
        showToast("ייצוא הקובץ נכשל");
      }
    },
    insertImage: async (source: Blob, title?: string) => {
      if (!excalidrawAPI || mySeat === null || !serverSyncReadyRef.current) {
        showToast("לוח השרטוט עדיין אינו מוכן להוספת העמוד");
        return false;
      }
      const currentElements = excalidrawAPI.getSceneElements();
      const imageCount = currentElements.filter((element: any) => element.type === "image" && !element.isDeleted).length;
      if (imageCount >= MAX_IMAGES_PER_BOARD) {
        showToast(`הגעת למגבלת התמונות בלוח (מקסימום ${MAX_IMAGES_PER_BOARD})`);
        return false;
      }
      try {
        const originalDataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("image_read_failed"));
          reader.onerror = () => reject(reader.error ?? new Error("image_read_failed"));
          reader.readAsDataURL(source);
        });
        const dataURL = await prepareImageForBoard(originalDataUrl);
        if (!dataURL) {
          showToast("לא ניתן להוסיף את העמוד: התמונה גדולה מדי עבור הלוח");
          return false;
        }
        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
          const next = new Image();
          next.onload = () => resolve(next);
          next.onerror = () => reject(new Error("image_decode_failed"));
          next.src = dataURL;
        });
        const appState = excalidrawAPI.getAppState();
        const { convertToExcalidrawElements, viewportCoordsToSceneCoords } = await import("@excalidraw/excalidraw");
        const center = viewportCoordsToSceneCoords({
          clientX: appState.offsetLeft + appState.width / 2,
          clientY: appState.offsetTop + appState.height / 2
        }, appState);
        const visibleWidth = appState.width / appState.zoom.value;
        const visibleHeight = appState.height / appState.zoom.value;
        const scale = Math.min(
          1,
          (visibleWidth * 0.75) / image.naturalWidth,
          (visibleHeight * 0.75) / image.naturalHeight
        );
        const width = Math.max(1, Math.round(image.naturalWidth * scale));
        const height = Math.max(1, Math.round(image.naturalHeight * scale));
        const fileId = crypto.randomUUID();
        const [element] = convertToExcalidrawElements([{
          type: "image",
          x: center.x - width / 2,
          y: center.y - height / 2,
          width,
          height,
          fileId: fileId as any,
          status: "saved"
        }], { regenerateIds: true });
        const mimeType = dataURL.slice(5, dataURL.indexOf(";"));
        excalidrawAPI.addFiles([{
          id: fileId,
          dataURL,
          mimeType,
          created: Date.now()
        }]);
        excalidrawAPI.updateScene({
          elements: [...currentElements, element],
          appState: { selectedElementIds: { [element.id]: true } },
          commitToHistory: true
        });
        showToast(title ? `העמוד „${title}” נוסף ללוח` : "העמוד נוסף ללוח");
        return true;
      } catch (error) {
        console.error("Whiteboard image insertion failed", error);
        reportCaughtError("Whiteboard image insertion failed", error, { appArea: "drawing", operation: "image-insert" });
        showToast("לא ניתן להוסיף את העמוד ללוח השרטוט");
        return false;
      }
    }
  }), [excalidrawAPI, localMode, mySeat, showToast, yjsSession]);

  // Handle pointer update from Excalidraw component
  const handlePointerUpdate = useCallback(
    (payload: any) => {
      if (bindingRef.current) {
        bindingRef.current.onPointerUpdate(payload);
      }
    },
    []
  );

  const setExcalidrawAPISafely = useCallback((api: any) => {
    if (!api) {
      setExcalidrawAPI(null);
      return;
    }
    // Read-only viewers do not necessarily trigger Excalidraw's onChange
    // callback on mount. Mark the scene ready when the API is available so
    // the Yjs binding is attached before the first remote drawing delta.
    if (!excalidrawSceneReadyRef.current) {
      excalidrawSceneReadyRef.current = true;
      setExcalidrawSceneReady(true);
    }
    // Wrap addFiles
    if (api.addFiles && !api._isWrappedAddFiles) {
      const origAddFiles = api.addFiles.bind(api);
      api.addFiles = (files: any) => {
        let fileList: any[] = [];
        if (Array.isArray(files)) {
          fileList = files;
        } else if (files && typeof files === "object") {
          fileList = Object.values(files);
        }
        const validFiles = fileList.filter((f) => f && typeof f === "object" && typeof f.id === "string");
        if (validFiles.length > 0) {
          origAddFiles(validFiles);
        }
      };
      api._isWrappedAddFiles = true;
    }

    // Wrap updateScene
    if (api.updateScene && !api._isWrappedUpdateScene) {
      const origUpdateScene = api.updateScene.bind(api);
      api.updateScene = (opts: any) => {
        if (opts && Array.isArray(opts.elements)) {
          opts = {
            ...opts,
            elements: sanitizeExcalidrawElements(opts.elements)
          };
        }
        origUpdateScene(opts);
      };
      api._isWrappedUpdateScene = true;
    }

    setExcalidrawAPI(api);
  }, []);

  // Excalidraw caches its container's viewport offsets. A board kept mounted
  // under display:none retains the old offset after the classroom camera area
  // expands and contracts, so pointer input lands above the cursor. Refresh
  // once after reveal and again after the 300ms classroom layout transition.
  useEffect(() => {
    if (!isVisible || !excalidrawAPI?.refresh) return;
    const frame = window.requestAnimationFrame(() => excalidrawAPI.refresh());
    const transitionTimer = window.setTimeout(() => excalidrawAPI.refresh(), 350);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(transitionTimer);
    };
  }, [excalidrawAPI, isVisible]);

  // Classroom camera rails and side panels can resize the mounted board without
  // toggling visibility. Excalidraw caches its container geometry, so refresh
  // after a real container resize as well as after the hide/show transition.
  useEffect(() => {
    const surface = interactionSurfaceRef.current;
    if (!surface || !excalidrawAPI?.refresh || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    let settledTimer: number | null = null;
    const refresh = () => excalidrawAPI.refresh();
    const scheduleRefresh = () => {
      if (containerResizingRef.current) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(refresh);
      if (settledTimer !== null) window.clearTimeout(settledTimer);
      settledTimer = window.setTimeout(refresh, 220);
    };
    const observer = new ResizeObserver(scheduleRefresh);
    observer.observe(surface);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      if (settledTimer !== null) window.clearTimeout(settledTimer);
    };
  }, [excalidrawAPI]);

  useEffect(() => {
    const resizeJustEnded = wasContainerResizingRef.current && !isContainerResizing;
    wasContainerResizingRef.current = isContainerResizing;
    if (!resizeJustEnded || !isVisible || !excalidrawAPI?.refresh) return;
    const frame = window.requestAnimationFrame(() => excalidrawAPI.refresh());
    return () => window.cancelAnimationFrame(frame);
  }, [excalidrawAPI, isContainerResizing, isVisible]);

  return (
    <div
      className={cn(
        "relative w-full overflow-hidden rounded-2xl border border-white/10 bg-slate-950/20 shadow-inner",
        isFullscreen || fillAvailableHeight ? "h-full" : "h-[650px]",
        mySeat === null && "drawing-read-only",
        (viewportRole === "follow" || (modeKind === "canonical" && !canonicalReady)) && "drawing-interaction-blocked"
      )}
    >
      {!canonicalReady && (
        <div role="status" className="absolute inset-x-0 top-3 z-50 mx-auto w-fit rounded-xl bg-slate-900 px-4 py-2 font-bold text-white">
          הציור מושהה עד לסנכרון הלוח…
        </div>
      )}
      <style>{`
        /* Remove report/feedback button */
        #feedback-trigger-btn,
        button#feedback-trigger-btn,
        .excalidraw #feedback-trigger-btn,
        .excalidraw .help-icon,
        .excalidraw button[aria-label*="feedback"],
        .excalidraw button[aria-label*="Feedback"],
        .excalidraw button[title*="feedback"],
        .excalidraw button[title*="Feedback"],
        .excalidraw [aria-label*="report"],
        .excalidraw [aria-label*="Report"],
        .excalidraw .excalidraw-feedback-button {
          display: none !important;
        }

        /* Canvas cursor labels use text-align: start. Keep their anchor LTR
           even though the application shell is RTL, so a Hebrew name stays
           inside the left-anchored label drawn beside its cursor. */
        .excalidraw canvas {
          direction: ltr;
        }

        /* Excalidraw does not expose a UI option for these social-menu links. */
        .excalidraw a[href="https://github.com/excalidraw/excalidraw"],
        .excalidraw a[href="https://x.com/excalidraw"],
        .excalidraw a[href="https://discord.gg/UexuTaE"] {
          display: none !important;
        }

        /* Remove .dropdown-menu-button for participants without board privileges */
        .drawing-read-only .dropdown-menu-button {
          display: none !important;
        }

        /* Followers receive the host viewport and must not pan or zoom locally. */
        .drawing-interaction-blocked .excalidraw-interaction-surface {
          pointer-events: none;
          touch-action: none;
          user-select: none;
        }

        .drawing-interaction-blocked .zoom-actions,
        .${FOLLOW_HOST_VIEWPORT_BODY_CLASS} .zoom-actions,
        .${FOLLOW_HOST_VIEWPORT_BODY_CLASS} .zoom-in-button,
        .${FOLLOW_HOST_VIEWPORT_BODY_CLASS} .zoom-out-button,
        .${FOLLOW_HOST_VIEWPORT_BODY_CLASS} .reset-zoom-button {
          display: none !important;
          pointer-events: none !important;
        }
      `}</style>

      <Suspense
        fallback={
          <div className="flex h-full w-full items-center justify-center bg-slate-50 dark:bg-slate-950/40">
            <div className="flex flex-col items-center gap-3">
              <div className="h-10 w-10 animate-spin rounded-full border-4 border-indigo-500 border-t-transparent" />
              <p className="text-sm font-semibold text-slate-600 dark:text-white/55">טוען לוח ציור...</p>
            </div>
          </div>
        }
      >
        <div
          ref={interactionSurfaceRef}
          className="excalidraw-interaction-surface h-full w-full"
        >
          <ExcalidrawComponent
            excalidrawAPI={setExcalidrawAPISafely}
            onChange={handleLocalChange}
            onPointerUpdate={handlePointerUpdate}
            theme="light"
            autoFocus={false}
            handleKeyboardGlobally={false}
            viewModeEnabled={mySeat === null}
            initialData={initialData.current}
            UIOptions={{
              canvasActions: {
                changeViewBackgroundColor: false,
                clearCanvas: false,
                export: false,
                loadScene: false,
                saveToActiveFile: false,
                toggleTheme: false
              }
            }}
          />
        </div>
      </Suspense>
    </div>
  );
});

DrawingCanvas.displayName = "DrawingCanvas";
