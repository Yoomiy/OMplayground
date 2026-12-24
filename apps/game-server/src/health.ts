import type { RequestHandler } from "express";

export const health: RequestHandler = (_req, res) => {
  // Let the browser correlate a received response without a custom request header.
  res.set("Access-Control-Expose-Headers", "X-Railway-Request-Id");
  res.set("Cache-Control", "no-store").json({
    ok: true,
    service: "playground-game-server",
    serverNowMs: Date.now(),
  });
};
