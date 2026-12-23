import type { RequestHandler } from "express";

export const health: RequestHandler = (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    ok: true,
    service: "playground-game-server",
    serverNowMs: Date.now(),
  });
};
