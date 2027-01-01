import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { marketingSuppressionMigration } from "./schema";
import { MarketingSuppressionService } from "./service";
import {
  addresses,
  attestPurpose,
  authoredText,
  headers,
  issueUnsubscribeToken,
  normalizeEmail,
  readUnsubscribeToken,
  requestIntent,
  trustedPurpose,
} from "./policy";
import { buildGmailRawMessage } from "../google-workspace/google-api-client";
import { createGoogleGmailDeliveryClient } from "../google-workspace/google-gmail-delivery-client";
vi.mock("@workspace/db", () => ({ pool: {} }));
import { createMarketingSuppressionRouter } from "../../routes/marketing-suppression";
import express from "express";
import supertest from "supertest";
let db: PGlite, service: MarketingSuppressionService;
const org = "00000000-0000-4000-8000-000000000001",
  other = "00000000-0000-4000-8000-000000000002";
const request = (email = "person@example.org", extra = {}) =>
  service.request({
    email,
    requestedAt: new Date("2026-12-01"),
    messageId: "m1",
    source: "incoming_reply",
    evidence: "Please take me off your email list.",
    eventKey: "m1:" + email,
    ...extra,
  });
const raw = (to = "person@example.org", purpose: any = "marketing") =>
  buildGmailRawMessage({
    to,
    subject: "Adventure Zone",
    body: "Hello",
    messagePurpose: purpose,
  });
beforeEach(async () => {
  vi.stubEnv(
    "MARKETING_UNSUBSCRIBE_SECRET",
    Buffer.alloc(32, 7).toString("base64"),
  );
  vi.stubEnv("MARKETING_PUBLIC_ORIGIN", "https://example.org");
  vi.stubEnv(
    "MARKETING_BUSINESS_MAILING_ADDRESS",
    "Adventure Zone, 123 Test Road, Logan UT 84321",
  );
  vi.stubEnv("MARKETING_ONE_CLICK_DKIM_CONFIRMED", "true");
  db = new PGlite();
  await db.exec(
    `CREATE TABLE organizations(id uuid PRIMARY KEY);CREATE TABLE contacts(id uuid PRIMARY KEY,email text,organization_id uuid);CREATE TABLE organization_contacts(contact_id uuid,organization_id uuid,active boolean);INSERT INTO organizations VALUES('${org}'),('${other}');`,
  );
  await db.exec(marketingSuppressionMigration);
  service = new MarketingSuppressionService(db);
});
afterEach(async () => {
  await db.close();
  vi.unstubAllEnvs();
});
describe("permanent suppression", () => {
  it("deduplicates normalized requests and records immutable source evidence", async () => {
    await request(" Person@Example.org ");
    await request("person@example.org");
    expect(
      (await db.query("SELECT * FROM marketing_suppressions")).rows,
    ).toHaveLength(1);
    expect(
      (await db.query("SELECT * FROM marketing_suppression_events")).rows,
    ).toHaveLength(2);
    await expect(db.exec("DELETE FROM marketing_suppressions")).rejects.toThrow(
      "permanent",
    );
    await expect(
      db.exec("DELETE FROM marketing_suppression_events"),
    ).rejects.toThrow("append-only");
  });
  it("deduplicates concurrent retries of the same incoming message", async () => {
    await Promise.all(Array.from({ length: 8 }, () => request()));
    expect(
      (await db.query("SELECT id FROM marketing_suppressions")).rows,
    ).toHaveLength(1);
    expect(
      (await db.query("SELECT id FROM marketing_suppression_events")).rows,
    ).toHaveLength(1);
  });
  it("does not treat an invoice subject as permission to send promotional mail", async () => {
    await request();
    const disguised = buildGmailRawMessage({
      to: "person@example.org",
      subject: "Invoice",
      body: "Book our attractions at a discount",
    });
    await expect(service.assertRaw(disguised)).rejects.toThrow("SUPPRESSED");
  });
  it("requires recorded affirmative consent and does not reactivate on replay", async () => {
    const s = await request();
    await expect(
      db.exec("UPDATE marketing_suppressions SET status='consented'"),
    ).rejects.toThrow("affirmative");
    await service.consent(s.id, {
      messageId: "yes1",
      evidence: "Yes, please send promotional offers again.",
      occurredAt: new Date("2026-12-02"),
      actorId: "owner",
    });
    expect(await service.matches(["person@example.org"])).toHaveLength(0);
    await request();
    expect(await service.matches(["person@example.org"])).toHaveLength(0);
    await request("person@example.org", {
      messageId: "m2",
      eventKey: "m2",
      requestedAt: new Date("2026-12-03"),
    });
    expect(await service.matches(["person@example.org"])).toHaveLength(1);
  });
  it("does not treat an older historical request as revocation of newer affirmative consent", async () => {
    const s = await request();
    await service.consent(s.id, {
      messageId: "yes",
      evidence: "Please resume sending promotions.",
      occurredAt: new Date("2026-12-05"),
      actorId: "owner",
    });
    await request("person@example.org", {
      messageId: "older",
      eventKey: "older",
      requestedAt: new Date("2026-12-03"),
    });
    expect(await service.matches(["person@example.org"])).toHaveLength(0);
  });
  it("limits address scope, retains plus aliases, and never suppresses an entire email domain", async () => {
    await request();
    expect(
      await service.matches(["else@example.org", "person+fair@example.org"]),
    ).toHaveLength(0);
    expect(normalizeEmail(" Person+Fair@Example.ORG ")).toBe(
      "person+fair@example.org",
    );
  });
  it("requires explicit organization evidence and blocks linked current and future contacts only in that organization", async () => {
    await expect(
      request("person@example.org", { organizationId: org }),
    ).rejects.toThrow("EVIDENCE");
    await request("person@example.org", {
      organizationId: org,
      explicitOrganizationRequest: true,
    });
    await db.exec(
      `INSERT INTO contacts VALUES(gen_random_uuid(),'new@example.org','${org}'),(gen_random_uuid(),'unrelated@example.org','${other}');`,
    );
    expect(await service.matches(["new@example.org"])).toHaveLength(1);
    expect(await service.matches(["unrelated@example.org"])).toHaveLength(0);
  });
  it.each([
    "contract",
    "invoice",
    "deposit",
    "requested_information",
    "booking_logistics",
  ])("allows trusted %s without allowing promotional mail", async (purpose) => {
    await request();
    await expect(
      service.assertRaw(raw("person@example.org", purpose)),
    ).resolves.toMatchObject({ blocked: false, purpose });
    await expect(service.assertRaw(raw())).rejects.toThrow("SUPPRESSED");
  });
  it("accepts complete HTML marketing footers and refuses a removed mailing address", async () => {
    const html = buildGmailRawMessage({
      to: "safe@example.org",
      subject: "Hello",
      body: "<html><body><p>Hello</p></body></html>",
      bodyFormat: "html",
    });
    await expect(service.assertRaw(html)).resolves.toMatchObject({
      purpose: "marketing",
      blocked: false,
    });
    const mime = Buffer.from(html, "base64url").toString("utf8");
    const [head, ...encoded] = mime.split("\r\n\r\n");
    const body = Buffer.from(
      encoded.join("\r\n\r\n").replace(/\s/g, ""),
      "base64",
    ).toString("utf8");
    const removed = body.replace(
      process.env.MARKETING_BUSINESS_MAILING_ADDRESS!,
      "",
    );
    const edited = Buffer.from(
      head + "\r\n\r\n" + Buffer.from(removed).toString("base64"),
    ).toString("base64url");
    await expect(service.assertRaw(edited)).rejects.toThrow(
      "FOOTER_REVIEW_REQUIRED",
    );
  });
  it("retains a transactional purpose after Gmail adds transport headers", () => {
    const invoice = raw("person@example.org", "invoice");
    const stored = Buffer.from(
      "Received: by test\r\nDate: Thu, 01 Jan 2027 00:00:00 GMT\r\n" +
        Buffer.from(invoice, "base64url").toString(),
    ).toString("base64url");
    expect(trustedPurpose(stored)).toBe("invoice");
  });
  it("cannot change recipients or purpose without invalidating the server attestation", async () => {
    const original = raw("person@example.org", "invoice");
    expect(trustedPurpose(original)).toBe("invoice");
    const edited = Buffer.from(
      Buffer.from(original, "base64url")
        .toString()
        .replace("person@example.org", "other@example.org"),
    ).toString("base64url");
    expect(trustedPurpose(edited)).toBe("marketing");
  });
  it.each(["Cc", "Bcc", "To"])(
    "blocks suppressed %s recipients and preserves existing drafts as flags",
    async (field) => {
      await request();
      const original = raw("safe@example.org");
      const mime = Buffer.from(original, "base64url").toString();
      const changed = Buffer.from(
        `${field}: person@example.org\r\n` + mime,
      ).toString("base64url");
      await expect(service.assertRaw(changed)).rejects.toThrow("SUPPRESSED");
      await service.flagDraft("account", "existing-draft", changed);
      expect(
        (await db.query("SELECT * FROM marketing_draft_flags")).rows,
      ).toMatchObject([{ draft_id: "existing-draft", blocked: true }]);
    },
  );
  it("supports folded recipient headers and fails closed for ambiguous encoded recipients", () => {
    const r = Buffer.from(
      "To: Safe <safe@example.org>\r\nCc:\r\n Person <person@example.org>\r\nBcc: hidden@example.org\r\n\r\nHi",
    ).toString("base64url");
    expect(headers(r).recipients).toEqual([
      "safe@example.org",
      "person@example.org",
      "hidden@example.org",
    ]);
    expect(() =>
      headers(
        Buffer.from("To: =?utf8?B?dGVzdA==?=\r\n\r\nHi").toString("base64url"),
      ),
    ).toThrow("REVIEW");
  });
  it("keeps suppression on Gmail label removal and ignores sent promotional footers", async () => {
    const thread: any = {
      messages: [
        {
          id: "label1",
          from: "Person <person@example.org>",
          to: "owner@example.org",
          direction: "incoming",
          internalDateMs: Date.parse("2026-12-01"),
          subject: "No more mail",
          bodyText: "Thanks",
          labelIds: ["optout"],
        },
      ],
    };
    await service.observeThread(
      "account",
      "owner@example.org",
      thread,
      "optout",
    );
    thread.messages[0].labelIds = [];
    await service.observeThread(
      "account",
      "owner@example.org",
      thread,
      "optout",
    );
    expect(await service.matches(["person@example.org"])).toHaveLength(1);
  });
  it("handles a different shared-inbox reply sender without widening to organization scope", async () => {
    const base = { internalDateMs: Date.parse("2026-12-01"), labelIds: [] };
    const thread: any = {
      messages: [
        {
          ...base,
          id: "sent",
          from: "owner@example.org",
          to: "shared@example.org",
          direction: "outgoing",
          subject: "Hi",
          bodyText: "Reply Unsubscribe to opt out.",
        },
        {
          ...base,
          internalDateMs: Date.parse("2026-12-02"),
          id: "reply",
          from: "person@example.org",
          to: "owner@example.org",
          direction: "incoming",
          subject: "Re: Hi",
          bodyText: "Please take us off your email list.",
        },
      ],
    };
    await service.observeThread("account", "owner@example.org", thread);
    expect(
      (
        await db.query(
          "SELECT normalized_email,scope FROM marketing_suppressions ORDER BY normalized_email",
        )
      ).rows,
    ).toEqual([
      { normalized_email: "person@example.org", scope: "address" },
      { normalized_email: "shared@example.org", scope: "address" },
    ]);
    expect(
      (await db.query("SELECT * FROM marketing_suppression_reviews")).rows,
    ).toHaveLength(1);
  });
});
it("syncs a manually labeled outgoing-only conversation without suppressing the owner", async () => {
  const thread: any = {
    messages: [
      {
        id: "sent-only",
        direction: "outgoing",
        labelIds: ["SENT", "optout"],
        from: "owner@example.org",
        to: "person@example.org",
        cc: "",
        internalDateMs: 1,
        subject: "Promo",
        bodyText: "Reply Unsubscribe to opt out.",
      },
    ],
  };
  await service.observeThread("account", "owner@example.org", thread, "optout");
  expect(await service.matches(["person@example.org"])).toHaveLength(1);
  expect(await service.matches(["owner@example.org"])).toHaveLength(0);
});
it("does not suppress the original To address when a distinct CC recipient opts out", async () => {
  const thread: any = {
    messages: [
      {
        id: "sent-cc",
        direction: "outgoing",
        labelIds: ["SENT"],
        from: "owner@example.org",
        to: "primary@example.org",
        cc: "person@example.org",
        internalDateMs: 1,
        subject: "Promo",
        bodyText: "Hi",
      },
      {
        id: "reply-cc",
        direction: "incoming",
        labelIds: [],
        from: "person@example.org",
        to: "owner@example.org",
        cc: "",
        internalDateMs: 2,
        subject: "Re: Promo",
        bodyText: "Please unsubscribe me.",
      },
    ],
  };
  await service.observeThread("account", "owner@example.org", thread);
  expect(await service.matches(["person@example.org"])).toHaveLength(1);
  expect(await service.matches(["primary@example.org"])).toHaveLength(0);
});
describe("genuine requests and signed links", () => {
  it.each([
    "Please take us off your email list.",
    "Unsubscribe me",
    "Stop emailing me.",
    "Please remove us from your mailing list.",
  ])("recognizes direct request: %s", (text) =>
    expect(requestIntent("Re: Event", text).request).toBe(true),
  );
  it.each([
    "Please send the contract.\n\nOn Monday someone wrote:\n> Reply Unsubscribe to opt out.",
    "Thanks!\n> Unsubscribe",
    "I do not want to unsubscribe.",
    "If you want to unsubscribe, reply with Unsubscribe.",
  ])("ignores quoted/instructional/negated text", (text) =>
    expect(requestIntent("Re: Event", text).request).toBe(false),
  );
  it("recognizes a new request above an unquoted instructional footer", () => {
    expect(
      requestIntent(
        "Re: Event",
        "Please unsubscribe us.\n\nTo unsubscribe, reply with Unsubscribe.",
      ).request,
    ).toBe(true);
  });
  it("ignores HTML blockquotes and promotional footers", () => {
    expect(
      requestIntent(
        "Re: Event",
        "Send a quote. Unsubscribe",
        "<p>Send a quote.</p><blockquote>Unsubscribe</blockquote>",
      ).request,
    ).toBe(false);
  });
  it("accepts exact mailto subject with empty body and never interprets a booking reply on an old unsubscribe thread as a new request", () => {
    expect(requestIntent("Unsubscribe", "").request).toBe(true);
    expect(
      requestIntent("Re: Unsubscribe", "Please send our invoice.").request,
    ).toBe(false);
  });
  it("encrypts the address, detects tampering and expires tokens", () => {
    const t = issueUnsubscribeToken("person@example.org", 1000);
    expect(t).not.toContain("person");
    expect(readUnsubscribeToken(t, 2000)).toBe("person@example.org");
    expect(() => readUnsubscribeToken(t.slice(0, -1) + "!", 2000)).toThrow(
      "INVALID",
    );
    expect(() => readUnsubscribeToken(t, Date.parse("2050-01-01"))).toThrow(
      "INVALID",
    );
  });
  it("does not mutate on GET; accepts anonymous RFC8058 POST and browser confirmation without exposing address", async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(
      createMarketingSuppressionRouter(service, (_req, res) => {
        res.sendStatus(401);
      }),
    );
    const link =
      "/marketing/unsubscribe/" + issueUnsubscribeToken("person@example.org");
    const get = await supertest(app).get(link).expect(200);
    expect(get.text).not.toContain("person@example.org");
    expect(get.headers["referrer-policy"]).toBe("no-referrer");
    expect(
      (await db.query("SELECT * FROM marketing_suppressions")).rows,
    ).toHaveLength(0);
    await supertest(app)
      .post(link)
      .type("form")
      .send({ "List-Unsubscribe": "One-Click" })
      .expect(200);
    await supertest(app)
      .post(link)
      .type("form")
      .send({ confirm: "yes" })
      .expect(200);
    expect(
      (await db.query("SELECT * FROM marketing_suppressions")).rows,
    ).toHaveLength(1);
    await supertest(app).get("/marketing/suppressions").expect(401);
  });
});
it("a recipient can opt out again through the same link after recorded affirmative consent", async () => {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(
    createMarketingSuppressionRouter(service, (_req, res) =>
      res.sendStatus(401),
    ),
  );
  const link =
    "/marketing/unsubscribe/" + issueUnsubscribeToken("person@example.org");
  await supertest(app)
    .post(link)
    .type("form")
    .send({ confirm: "yes" })
    .expect(200);
  const saved = (await db.query("SELECT * FROM marketing_suppressions"))
    .rows[0] as any;
  await service.consent(saved.id, {
    messageId: "new-yes",
    evidence: "Please send marketing email again.",
    occurredAt: new Date(),
    actorId: "owner",
  });
  expect(await service.matches(["person@example.org"])).toHaveLength(0);
  await supertest(app)
    .post(link)
    .type("form")
    .send({ confirm: "yes" })
    .expect(200);
  expect(await service.matches(["person@example.org"])).toHaveLength(1);
});
it("pauses marketing until all initial Gmail lanes complete", async () => {
  await db.exec(
    `CREATE TABLE google_workspace_connections(id text,role text,status text);INSERT INTO google_workspace_connections VALUES('account','workspace','connected');`,
  );
  await expect(service.assertSyncReady()).rejects.toThrow(
    "INITIAL_SYNC_REQUIRED",
  );
  await db.exec(
    `INSERT INTO marketing_opt_out_sync(connection_id,label_completed_at,request_completed_at,draft_completed_at) VALUES('account',now(),now(),now());`,
  );
  await expect(service.assertSyncReady()).resolves.toBeUndefined();
});
describe("last-mile delivery", () => {
  const environment = {
    clientId: "id",
    clientSecret: "secret",
    redirectUri: "https://example.org/callback",
    appOrigin: "https://example.org",
    tokenEncryptionKey: Buffer.alloc(32),
  };
  it("rechecks after OAuth and blocks without a single send HTTP request", async () => {
    const fetcher = vi.fn(async () => {
      await request();
      return new Response(
        JSON.stringify({ access_token: "token", expires_in: 3600 }),
        { status: 200 },
      );
    });
    const client = createGoogleGmailDeliveryClient({
      environment,
      refreshToken: "refresh",
      fetcher,
      checkMarketing: (r) => service.assertRaw(r),
    });
    await expect(client.sendGmailMessage({ raw: raw() })).rejects.toThrow(
      "SUPPRESSED",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("reads current To/Cc/Bcc and binds exact reviewed MIME when only draft ID is supplied", async () => {
    await request();
    const mime = Buffer.from(
      "To: safe@example.org\r\nBcc: person@example.org\r\n\r\nHello",
    ).toString("base64url");
    const urls: string[] = [];
    const fetcher = vi.fn(async (url: any) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify(
          String(url).includes("/token")
            ? { access_token: "token", expires_in: 3600 }
            : { id: "draft", message: { raw: mime, threadId: "thread" } },
        ),
        { status: 200 },
      );
    });
    const client = createGoogleGmailDeliveryClient({
      environment,
      refreshToken: "refresh",
      fetcher,
      checkMarketing: (r) => service.assertRaw(r),
    });
    await expect(client.sendGmailDraft({ draftId: "draft" })).rejects.toThrow(
      "SUPPRESSED",
    );
    expect(urls.some((u) => u.endsWith("/send"))).toBe(false);
  });
});
