import { beforeEach, afterEach, it, expect, vi } from "vitest";
import express from "express";
import supertest from "supertest";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { createMarketingSuppressionRouter } from "../../routes/marketing-suppression";
import { issueUnsubscribeToken } from "./policy";
beforeEach(() =>
  vi.stubEnv(
    "MARKETING_UNSUBSCRIBE_SECRET",
    Buffer.alloc(32, 7).toString("base64"),
  ),
);
afterEach(() => vi.unstubAllEnvs());
it("accepts the RFC 8058 multipart one-click form without login or address disclosure", async () => {
  const service: any = {
    db: { query: vi.fn(async () => ({ rows: [] })) },
    request: vi.fn(async () => ({ id: "suppression" })),
  };
  const app = express();
  app.use(
    createMarketingSuppressionRouter(service, (_req, res) =>
      res.sendStatus(401),
    ),
  );
  const result = await supertest(app)
    .post(
      "/marketing/unsubscribe/" + issueUnsubscribeToken("person@example.org"),
    )
    .field("List-Unsubscribe", "One-Click")
    .expect(200);
  expect(service.request).toHaveBeenCalledWith(
    expect.objectContaining({
      email: "person@example.org",
      source: "public_link",
    }),
  );
  expect(result.text).not.toContain("person@example.org");
});
it("rejects an unrelated multipart form and does not record an opt-out", async () => {
  const service: any = {
    db: { query: vi.fn(async () => ({ rows: [] })) },
    request: vi.fn(),
  };
  const app = express();
  app.use(
    createMarketingSuppressionRouter(service, (_req, res) =>
      res.sendStatus(401),
    ),
  );
  await supertest(app)
    .post(
      "/marketing/unsubscribe/" + issueUnsubscribeToken("person@example.org"),
    )
    .field("message", "hello")
    .expect(400);
  expect(service.request).not.toHaveBeenCalled();
});
