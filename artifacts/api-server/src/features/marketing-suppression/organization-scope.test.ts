import { it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { marketingSuppressionMigration } from "./schema";
import { MarketingSuppressionService } from "./service";
it("keeps explicit organization scope across saved child links and consolidation without suppressing unrelated organizations", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE organizations(id uuid PRIMARY KEY,parent_organization_id uuid,consolidated_into_id uuid);
   CREATE TABLE contacts(id uuid,email text,organization_id uuid);CREATE TABLE organization_contacts(contact_id uuid,organization_id uuid,active boolean);
   INSERT INTO organizations VALUES('00000000-0000-4000-8000-000000000001',NULL,NULL),('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001',NULL),('00000000-0000-4000-8000-000000000003',NULL,NULL),('00000000-0000-4000-8000-000000000004',NULL,NULL);
   INSERT INTO contacts VALUES(gen_random_uuid(),'child@example.org','00000000-0000-4000-8000-000000000002'),(gen_random_uuid(),'canonical@example.org','00000000-0000-4000-8000-000000000003'),(gen_random_uuid(),'unrelated@example.org','00000000-0000-4000-8000-000000000004');`);
    await db.exec(marketingSuppressionMigration);
    const service = new MarketingSuppressionService(db);
    await service.request({
      email: "requester@example.org",
      organizationId: "00000000-0000-4000-8000-000000000001",
      explicitOrganizationRequest: true,
      requestedAt: new Date("2026-12-01"),
      messageId: "whole-org",
      source: "owner",
      eventKey: "whole-org",
      evidence:
        "Please remove our entire organization, including all events and staff.",
    });
    expect(await service.matches(["child@example.org"])).toHaveLength(1);
    expect(await service.matches(["canonical@example.org"])).toHaveLength(0);
    await db.exec(
      `UPDATE organizations SET consolidated_into_id='00000000-0000-4000-8000-000000000003' WHERE id='00000000-0000-4000-8000-000000000001';`,
    );
    expect(await service.matches(["canonical@example.org"])).toHaveLength(1);
    expect(await service.matches(["unrelated@example.org"])).toHaveLength(0);
    expect(
      await service.profileStatus("00000000-0000-4000-8000-000000000002"),
    ).toHaveLength(1);
  } finally {
    await db.close();
  }
}, 20000);
