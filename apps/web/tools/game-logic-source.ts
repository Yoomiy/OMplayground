import { fileURLToPath } from "node:url";

// Standalone Vite fixtures use configFile: false. Resolve the same ESM source
// as the web app instead of the workspace package's CommonJS server build.
export const gameLogicSource = fileURLToPath(
  new URL("../../../packages/game-logic/src/index.ts", import.meta.url),
);
