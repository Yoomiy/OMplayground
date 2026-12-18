import { useEffect, useState } from "react";
import type {
  BreakoutMpState,
  ChessState,
  ConnectFourState,
  DrawingState,
  MemoryState,
  TicTacToeState
} from "@playground/game-logic";
import type { CanonicalDrawingMode } from "@/games/drawing/drawingMode";
import { lazyImportWithRetry } from "@/lib/lazyImport";

export interface BoardProps {
  gameState: unknown;
  mySymbol: string | null;
  myUserId: string;
  onIntent: (intent: unknown) => void;
  onLiveDelta?: (delta: unknown) => void;
  subscribeLiveDeltas?: (cb: (payload: unknown) => void) => () => void;
  isHost?: boolean;
  endOverlay?: { kind: "won" | "draw" | "stopped"; winner?: string } | null;
  rematch?: { requestedBy: string; accepted: string[]; refused: string[] } | null;
  canVoteRematch?: boolean;
  canDeclineRematch?: boolean;
  rematchClosed?: import("@/lib/rematchPresentation").RematchClosure | null;
  canRequestRematch?: boolean;
  acceptedRematch?: boolean;
  refusedRematch?: boolean;
  onRequestRematch?: () => void;
  onRespondRematch?: (accept: boolean) => void;
  onGoHome?: () => void;
  paused?: boolean;
  players?: Array<{ userId: string; displayName: string }>;
  connectedPlayers?: Array<{ userId: string; displayName: string }>;
  drawingMode?: CanonicalDrawingMode;
}

export interface BoardRegistryEntry {
  component: (props: BoardProps) => JSX.Element;
}

const BOARD_LOADERS: Record<
  string,
  () => Promise<BoardRegistryEntry>
> = {
  chess: async () => {
    const { ChessBoard } = await lazyImportWithRetry(() => import("@/games/ChessBoard"));
    return {
      component: ({
        gameState,
        mySymbol,
        onIntent,
        isHost,
        endOverlay,
        rematch,
        canVoteRematch,
        canDeclineRematch,
        rematchClosed,
        canRequestRematch,
        acceptedRematch,
        refusedRematch,
        onRequestRematch,
        onRespondRematch,
        onGoHome
      }) => (
        <ChessBoard
          gameState={gameState as ChessState}
          mySeat={mySymbol === "w" || mySymbol === "b" ? mySymbol : null}
          onIntent={(intent) => onIntent(intent)}
          isHost={isHost}
          sessionEnd={
            endOverlay
              ? {
                  kind: endOverlay.kind,
                  winner: endOverlay.kind === "won" ? endOverlay.winner : undefined
                }
              : null
          }
          rematch={rematch}
          canRequestRematch={
            !!canRequestRematch && !!endOverlay && endOverlay.kind !== "stopped" && !rematch
          }
          canVoteRematch={canVoteRematch}
          canDeclineRematch={canDeclineRematch}
          rematchClosed={rematchClosed}
          acceptedRematch={acceptedRematch}
          refusedRematch={refusedRematch}
          onRequestRematch={onRequestRematch}
          onRespondRematch={onRespondRematch}
          onGoHome={onGoHome}
        />
      )
    };
  },
  tictactoe: async () => {
    const { TicTacToeBoard } = await lazyImportWithRetry(() => import("@/games/TicTacToeBoard"));
    return {
      component: ({ gameState, mySymbol, onIntent }) => (
        <TicTacToeBoard
          gameState={gameState as TicTacToeState}
          mySymbol={mySymbol === "X" || mySymbol === "O" ? mySymbol : null}
          onCellPress={(i) => onIntent({ cellIndex: i })}
        />
      )
    };
  },
  connectfour: async () => {
    const { ConnectFourBoard } = await lazyImportWithRetry(() => import("@/games/ConnectFourBoard"));
    return {
      component: ({ gameState, mySymbol, onIntent }) => (
        <ConnectFourBoard
          gameState={gameState as ConnectFourState}
          mySeat={mySymbol === "R" || mySymbol === "Y" ? mySymbol : null}
          onIntent={(intent) => onIntent(intent)}
        />
      )
    };
  },
  memory: async () => {
    const { MemoryBoard } = await lazyImportWithRetry(() => import("@/games/MemoryBoard"));
    return {
      component: ({ gameState, myUserId, onIntent }) => (
        <MemoryBoard
          gameState={gameState as MemoryState}
          myUserId={myUserId}
          onIntent={(intent) => onIntent(intent)}
        />
      )
    };
  },
  drawing: async () => {
    const { DrawingBoard } = await lazyImportWithRetry(() => import("@/games/DrawingBoard"));
    return {
      component: ({
        gameState,
        mySymbol,
        myUserId,
        players,
        drawingMode
      }) => drawingMode ? (
          <DrawingBoard
            gameState={gameState as DrawingState}
            mode={drawingMode}
            mySeat={mySymbol}
            myUserId={myUserId}
            players={players}
          />
        ) : (
          <div className="p-4 text-center text-rose-300">Drawing synchronization is unavailable.</div>
        )
    };
  },
  breakout: async () => {
    const { BreakoutMpBoard } = await lazyImportWithRetry(() => import("@/games/BreakoutMpBoard"));
    return {
      component: ({
        gameState,
        mySymbol,
        myUserId,
        onIntent,
        onLiveDelta,
        subscribeLiveDeltas,
        paused,
        players,
        connectedPlayers,
        endOverlay
      }) => (
        <BreakoutMpBoard
          gameState={gameState as BreakoutMpState}
          mySymbol={mySymbol as "A" | "B" | null}
          myUserId={myUserId}
          onIntent={(intent) => onIntent(intent)}
          onLiveDelta={onLiveDelta}
          subscribeLiveDeltas={subscribeLiveDeltas}
          paused={paused}
          players={players}
          connectedPlayers={connectedPlayers}
          endOverlay={endOverlay}
        />
      )
    };
  }
};

export function LazyGameBoard({
  gameKey,
  boardProps,
  onStartup
}: {
  gameKey: string;
  boardProps: BoardProps;
  onStartup?: (game: string, loaded: boolean) => void;
}) {
  const [entry, setEntry] = useState<BoardRegistryEntry | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEntry(null);
    setLoadError(null);
    const loader = BOARD_LOADERS[gameKey];
    if (!loader) {
      setLoadError(`unsupported:${gameKey}`);
      return;
    }
    void loader()
      .then((loaded) => {
        if (!cancelled) setEntry(loaded);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "load failed");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [gameKey]);

  // Effects only run after the loaded board has committed successfully.
  useEffect(() => {
    if (entry || loadError) onStartup?.(gameKey, Boolean(entry));
  }, [entry, loadError, gameKey, onStartup]);

  if (loadError) {
    return (
      <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm font-bold text-amber-300">
        משחק לא נתמך בלקוח: {gameKey}
      </p>
    );
  }
  if (!entry) {
    return (
      <div className="flex min-h-[320px] items-center justify-center text-sm font-medium text-slate-500">
        טוען משחק…
      </div>
    );
  }
  return entry.component(boardProps);
}
