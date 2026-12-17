import express from "express";
import request from "supertest";
import type { Logger } from "pino";
import { mountTelemetryRoutes } from "../telemetryIngest";

const info = jest.fn();
const app = express();
app.use(express.json());
mountTelemetryRoutes(app, { logger: { info } as unknown as Logger, supabaseAdmin: null });

it("preserves browser time separately, reports counters once and deduplicates retries", async () => {
  const timestamp = new Date(Date.now() - 7000).toISOString();
  const eventId = "a0a244ce-be1e-4844-9818-4718fce907b7";
  const logs = [{ timestamp, eventId, context: { token: "private" } }, { timestamp: "invalid" }];
  await request(app).post("/api/telemetry").send({
    logs, delivery: { failures: 2, rateLimited: 1, dropped: 3, extra: "private" },
  }).expect(200);
  await request(app).post("/api/telemetry-beacon").type("text").send(JSON.stringify({ logs: [logs[0]] })).expect(200);
  expect(info).toHaveBeenCalledTimes(2);
  const first = info.mock.calls[0][0];
  expect(first).toMatchObject({ eventId, clientTimestamp: timestamp, delivery: { failures: 2, rateLimited: 1, dropped: 3 } });
  expect(first.deliveryDelayMs).toBe(Date.parse(first.receivedAt) - Date.parse(timestamp));
  expect(JSON.stringify(first)).not.toContain("private");
  expect(info.mock.calls[1][0]).not.toHaveProperty("delivery");
  expect(info.mock.calls[1][0]).not.toHaveProperty("clientTimestamp");
});

it("accepts legacy entries, ignores invalid metrics and retains negative clock skew", async () => {
  await request(app).post("/api/telemetry").send({
    logs: [{ message: "old" }, { timestamp: "2099-02-01T00:00:00.000Z", eventId: "invalid" }],
    delivery: { failures: -1, dropped: "private" },
  }).expect(200);
  expect(info).toHaveBeenCalledTimes(2);
  expect(info.mock.calls[0][0]).not.toHaveProperty("delivery");
  expect(info.mock.calls[1][0].deliveryDelayMs).toBeLessThan(0);
  expect(info.mock.calls[1][0].eventId).toBeUndefined();
});
