import { marketingOrganizationScopeCte } from "./organization-scope";
import {
  addresses,
  digestRaw,
  headers,
  normalizeEmail,
  requestIntent,
  suppressionError,
  trustedPurpose,
  visibleMimeBody,
  readUnsubscribeToken,
  type MessagePurpose,
} from "./policy";
import type { GoogleThreadDetail } from "../google-workspace/google-api-types";
export interface SuppressionSql {
  query(text: string, values?: any[]): Promise<{ rows: any[] }>;
}
export type SuppressionRequest = {
  email: string;
  requestedAt: Date;
  messageId: string;
  source: string;
  evidence: string;
  eventKey: string;
  organizationId?: string;
  explicitOrganizationRequest?: boolean;
  actorId?: string;
};
export class MarketingSuppressionService {
  constructor(readonly db: SuppressionSql) {}
  async request(input: SuppressionRequest) {
    const email = normalizeEmail(input.email),
      scope = input.organizationId ? "organization" : "address";
    if (scope === "organization" && !input.explicitOrganizationRequest)
      throw suppressionError("MARKETING_ORGANIZATION_SCOPE_REQUIRES_EVIDENCE");
    if (
      !input.evidence.trim() ||
      !input.messageId ||
      !Number.isFinite(input.requestedAt.getTime())
    )
      throw suppressionError("MARKETING_REQUEST_EVIDENCE_REQUIRED");
    const duplicate = (
      await this.db.query(
        `SELECT s.* FROM marketing_suppression_events e JOIN marketing_suppressions s ON s.id=e.suppression_id WHERE e.event_key=$1`,
        [input.eventKey],
      )
    ).rows[0];
    if (duplicate) return duplicate;
    // One statement: deduplication, event evidence, and activation commit atomically.
    return (
      await this.db.query(
        `WITH saved AS (
   INSERT INTO marketing_suppressions(normalized_email,scope,organization_id,requested_at,original_message_id,source,explicit_organization_request)
   VALUES($1,$2,$3,$4,$5,$6,$7)
   ON CONFLICT ${scope === "address" ? "(normalized_email) WHERE scope='address'" : "(organization_id) WHERE scope='organization'"} DO UPDATE SET
    requested_at=greatest(marketing_suppressions.requested_at,excluded.requested_at),
    status=CASE WHEN excluded.original_message_id<>marketing_suppressions.original_message_id AND excluded.requested_at>marketing_suppressions.requested_at
      AND NOT EXISTS(SELECT 1 FROM marketing_suppression_events ce WHERE ce.suppression_id=marketing_suppressions.id AND ce.action='affirmative_consent' AND ce.occurred_at>=excluded.requested_at)
      THEN 'active' ELSE marketing_suppressions.status END,
    source=CASE WHEN excluded.requested_at>marketing_suppressions.requested_at THEN excluded.source ELSE marketing_suppressions.source END,
    original_message_id=CASE WHEN excluded.requested_at>marketing_suppressions.requested_at THEN excluded.original_message_id ELSE marketing_suppressions.original_message_id END,
    updated_at=now()
   RETURNING *
  ), event AS (
   INSERT INTO marketing_suppression_events(suppression_id,event_key,action,occurred_at,message_id,source,evidence,actor_id)
   SELECT id,$8,'request',$4,$5,$6,$9,$10 FROM saved ON CONFLICT(event_key) DO NOTHING
  ) SELECT * FROM saved`,
        [
          email,
          scope,
          input.organizationId ?? null,
          input.requestedAt,
          input.messageId,
          input.source,
          !!input.explicitOrganizationRequest,
          input.eventKey,
          input.evidence,
          input.actorId ?? "system",
        ],
      )
    ).rows[0];
  }
  async matches(emails: string[], organizationId?: string) {
    const normalized = [...new Set(emails.map(normalizeEmail))];
    return (
      await this.db.query(
        `WITH RECURSIVE ${marketingOrganizationScopeCte}
 SELECT DISTINCT s.* FROM marketing_suppressions s WHERE s.status='active' AND (
   (s.scope='address' AND s.normalized_email=ANY($1::text[])) OR
   (s.scope='organization' AND EXISTS(SELECT 1 FROM marketing_organization_scope scope WHERE scope.suppression_id=s.id AND (
     scope.organization_id=$2::uuid OR EXISTS(SELECT 1 FROM contacts c WHERE lower(trim(c.email))=ANY($1::text[]) AND (
       (to_jsonb(c)->>'organization_id')::uuid=scope.organization_id OR EXISTS(SELECT 1 FROM organization_contacts oc WHERE oc.contact_id=c.id AND oc.organization_id=scope.organization_id AND oc.active=true)
     ))
   )))
 ) ORDER BY s.requested_at DESC,s.id`,
        [normalized, organizationId ?? null],
      )
    ).rows;
  }
  async assertRecipients(
    emails: string[],
    purpose: MessagePurpose = "marketing",
    organizationId?: string,
  ) {
    if (purpose !== "marketing") return;
    if ((await this.matches(emails, organizationId)).length)
      throw suppressionError();
  }
  async rawStatus(raw: string, organizationId?: string) {
    const parsed = headers(raw);
    const recorded = (
      await this.db.query(
        "SELECT purpose FROM marketing_message_classifications WHERE digest=$1",
        [digestRaw(raw)],
      )
    ).rows[0];
    const purpose: MessagePurpose = recorded?.purpose ?? trustedPurpose(raw);
    const suppressions = await this.matches(parsed.recipients, organizationId);
    return {
      ...parsed,
      purpose,
      suppressions,
      blocked: purpose === "marketing" && suppressions.length > 0,
    };
  }
  async assertSyncReady() {
    const rows = (
      await this.db.query(`SELECT c.id FROM google_workspace_connections c
   LEFT JOIN marketing_opt_out_sync s ON s.connection_id=c.id
   WHERE c.status='connected' AND (c.role='workspace' OR c.role IS NULL)
    AND (s.label_completed_at IS NULL OR s.request_completed_at IS NULL OR s.draft_completed_at IS NULL) LIMIT 1`)
    ).rows;
    if (rows.length) throw suppressionError("MARKETING_INITIAL_SYNC_REQUIRED");
  }
  async assertRaw(raw: string, requireFooter = true) {
    const status = await this.rawStatus(raw);
    if (status.blocked) throw suppressionError();
    if (requireFooter && status.purpose === "marketing") {
      const list = status.values("List-Unsubscribe");
      if (status.recipients.length !== 1)
        throw suppressionError("MARKETING_SPLIT_RECIPIENTS_REQUIRED");
      // Existing drafts are preserved, but incomplete promotional drafts require review before send.
      if (
        list.length !== 1 ||
        !/<https:\/\/[^>]+\/api\/marketing\/unsubscribe\/[\w.-]+>/.test(
          list[0],
        ) ||
        !/<mailto:[^>]+\?subject=Unsubscribe>/.test(list[0])
      )
        throw suppressionError("MARKETING_FOOTER_REVIEW_REQUIRED");
      const link = list[0].match(
        /<([^>]+\/api\/marketing\/unsubscribe\/([\w-]+\.[\w-]+))>/,
      );
      if (
        !link ||
        new URL(link[1]).origin !== process.env.MARKETING_PUBLIC_ORIGIN ||
        new URL(link[1]).pathname !== "/api/marketing/unsubscribe/" + link[2] ||
        readUnsubscribeToken(link[2]) !== status.recipients[0]
      )
        throw suppressionError("MARKETING_FOOTER_REVIEW_REQUIRED");
      const mailto = `<mailto:${normalizeEmail(process.env.MARKETING_REPLY_TO ?? "theadventurezone12@gmail.com")}?subject=Unsubscribe>`;
      if (!list[0].includes(mailto))
        throw suppressionError("MARKETING_FOOTER_REVIEW_REQUIRED");
      const body = visibleMimeBody(status.mime).replace(/\s+/g, " ");
      const address = process.env.MARKETING_BUSINESS_MAILING_ADDRESS?.replace(
        /\s+/g,
        " ",
      );
      if (
        !address ||
        !body.includes(address) ||
        !/Unsubscribe/i.test(body) ||
        (!status.mime.includes(link[2]) && !body.includes(link[2]))
      )
        throw suppressionError("MARKETING_FOOTER_REVIEW_REQUIRED");
      if (
        process.env.MARKETING_ONE_CLICK_DKIM_CONFIRMED === "true" &&
        (status.values("List-Unsubscribe-Post").length !== 1 ||
          status.values("List-Unsubscribe-Post")[0] !==
            "List-Unsubscribe=One-Click")
      )
        throw suppressionError("MARKETING_FOOTER_REVIEW_REQUIRED");
    }
    return status;
  }
  async flagDraft(connectionId: string, draftId: string, raw: string) {
    const status = await this.rawStatus(raw);
    await this.db.query(
      `INSERT INTO marketing_draft_flags(connection_id,draft_id,recipients,blocked) VALUES($1,$2,$3,$4)
   ON CONFLICT(connection_id,draft_id) DO UPDATE SET recipients=excluded.recipients,blocked=excluded.blocked,checked_at=now()`,
      [
        connectionId,
        draftId,
        JSON.stringify(status.recipients),
        status.blocked,
      ],
    );
    return {
      blocked: status.blocked,
      purpose: status.purpose,
      suppressions: status.suppressions,
    };
  }
  async review(
    connectionId: string,
    messageId: string,
    email: string,
    reason: string,
    evidence: string,
  ) {
    await this.db.query(
      `INSERT INTO marketing_suppression_reviews(connection_id,message_id,sender_email,reason,evidence) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [connectionId, messageId, email, reason, evidence.slice(0, 4000)],
    );
  }
  async observeThread(
    connectionId: string,
    accountEmail: string,
    thread: GoogleThreadDetail,
    labelId?: string,
  ) {
    const account = normalizeEmail(accountEmail);
    const messages = [...thread.messages].sort(
      (a, b) => (a.internalDateMs ?? 0) - (b.internalDateMs ?? 0),
    );
    if (
      labelId &&
      messages.some((m) => m.labelIds?.includes(labelId)) &&
      !messages.some((m) => m.direction === "incoming")
    ) {
      const sent = [...messages]
        .reverse()
        .find(
          (m) =>
            m.direction === "outgoing" &&
            m.labelIds?.includes("SENT") &&
            !m.labelIds?.includes("DRAFT"),
        );
      const recipients = sent
        ? [...new Set([...addresses(sent.to), ...addresses(sent.cc)])]
        : [];
      if (sent && addresses(sent.from).includes(account)) {
        if (recipients.length === 1)
          await this.request({
            email: recipients[0],
            requestedAt: new Date(),
            messageId: sent.id,
            source: "gmail_label",
            eventKey: `${connectionId}:labeled-sent:${sent.id}`,
            evidence:
              "Owner applied the Marketing Opt-Outs label to a sent message addressed to this recipient; first observation date recorded.",
          });
        else
          await this.review(
            connectionId,
            sent.id,
            "",
            "multiple_labeled_recipients",
            "Owner labeled an outgoing thread with multiple recipients; select the exact opt-out scope.",
          );
      }
    }
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i],
        senders = addresses(m.from);
      if (
        m.direction !== "incoming" ||
        m.labelIds?.some((l) =>
          ["SENT", "DRAFT", "TRASH", "SPAM"].includes(l),
        ) ||
        senders.length !== 1 ||
        senders[0] === account
      )
        continue;
      const intent = requestIntent(m.subject, m.bodyText, m.bodyHtml);
      const labeled =
        !!labelId &&
        messages.some((p) => p.labelIds?.includes(labelId)) &&
        m.id ===
          [...messages].reverse().find((p) => p.direction === "incoming")?.id;
      if (!intent.request && !labeled) continue;
      const email = senders[0];
      const providerDate =
        m.internalDateMs === null ? null : new Date(m.internalDateMs);
      const date =
        providerDate && Number.isFinite(providerDate.getTime())
          ? providerDate
          : new Date();
      if (!providerDate || !Number.isFinite(providerDate.getTime()))
        await this.review(
          connectionId,
          m.id,
          email,
          "request_date_missing",
          intent.authored ||
            "Request date unavailable; first observation recorded.",
        );
      const base = {
        requestedAt: date,
        messageId: m.id,
        source: labeled ? "gmail_label" : intent.source,
        evidence: intent.authored || "Explicit Gmail marketing opt-out label",
        eventKey: `${connectionId}:${m.id}`,
      };
      await this.request({
        ...base,
        email,
        eventKey: base.eventKey + ":" + email,
      });
      const prior = [...messages.slice(0, i)]
        .reverse()
        .find(
          (p) => p.direction === "outgoing" && !p.labelIds?.includes("DRAFT"),
        );
      const priorTo = prior
        ? [...new Set([...addresses(prior.to), ...addresses(prior.cc)])]
        : [];
      if (priorTo.length === 1 && priorTo[0] !== email) {
        // A different reply sender is not proof of authority over a shared inbox.
        // Hold the actual addressed inbox pending review, limited to this address; never infer organization scope.
        await this.request({
          ...base,
          email: priorTo[0],
          eventKey: base.eventKey + ":" + priorTo[0],
          evidence:
            base.evidence +
            "\nReply to outreach addressed to shared/forwarded inbox; owner must review scope.",
        });
        await this.review(
          connectionId,
          m.id,
          email,
          "shared_inbox_scope",
          `Original recipient: ${priorTo[0]}. ${intent.authored}`,
        );
      } else if (priorTo.length > 1)
        await this.review(
          connectionId,
          m.id,
          email,
          "multiple_original_recipients",
          intent.authored,
        );
      if (intent.organization)
        await this.review(
          connectionId,
          m.id,
          email,
          "explicit_organization_request",
          intent.authored,
        );
    }
  }
  async consent(
    id: string,
    input: {
      messageId: string;
      evidence: string;
      occurredAt: Date;
      actorId: string;
    },
  ) {
    if (
      !input.messageId.trim() ||
      input.evidence.trim().length < 10 ||
      input.occurredAt > new Date()
    )
      throw suppressionError("MARKETING_AFFIRMATIVE_CONSENT_REQUIRED");
    // Row lock serializes consent against concurrent incoming requests. The database trigger also protects raw updates.
    return (
      await this.db.query(
        `WITH target AS (SELECT * FROM marketing_suppressions WHERE id=$1 AND requested_at<$2 FOR UPDATE),
   event AS (INSERT INTO marketing_suppression_events(suppression_id,event_key,action,occurred_at,message_id,source,evidence,actor_id)
    SELECT id,$3,'affirmative_consent',$2,$4,'owner',$5,$6 FROM target ON CONFLICT DO NOTHING RETURNING suppression_id)
   UPDATE marketing_suppressions SET status='consented',updated_at=now() WHERE id IN (SELECT suppression_id FROM event) RETURNING *`,
        [
          id,
          input.occurredAt,
          `consent:${id}:${input.messageId}`,
          input.messageId,
          input.evidence,
          input.actorId,
        ],
      )
    ).rows[0];
  }
  async profileStatus(profileId?: string, contactId?: string) {
    const contacts = (
      await this.db.query(
        `SELECT DISTINCT c.email FROM contacts c WHERE c.id=$2::uuid OR (to_jsonb(c)->>'organization_id')::uuid=$1::uuid OR EXISTS(SELECT 1 FROM organization_contacts oc WHERE oc.contact_id=c.id AND oc.organization_id=$1::uuid AND oc.active=true)`,
        [profileId ?? null, contactId ?? null],
      )
    ).rows;
    const emails = contacts.flatMap((c) => (c.email ? addresses(c.email) : []));
    return this.matches(emails, profileId);
  }
}
