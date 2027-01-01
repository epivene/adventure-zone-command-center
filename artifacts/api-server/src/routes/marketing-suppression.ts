import { marketingOrganizationScopeCte } from "../features/marketing-suppression/organization-scope";
import { Router, raw as rawBody, type RequestHandler } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { requireOwnerMiddleware } from "../lib/auth";
import { marketingSuppression } from "../features/marketing-suppression/runtime";
import {
  readUnsubscribeToken,
  transactionalPurposes,
  digestRaw,
} from "../features/marketing-suppression/policy";
import type { MarketingSuppressionService } from "../features/marketing-suppression/service";

const page = (text: string, form = false) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Adventure Zone email preferences</title></head><body><main><h1>Adventure Zone email preferences</h1><p>${text}</p>${form ? '<form method="post"><button name="confirm" value="yes">Unsubscribe from marketing emails</button></form>' : ""}<p>Contracts, invoices and requested booking information are unaffected.</p></main></body></html>`;
export function createMarketingSuppressionRouter(
  service: MarketingSuppressionService = marketingSuppression,
  owner: RequestHandler = requireOwnerMiddleware,
) {
  const r = Router();
  r.use("/marketing/unsubscribe", (_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    next();
  });
  r.use(
    "/marketing/unsubscribe",
    rawBody({ type: "multipart/form-data", limit: "4kb" }),
  );
  r.get("/marketing/unsubscribe/:token", (req, res) => {
    try {
      readUnsubscribeToken(String(req.params.token));
      res
        .type("html")
        .send(page("Confirm that you want to stop promotional email.", true));
    } catch {
      res
        .status(400)
        .type("html")
        .send(
          page(
            "This preference link is invalid or expired. Reply to the email with Unsubscribe.",
          ),
        );
    }
  });
  r.post("/marketing/unsubscribe/:token", async (req, res) => {
    let email: string;
    try {
      email = readUnsubscribeToken(String(req.params.token));
    } catch {
      res
        .status(400)
        .type("html")
        .send(
          page(
            "This preference link is invalid or expired. Reply to the email with Unsubscribe.",
          ),
        );
      return;
    }
    let confirmed =
      req.body?.["List-Unsubscribe"] === "One-Click" ||
      req.body?.confirm === "yes";
    if (Buffer.isBuffer(req.body) && req.is("multipart/form-data")) {
      try {
        const form = await new Response(req.body.toString("utf8"), {
          headers: { "content-type": req.get("content-type")! },
        }).formData();
        confirmed =
          form.getAll("List-Unsubscribe").length === 1 &&
          form.get("List-Unsubscribe") === "One-Click";
      } catch {
        confirmed = false;
      }
    }
    if (!confirmed) {
      res
        .status(400)
        .type("html")
        .send(page("Please confirm your preference.", true));
      return;
    }
    try {
      const tokenId = createHash("sha256")
        .update(String(req.params.token))
        .digest("hex");
      const consent = (
        await service.db.query(
          `SELECT e.id FROM marketing_suppression_events e JOIN marketing_suppressions s ON s.id=e.suppression_id
    WHERE s.scope='address' AND s.normalized_email=$1 AND e.action='affirmative_consent' ORDER BY e.occurred_at DESC,e.id LIMIT 1`,
          [email],
        )
      ).rows[0];
      // A new opt-out after consent is valid even through an older link; retries within that consent generation deduplicate.
      const requestId = "public:" + tokenId + (consent ? ":" + consent.id : "");
      await service.request({
        email,
        requestedAt: new Date(),
        messageId: requestId,
        source: "public_link",
        eventKey: requestId,
        evidence: "Recipient used signed unsubscribe link",
      });
      res.type("html").send(page("Your marketing opt-out has been saved."));
    } catch {
      res
        .status(503)
        .type("html")
        .send(
          page(
            "We could not save your preference. Please try again or reply with Unsubscribe.",
          ),
        );
    }
  });
  r.use("/marketing/suppressions", owner);
  r.get("/marketing/suppressions", async (req, res) => {
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .catch(0)
      .parse(req.query.offset);
    const result = await service.db.query(
      `SELECT * FROM marketing_suppressions ORDER BY requested_at DESC,id LIMIT 100 OFFSET $1`,
      [offset],
    );
    const reviews = await service.db.query(
      "SELECT * FROM marketing_suppression_reviews WHERE status='pending' ORDER BY created_at,id LIMIT 100",
    );
    const drafts = await service.db.query(
      "SELECT * FROM marketing_draft_flags WHERE blocked=true ORDER BY checked_at DESC LIMIT 100",
    );
    const localDrafts = await service.db
      .query(`WITH RECURSIVE ${marketingOrganizationScopeCte}, local_drafts AS (
   SELECT 'office:'||d.id::text draft_id,d.organization_id, jsonb_build_array(lower(trim(d.recipient_email))) recipients,d.communication_template_id template_id
   FROM office_email_drafts d WHERE d.state::text IN ('draft','gmail_draft','scheduled','submitted','approved','needs_changes','failed')
   UNION ALL SELECT 'opportunity:'||d.id::text,d.organization_id,jsonb_build_array(lower(trim(d.recipient_email))),NULL::uuid
   FROM booking_opportunity_email_state d WHERE d.state::text IN ('draft','scheduled','failed')
   UNION ALL SELECT 'assistant:'||d.id::text,(d.content->>'organizationId')::uuid,COALESCE(d.content->'to','[]'::jsonb)||COALESCE(d.content->'cc','[]'::jsonb),(d.content->>'templateId')::uuid
   FROM assistant_workspace_drafts d WHERE d.status IN ('local','saved','saving','uncertain')
   UNION ALL SELECT 'com:'||d.id::text,(d.content->>'organizationId')::uuid,COALESCE(d.content->'to','[]'::jsonb)||COALESCE(d.content->'cc','[]'::jsonb),(d.content->>'templateId')::uuid FROM chatgpt_external_drafts d
  ) SELECT 'app' connection_id,d.draft_id,d.recipients FROM local_drafts d
  LEFT JOIN communication_templates t ON t.id=d.template_id
  WHERE COALESCE(t.category,'') NOT IN ('contract','payment','insurance') AND EXISTS (
   SELECT 1 FROM marketing_suppressions s WHERE s.status='active' AND (
    (s.scope='organization' AND EXISTS(SELECT 1 FROM marketing_organization_scope scope WHERE scope.suppression_id=s.id AND scope.organization_id=d.organization_id)) OR
    (s.scope='address' AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(d.recipients) e WHERE lower(trim(e))=s.normalized_email))
   )
  ) ORDER BY d.draft_id LIMIT 100`);
    const sync = await service.db.query(
      "SELECT * FROM marketing_opt_out_sync ORDER BY updated_at DESC",
    );
    res.json({
      suppressions: result.rows,
      reviews: reviews.rows,
      flaggedDrafts: [...drafts.rows, ...localDrafts.rows],
      sync: sync.rows,
      offset,
      nextOffset: result.rows.length === 100 ? offset + 100 : null,
    });
  });
  r.get("/marketing/suppressions/status", async (req, res) => {
    const input = z
      .object({
        profileId: z.string().uuid().optional(),
        contactId: z.string().uuid().optional(),
      })
      .refine((d) => d.profileId || d.contactId)
      .parse(req.query);
    res.json({
      suppressions: await service.profileStatus(
        input.profileId,
        input.contactId,
      ),
    });
  });
  r.post("/marketing/suppressions", async (req, res) => {
    const input = z
      .object({
        email: z.email(),
        messageId: z.string().min(1).max(256),
        requestedAt: z.iso.datetime({ offset: true }),
        evidence: z.string().trim().min(10).max(4000),
        organizationId: z.string().uuid().optional(),
        explicitOrganizationRequest: z.literal(true).optional(),
      })
      .strict()
      .parse(req.body);
    res.status(201).json(
      await service.request({
        ...input,
        requestedAt: new Date(input.requestedAt),
        source: "owner",
        eventKey: `owner:${input.messageId}:${input.organizationId ?? input.email.toLowerCase()}`,
        actorId: "owner",
      }),
    );
  });
  r.post("/marketing/suppressions/:id/consent", async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const input = z
      .object({
        messageId: z.string().trim().min(1).max(256),
        evidence: z.string().trim().min(10).max(4000),
        occurredAt: z.iso.datetime({ offset: true }),
        affirmativeConsent: z.literal(true),
      })
      .strict()
      .parse(req.body);
    const result = await service.consent(id, {
      ...input,
      occurredAt: new Date(input.occurredAt),
      actorId: "owner",
    });
    res.status(result ? 200 : 409).json(
      result ?? {
        error: "A newer, recorded affirmative consent is required.",
      },
    );
  });
  r.get("/marketing/suppressions/profile-options", async (req, res) => {
    const q = z.string().trim().min(2).max(120).parse(req.query.q);
    res.json({
      profiles: (
        await service.db.query(
          "SELECT id,name FROM organizations WHERE consolidated_into_id IS NULL AND name ILIKE $1 ORDER BY name,id LIMIT 20",
          ["%" + q.replace(/[\\%_]/g, "\\$&") + "%"],
        )
      ).rows,
    });
  });
  r.post("/marketing/suppressions/reviews/:id/resolve", async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const input = z
      .object({
        organizationId: z.string().uuid().optional(),
        explicitOrganizationRequest: z.literal(true).optional(),
        evidence: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(req.body);
    const review = (
      await service.db.query(
        "SELECT * FROM marketing_suppression_reviews WHERE id=$1 AND status='pending'",
        [id],
      )
    ).rows[0];
    if (!review) {
      res.status(409).json({ error: "This review was already resolved." });
      return;
    }
    if (input.organizationId)
      await service.request({
        email: review.sender_email,
        organizationId: input.organizationId,
        explicitOrganizationRequest: input.explicitOrganizationRequest,
        requestedAt: new Date(review.created_at),
        messageId: review.message_id,
        source: "owner",
        eventKey: "organization-review:" + id,
        evidence: input.evidence,
        actorId: "owner",
      });
    await service.db.query(
      "UPDATE marketing_suppression_reviews SET status='resolved',evidence=evidence||E'\\nOwner scope review: '||$2 WHERE id=$1",
      [id, input.evidence],
    );
    res.json({ resolved: true });
  });
  r.post("/marketing/suppressions/classify-gmail-draft", async (req, res) => {
    const input = z
      .object({
        connectionId: z.string().uuid(),
        draftId: z.string().min(1).max(200),
        purpose: z.enum(transactionalPurposes),
        evidence: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(req.body);
    const { PostgresGoogleConnectionRepository } =
      await import("../features/google-workspace/google-connection-repository");
    const connection = new PostgresGoogleConnectionRepository();
    const current = await connection.getCurrent(),
      client = await connection.createReadClient();
    if (current?.id !== input.connectionId || !client?.getGmailDraftRaw) {
      res.status(409).json({
        error:
          "The Gmail connection changed. Refresh before reviewing this draft.",
      });
      return;
    }
    const draft = await client.getGmailDraftRaw(input.draftId);
    await service.rawStatus(draft.raw);
    await service.db.query(
      "INSERT INTO marketing_message_classifications(digest,purpose,evidence,actor_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [digestRaw(draft.raw), input.purpose, input.evidence, "owner"],
    );
    await service.flagDraft(input.connectionId, input.draftId, draft.raw);
    res.json({ classified: true });
  });
  // Owner can classify an exact existing draft; editing any MIME byte invalidates this exception.
  r.post("/marketing/suppressions/classify-draft", async (req, res) => {
    const input = z
      .object({
        raw: z.string().max(40000000),
        purpose: z.enum(transactionalPurposes),
        evidence: z.string().trim().min(10).max(4000),
      })
      .strict()
      .parse(req.body);
    await service.rawStatus(input.raw);
    await service.db.query(
      "INSERT INTO marketing_message_classifications(digest,purpose,evidence,actor_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [digestRaw(input.raw), input.purpose, input.evidence, "owner"],
    );
    res.json({ classified: true, digest: digestRaw(input.raw) });
  });
  r.use((error: unknown, _req: any, res: any, next: any) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "Check the required preference fields." });
      return;
    }
    if ((error as any)?.code?.startsWith("MARKETING_")) {
      res.status(409).json({ error: (error as Error).message });
      return;
    }
    next(error);
  });
  return r;
}
export default createMarketingSuppressionRouter();
