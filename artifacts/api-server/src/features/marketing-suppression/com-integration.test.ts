import { it, expect } from "vitest";
import { fixture } from "../chatgpt-connection/test-database";
import { DraftFollowupService } from "../chatgpt-connection/draft-followup-service";
import { MarketingSuppressionService } from "./service";
import { ConnectionReadService } from "../chatgpt-connection/read-service";
it("COM sees opt-outs and cannot save a new marketing draft while existing data is retained", async () => {
  const f = await fixture();
  try {
    await f.db.query(
      "INSERT INTO contacts(id,organization_id,email) VALUES(gen_random_uuid(),$1,$2)",
      [f.profileId, "office@fair.example"],
    );
    await new MarketingSuppressionService(f.db).request({
      email: "office@fair.example",
      requestedAt: new Date("2026-12-01"),
      messageId: "request",
      source: "incoming_reply",
      eventKey: "request",
      evidence: "Please unsubscribe us.",
    });
    const context = await new ConnectionReadService(f.db).context(f.principal, {
      profileId: f.profileId,
      eventYear: 2027,
      section: "contacts",
    });
    expect(context.marketingPreferences).toMatchObject({
      availability: "available",
      suppressions: [{ normalized_email: "office@fair.example" }],
    });
    const content = {
      to: ["office@fair.example"],
      cc: [],
      subject: "Promotional",
      html: "<p>Hello</p>",
      text: "Hello",
      threadId: null,
      attachmentIds: [],
      attachmentHashes: [],
      organizationId: f.profileId,
      templateId: null,
      templateVersion: null,
    };
    await expect(
      new DraftFollowupService(f.db).saveDraft(
        f.principal,
        { requestKey: "blocked" },
        { content },
      ),
    ).rejects.toThrow("SUPPRESSED");
    expect(
      (await f.db.query("SELECT id FROM chatgpt_external_drafts")).rows,
    ).toHaveLength(0);
    expect(
      (await f.db.query("SELECT id FROM organizations")).rows,
    ).toHaveLength(1);
  } finally {
    await f.db.close();
  }
}, 20000);
