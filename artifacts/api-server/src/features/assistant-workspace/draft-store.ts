import { purposeForTemplate } from "../marketing-suppression/message-purpose";
import { promotionalContent } from "../marketing-suppression/policy";
import { MarketingSuppressionService } from "../marketing-suppression/service";
import { randomUUID } from "node:crypto";
import type { Queryable } from "./contracts";
import { draftFingerprint } from "./draft-tools";
import {
  cleanDraftContent as clean,
  type StoredDraftContent,
} from "./draft-content";
export { draftContentSchema, type StoredDraftContent } from "./draft-content";
export type WorkspaceDraft = {
  id: string;
  actorId: string;
  conversationId: string;
  content: StoredDraftContent;
  revision: string;
  status: string;
  gmailDraftId: string | null;
  gmailHash: string | null;
  connectionId: string | null;
  messageId: string;
};
const map = (r: any): WorkspaceDraft => ({
  id: r.id,
  actorId: r.actor_id,
  conversationId: r.conversation_id,
  content: r.content,
  revision: r.revision,
  status: r.status,
  gmailDraftId: r.gmail_draft_id,
  gmailHash: r.gmail_hash,
  connectionId: r.connection_id,
  messageId: r.message_id,
});
export class DraftStore {
  constructor(private readonly db: Queryable) {}
  async create(
    actorId: string,
    conversationId: string,
    raw: StoredDraftContent,
    id: string = randomUUID(),
  ): Promise<WorkspaceDraft> {
    const content = clean(raw);
    const purpose=await purposeForTemplate(this.db,content.templateId);
    await new MarketingSuppressionService(this.db).assertRecipients([...content.to,...content.cc],purpose,content.organizationId??undefined);
    if(purpose==='marketing' && content.to.length===1 && !content.cc.length) {
      content.html=promotionalContent(content.to[0],content.html,true).body;
      const link=content.html.match(/https:\/\/[^\s"<>]+\/api\/marketing\/unsubscribe\/[\w.-]+/)?.[0];
      // Reuse the exact token in both alternatives.
      content.text=promotionalContent(content.to[0],content.text+(link?'\n'+link:''),false).body;
    }
    const r = await this.db.query(
      `INSERT INTO assistant_workspace_drafts(id,actor_id,conversation_id,content,revision,message_id) SELECT $1,actor_id,id,$4::jsonb,$5,$6 FROM assistant_workspace_conversations WHERE actor_id=$2 AND id=$3 ON CONFLICT(id) DO NOTHING RETURNING *`,
      [
        id,
        actorId,
        conversationId,
        JSON.stringify(content),
        draftFingerprint(content),
        `<${id}@assistant.adventure-zone.invalid>`,
      ],
    );
    if (r.rows[0]) return map(r.rows[0]);
    const existing = await this.get(actorId, id);
    if (
      !existing ||
      existing.conversationId !== conversationId ||
      existing.revision !== draftFingerprint(content)
    )
      throw new Error("ASSISTANT_DRAFT_CONFLICT");
    return existing;
  }
  async get(actorId: string, id: string): Promise<WorkspaceDraft | null> {
    const r = await this.db.query(
      `SELECT * FROM assistant_workspace_drafts WHERE actor_id=$1 AND id=$2`,
      [actorId, id],
    );
    return r.rows[0] ? map(r.rows[0]) : null;
  }
  async list(actorId: string, conversationId: string) {
    return (
      await this.db.query(
        `SELECT * FROM assistant_workspace_drafts WHERE actor_id=$1 AND conversation_id=$2 ORDER BY updated_at DESC`,
        [actorId, conversationId],
      )
    ).rows.map(map);
  }
  async edit(
    actorId: string,
    id: string,
    expectedRevision: string,
    patch: Partial<StoredDraftContent>,
  ): Promise<WorkspaceDraft> {
    const prior = await this.get(actorId, id);
    if (!prior) throw new Error("ASSISTANT_DRAFT_NOT_FOUND");
    const content = clean({ ...prior.content, ...patch });
    await new MarketingSuppressionService(this.db).assertRecipients([...content.to,...content.cc],await purposeForTemplate(this.db,content.templateId),content.organizationId??undefined);
    if (
      prior.content.batchId &&
      [
        "batchId",
        "contactId",
        "organizationId",
        "bookingId",
        "eventYear",
        "to",
        "cc",
      ].some(
        (key) =>
          JSON.stringify((content as any)[key]) !==
          JSON.stringify((prior.content as any)[key]),
      )
    )
      throw new Error("ASSISTANT_BATCH_DRAFT_SCOPE_IMMUTABLE");
    const r = await this.db.query(
      `UPDATE assistant_workspace_drafts SET content=$4::jsonb,revision=$5,status='local',updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3 AND status IN ('local','saved') RETURNING *`,
      [
        actorId,
        id,
        expectedRevision,
        JSON.stringify(content),
        draftFingerprint(content),
      ],
    );
    if (!r.rows[0]) throw new Error("ASSISTANT_DRAFT_VERSION_CONFLICT");
    return map(r.rows[0]);
  }
  async claimSave(
    actorId: string,
    id: string,
    revision: string,
    connectionId: string,
  ) {
    const r = await this.db.query(
      `UPDATE assistant_workspace_drafts SET status='saving',connection_id=$4,updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3 AND status IN ('local','saved') AND (connection_id IS NULL OR connection_id=$4) RETURNING *`,
      [actorId, id, revision, connectionId],
    );
    if (!r.rows[0]) throw new Error("ASSISTANT_DRAFT_VERSION_CONFLICT");
    return map(r.rows[0]);
  }
  async saved(
    actorId: string,
    id: string,
    revision: string,
    gmailDraftId: string,
    gmailHash: string,
  ) {
    const r = await this.db.query(
      `UPDATE assistant_workspace_drafts SET status='saved',gmail_draft_id=$4,gmail_hash=$5,updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3 AND status IN ('saving','uncertain') RETURNING *`,
      [actorId, id, revision, gmailDraftId, gmailHash],
    );
    if (!r.rows[0]) throw new Error("ASSISTANT_DRAFT_VERSION_CONFLICT");
    return map(r.rows[0]);
  }
  async claimSend(actorId: string, id: string, revision: string) {
    const r = await this.db.query(
      `UPDATE assistant_workspace_drafts SET status='sending',updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3 AND status='saved' RETURNING *`,
      [actorId, id, revision],
    );
    if (!r.rows[0]) throw new Error("ASSISTANT_DRAFT_VERSION_CONFLICT");
    return map(r.rows[0]);
  }
  async restoreUnsent(actorId: string, id: string, revision: string) {
    const r = await this.db.query(
      `UPDATE assistant_workspace_drafts SET status='saved',updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3 AND status='sending' RETURNING id`,
      [actorId, id, revision],
    );
    if (!r.rows.length) throw new Error("ASSISTANT_DRAFT_VERSION_CONFLICT");
  }
  async mark(
    actorId: string,
    id: string,
    revision: string,
    status: "uncertain" | "sent",
  ) {
    await this.db.query(
      `UPDATE assistant_workspace_drafts SET status=$4,updated_at=now() WHERE actor_id=$1 AND id=$2 AND revision=$3`,
      [actorId, id, revision, status],
    );
  }
}
