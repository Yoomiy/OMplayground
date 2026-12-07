---
name: playground-add-game
description: Add a new game (or port a legacy old_project game) to The Playground without modifying the generic room/socket server. Covers the GameModule contract in packages/game-logic, the dumb board component + BOARD_REGISTRY wiring in apps/web, the games-catalog SQL the user must run, and how the already-generic lifecycle (join, intent, stop, host disconnect, recess pause/resume) interacts with the new game. Use when the user asks to add, port, implement, wire up, or migrate a game (tictactoe, connectfour, memory, chess, drawing, etc.), when touching packages/game-logic/src, or when registering a new gameKey.
---

# Adding a Game to The Playground

The game server is **already generic**. A new game is almost entirely pure logic + a dumb React board + one registry entry on each side + one row in the `games` catalog. You should rarely need to touch `apps/game-server/src/index.ts` or `room.ts`.

## Choose mode first (important)

Before implementing, decide whether the new game is **multiplayer** or **solo**:

- **Multiplayer game** (challenge/open-session): follow the full `GameModule` + `BOARD_REGISTRY` workflow in this skill.
- **Solo game** (single-player local gameplay): do **not** add a `GameModule`; build a pure client component under `apps/web/src/games-solo`, register it in `apps/web/src/game/SoloGameContainer.tsx`, and route via `/solo/:gameKey`.

Catalog (`public.games`) must set `is_multiplayer` correctly because Home/Challenge flows depend on it.

Dedicated action runtimes such as Rocket/Wobble follow the
[multiplayer integration contract](../../../docs/multiplayer-game-integration.md),
not the board `GameModule` recipe. Iframe wrappers also need bounded startup,
validated engine readiness and parent-owned Retry/telemetry; see
[embedded game recovery](../../../docs/embedded-game-recovery.md).

**Known catalog splits / hidden games:**
- **chess** (MP, `GameModule`) vs **chess-solo** (solo, Stockfish client — no `GameModule`).
- **breakout-solo** (solo, iframe) vs **breakout** MP (`breakoutMpModule`) — MP row exists but **`is_active = false`** until sync/latency is fixed; code remains in registry.

## The contract (read this first)

Every game implements `GameModule<State, Intent>` from `@playground/game-logic` (defined in [registry.ts](../../../packages/game-logic/src/registry.ts)):

```ts
export interface GameModule<State, Intent = unknown> {
  key: string;               // matches games.game_url in Supabase
  minPlayers: number;
  maxPlayers: number;
  initialState(players: GameSeat[]): State;   // seats come from server in join order
  applyIntent(state: State, playerId: string, intent: Intent):
    | { ok: true;  state: State; outcome?: GameOutcome }
    | { ok: false; error: { code: string; message: string } };
  isTerminal(state: State): boolean;
}
```

Hard rules:

- **`State` must be JSON-serializable.** It is broadcast in `ROOM_SNAPSHOT` and persisted into `game_sessions.game_state` at boundaries (game end, stop, recess pause). No class instances, no `Map`/`Set`, no `Date`.
- **`applyIntent` is pure.** No side effects, no Date.now, no Math.random with hidden state. If you need randomness, store the seed inside `State`.
- **Never trust the client.** Derive the caller's seat (symbol / color / team) from `state.seats[playerId]`, not from the intent. See [tictactoe.ts](../../../packages/game-logic/src/tictactoe.ts) for the canonical pattern.
- **Outcome is set only when terminal** and only on the winning transition (`{ kind: "won", winner }` or `{ kind: "draw" }`). The server uses it to fire `GAME_ENDED` + persist.
- **Intent shape is small and game-specific.** Example payloads sent over the wire: `{ cellIndex: 4 }`, `{ column: 3 }`, `{ cardId: "7H" }`. The client sends `{ sessionId, intent }`, the server passes `intent` straight into `applyIntent`.

## What the generic layer already does for you

Do not re-implement any of these:

| Concern | Where | Notes |
|---|---|---|
| `JOIN_ROOM` / seat assignment | [index.ts](../../../apps/game-server/src/index.ts) + [room.ts](../../../apps/game-server/src/room.ts) `assignPlayer` | While `room.players.size < minPlayers`, the server re-calls `module.initialState(seats)` on every join so seats repopulate. Once full, state is frozen. |
| `INTENT_GAME` dispatch | `index.ts` → `applyIntent(room, userId, payload.intent)` | Broadcasts `ROOM_SNAPSHOT`, fires `GAME_ENDED` + `persistGameEnded` when `outcome` returned. |
| Host end / pause / resume | `PAUSE_GAME`, `RESUME_GAME`, `STOP_GAME` in `index.ts`; lifecycle helpers in `lifecycle.ts` | Nothing to do per game. End is final; pause snapshots state; resume is automatic once all roster players reconnect. |
| Host disconnect / transfer | `removePlayerFromRoom` | New host picked from remaining players; no per-game hook. |
| Recess end → pause snapshot | `recessSweep.ts` + `persistRecessPause` | Persists your `State` blob verbatim. |
| Stale-pause cleanup (24h) | `cleanupStalePausedSessions` in `lifecycle.ts` | |
| Consent rematch | `REMATCH` + `REMATCH_RESPONSE` in `index.ts`; canonical policy in `packages/game-logic/src/rematch.ts` | Available after terminal outcomes; declining or leaving closes the offer for everyone. Only connected acceptors enter the next round. |

Paused multiplayer sessions are rehydrated from `game_sessions.game_state`. While paused, only the original `player_ids` roster may rejoin, the room lists connected/missing players, and play resumes automatically once all remaining roster players are connected. If a player removes a paused game from Home, the roster shrinks; the session completes if the roster drops below `games.min_players`.

For challenge entry/withdrawal and rematch exit semantics, use
[social lifecycle](../../../docs/social-lifecycle.md). Accepted challenges remain
entry points until both players actually enter together; removal resolves the
invitation and, when applicable, ends the withdrawing player's participation.
Do not implement independent invitation or rematch rules inside a game board.

## Files you will touch for every new game

For **multiplayer games**:

1. `packages/game-logic/src/<gameKey>.ts` — pure rules + exported `<gameKey>Module`.
2. `packages/game-logic/src/index.ts` — one line in `registry`.
3. `packages/game-logic/src/<gameKey>.test.ts` — pure unit tests (see `playground-backend-qa` skill).
4. `apps/web/src/games/<GameKey>Board.tsx` — dumb React component: props = `{ gameState, mySymbol, onCellPress/onIntent }`, no sockets, no fetch.
5. `apps/web/src/game/GameSessionContainer.tsx` — one entry in `BOARD_REGISTRY`.
6. **Tell the user** the SQL to insert a `games` row. Do not run it for them.

For **solo games**:

1. `apps/web/src/games-solo/<GameKey>Solo.tsx` — pure local React state, no socket/supabase calls.
2. `apps/web/src/game/SoloGameContainer.tsx` — add one `SOLO_LOADERS` entry. For an iframe game, use `SoloGameFrame` and register the iframe route keys as described in the [solo game integration guide](../../../docs/solo-game-integration.md).
3. **Tell the user** the SQL to insert/update a `games` row with `is_multiplayer=false`. Do not run it for them.

Do not touch: `apps/game-server/src/index.ts`, `room.ts`, `lifecycle.ts`, `sessionPersistence.ts`, `recessSweep.ts` — **unless** the user explicitly asked for a cross-cutting change. Existing per-game exceptions in `index.ts`: `chess` (rematch seat order), `breakout` (rematch disabled).

## Step-by-step workflow

### 1. Write the pure module

Template (mirror [tictactoe.ts](../../../packages/game-logic/src/tictactoe.ts)):

```ts
import type { GameModule, GameOutcome, GameSeat } from "./registry";

export interface MyGameState {
  /* public fields: what every player sees */
  seats?: Record<string, string /* seat label, e.g. "red" | "yellow" */>;
  status: "playing" | "won" | "draw";
  winner: string | null;
  /* ...game-specific data (board, turn, deck, ...)... */
}

export interface MyGameIntent {
  /* shape sent by the client, e.g. { column: number } */
}

function initialMyGameState(): Omit<MyGameState, "seats"> {
  return { status: "playing", winner: null /* ... */ };
}

export const myGameModule: GameModule<MyGameState, MyGameIntent> = {
  key: "mygame",
  minPlayers: 2,
  maxPlayers: 2,
  initialState(players: GameSeat[]) {
    const seats: Record<string, string> = {};
    players.forEach((p, i) => { seats[p.userId] = i === 0 ? "red" : "yellow"; });
    return { ...initialMyGameState(), seats };
  },
  applyIntent(state, playerId, intent) {
    const seat = state.seats?.[playerId];
    if (!seat) return { ok: false, error: { code: "NOT_IN_ROOM", message: "Player not in session" } };
    /* validate intent shape, turn order, legality — return ok:false on any violation */
    /* compute nextState; detect terminal */
    let outcome: GameOutcome | undefined;
    if (nextState.status === "won" && nextState.winner) outcome = { kind: "won", winner: nextState.winner };
    else if (nextState.status === "draw")               outcome = { kind: "draw" };
    return { ok: true, state: nextState, outcome };
  },
  isTerminal(state) { return state.status === "won" || state.status === "draw"; },
};
```

Error-code conventions already in use (reuse where applicable): `NOT_IN_ROOM`, `WRONG_PLAYER`, `GAME_OVER`, `BAD_INTENT`, plus one game-specific code per kind of violation (e.g. `CELL_TAKEN`, `COLUMN_FULL`).

### 2. Register in the logic package

In [packages/game-logic/src/index.ts](../../../packages/game-logic/src/index.ts):

```ts
export * from "./mygame";
import { myGameModule } from "./mygame";

const registry: Record<string, AnyGameModule> = {
  [tictactoeModule.key]: tictactoeModule as AnyGameModule,
  [myGameModule.key]:     myGameModule    as AnyGameModule,   // add
};
```

### 3. Write pure logic tests

Follow the `playground-backend-qa` skill: `it("transitions to won on …")`, `it("rejects out-of-turn move with WRONG_PLAYER")`, `it("rejects occupied cell / full column / invalid card")`, `it("returns draw on full board with no winner")`. Do not import from `apps/game-server`.

### 4. Build the dumb board component

`apps/web/src/games/<GameKey>Board.tsx`. Rules from `.cursor/rules/playground-architecture.mdc`:

- No `fetch`, no `supabase`, no `socket.io-client` inside the board.
- Props only: `gameState`, seat info (e.g. `mySeat: "red" | "yellow" | null`), and a single `onIntent`/`onCellPress` callback.
- Disable inputs whenever `gameState.status !== "playing"`, `mySeat == null`, or it is not my turn. See [TicTacToeBoard.tsx](../../../apps/web/src/games/TicTacToeBoard.tsx).
- Tailwind + shadcn only (no new UI libs).

### 5. Register the board in the container

In [apps/web/src/game/GameSessionContainer.tsx](../../../apps/web/src/game/GameSessionContainer.tsx), extend `BOARD_REGISTRY`:

```ts
const BOARD_REGISTRY: Record<string, BoardRegistryEntry> = {
  tictactoe: { component: /* existing */ },
  mygame: {
    component: ({ gameState, mySymbol, onIntent }) => (
      <MyGameBoard
        gameState={gameState as MyGameState}
        mySeat={mySymbol as "red" | "yellow" | null}
        onIntent={(i) => onIntent(i)}   // i is whatever MyGameIntent expects
      />
    ),
    fullscreen: false, // set true when the game should occupy the viewport
  },
};
```

`mySymbol` in the container is the generic "my seat value" — it is read from `gameState.seats[myUserId]`. Cast to your seat union.
For fullscreen games, set `fullscreen: true`. The container already applies fullscreen layout and keeps lifecycle UX (`RECESS_ENDED`, `GAME_STOPPED`, `HOST_LEFT`, stop button, end overlay) wired.

### 6. Catalog row (user runs the SQL)

Per the coding protocol, **do not run SQL**. Tell the user to execute, e.g.:

```sql
INSERT INTO public.games (
  id, name_he, description_he, type, game_url, min_players, max_players, is_active, is_multiplayer, for_gender
)
SELECT
  gen_random_uuid(), 'שם בעברית', 'תיאור קצר', 'custom', 'mygame', 2, 2, true, true, 'both'
WHERE NOT EXISTS (
  SELECT 1 FROM public.games WHERE game_url = 'mygame'
);
```

`game_url` is **not** a UNIQUE column — use `WHERE NOT EXISTS` (same pattern as chess/connect-four migrations). `game_url` **must equal** `myGameModule.key`.
Set `is_multiplayer=true` for multiplayer games and `is_multiplayer=false` for solo games.

Set `is_multiplayer=true` for multiplayer games and `is_multiplayer=false` for solo games. `min_players` / `max_players` on the row override the module's defaults at `JOIN_ROOM` time.

## Hybrid patterns (not pure turn-based `INTENT_GAME`)

| Pattern | When | Where |
|---|---|---|
| **`LIVE_DELTA`** | High-frequency partial state (drawing strokes; breakout MP score sync) | Container relays; server may whitelist relay in `index.ts` |
| **Legacy iframe solo/MP** | Porting HTML5 games (breakout, alges-escapade, hexgl) | Solo uses `SOLO_LOADERS` and the [iframe layout](../../../docs/solo-game-integration.md). Multiplayer uses a board wrapper. |
| **Server tick / voxel** | Minecraft | Separate skill section below — not `GameModule` |

## Complexity guide — simple vs complex games

The contract is the same; complexity lives inside `State` and `applyIntent`.

| Scenario | What to add |
|---|---|
| Turn-based, fully observable (tic-tac-toe, connect four, checkers) | Store `next: seatLabel`. Reject intents where `state.seats[playerId] !== state.next`. |
| Simultaneous intents (e.g. both players lock in a choice) | Store `pending: Record<seat, Intent>` in `State`; only resolve when all seats submitted. `applyIntent` either records the pending slot or resolves the round. |
| Hidden information (cards, roles) | Keep the full ground truth in `State` and, in the container/board, **redact** before rendering what the current user shouldn't see. The server currently broadcasts the full snapshot to all players — flag this if the user is adding hidden-info games; it requires a per-seat snapshot, which is a cross-cutting change to `index.ts`. |
| Real-time / tick-based (snakes, pong) | Avoid. Current broadcast is event-driven on `INTENT_GAME`. Ticks require a timer per room in `room.ts`. Flag and discuss with the user before implementing. |
| Quiz / question bank | Put the question set in `State` (drawn at `initialState` time, possibly from a seed). Keep the `correctAnswer` in `State` and redact on the client if needed, or don't send it until the round resolves. |
| Fullscreen game UI (canvas/action game, no board card) | Per-game logic is usually simpler than grid-board games. Set `fullscreen: true` in `BOARD_REGISTRY`; container chrome is adjusted automatically. |

If the user asks to port a game from `old_project/`, read the legacy file first to extract the rules, then rewrite them as a pure module here — **do not port the legacy UI wiring**, only the pure rules.

## Validation checklist before you hand back

- [ ] `<gameKey>` is lowercase, no spaces, matches `games.game_url`.
- [ ] `State` is JSON-round-trippable (no class instances, `Map`, `Set`, `Date`).
- [ ] `applyIntent` always returns an `error` with a `code` on every invalid-input path (turn order, legality, shape).
- [ ] Seat/symbol is read from `state.seats[playerId]`, never from the intent.
- [ ] `outcome` is set on the terminal transition and **not** on subsequent calls (`isTerminal` returns true afterwards so no more intents get through, but guard explicitly too).
- [ ] Module registered in `packages/game-logic/src/index.ts`.
- [ ] Board registered in `BOARD_REGISTRY` in `GameSessionContainer.tsx`.
- [ ] Pure unit tests added (`<gameKey>.test.ts`) covering: valid win, draw/no-winner, invalid-shape intent, wrong-player, post-terminal rejection.
- [ ] No changes to `apps/game-server/src/index.ts`, `room.ts`, `lifecycle.ts`, `sessionPersistence.ts`, or `recessSweep.ts` (unless the user explicitly asked for a cross-cutting lifecycle change, per-seat snapshots, or ticks).
- [ ] Told the user the exact SQL to insert into `public.games`. Did not run it.

## What to flag to the user (per coding protocol)

Always tell the user clearly when any of these apply:

- They must run the `INSERT INTO public.games ...` SQL in Supabase.
- They must set `is_multiplayer` correctly (`true` for challenge/open-session games, `false` for `/solo/:gameKey` games).
- The game relies on pause/resume/rematch lifecycle (already generic); no per-game socket code should be added for it.
- The game has **hidden information** (current server broadcasts full state to all seats).
- The game needs a **server tick** loop (current server is event-driven only — see "Voxel / tick-based games" below).
- `minPlayers` / `maxPlayers` differ from the module defaults and need to match the `games` row.

## Native voxel runtime exception

Voxel does not extend `GameModule` or `BOARD_REGISTRY`. Its current implementation
is `games/voxel` plus `apps/voxel-server`, with the React adapter under
`apps/web/src/game/voxel`. The removed NOA/Babylon client, legacy socket hook and
mirrored protocol are not reference implementations for new work.

- Read `games/voxel/README.md`, `UPSTREAM.md` and `docs/adr/002-voxel-native-websocket.md`.
- Keep the Rust/Wasm engine, semantic compiled content, headless rules, client
  presentation and platform policy/persistence ports separate. Browser and Node
  use matching release Wasm/content/build artifacts.
- The server owns 30 Hz world time and two fixed 60 Hz movement steps. Inputs
  cannot supply positions or durations; epoch/revision fencing and server-side
  inventory/mining/combat rules remain authoritative.
- Persist coherent immutable private checkpoints with fenced Postgres pointers,
  autosaves and acknowledged pause/stop commits. Do not add per-tick database
  writes or return to a `game_state` voxel blob.
- Classroom/RTC responsibilities use their own service. Preserve school auth,
  membership, recess, teacher capabilities and moderated chat/media flows.
- The catalog key `minecraft` remains a platform identity. It does not select an
  old protocol or compatibility runtime.
- This private-school app targets PCs. Prioritize desktop student/teacher flows;
  do not require synthetic-scale or mobile/tablet qualification or add voxel
  player/observer/room admission ceilings.

For other realtime action games, use the integration/ADR workflow rather than
copying the retired Minecraft server/client architecture.
