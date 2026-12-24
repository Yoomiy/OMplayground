import { health } from "./health";
import request from "supertest";
import express from "express";

describe("HTTP health", () => {
  it("returns 200 for /health", async () => {
    const app = express();
    app.get("/health", health);
    const before = Date.now();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, service: "playground-game-server" });
    expect(res.headers["access-control-expose-headers"]).toBe("X-Railway-Request-Id");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.serverNowMs).toBeGreaterThanOrEqual(before);
    expect(res.body.serverNowMs).toBeLessThanOrEqual(Date.now());
  });
});
