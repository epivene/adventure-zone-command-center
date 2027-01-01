import { it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { marketingSuppressionMigration } from "./schema";
import { MarketingSuppressionService } from "./service";
import { suppressionForDrizzle } from "./drizzle";
it("binds recipient arrays as PostgreSQL array parameters across real Drizzle calls", async () => {
  const db = new PGlite();
  try {
    await db.exec(
      "CREATE TABLE organizations(id uuid PRIMARY KEY);CREATE TABLE contacts(id uuid,email text,organization_id uuid);CREATE TABLE organization_contacts(contact_id uuid,organization_id uuid,active boolean);",
    );
    await db.exec(marketingSuppressionMigration);
    await new MarketingSuppressionService(db).request({
      email: "blocked@example.org",
      requestedAt: new Date("2026-12-01"),
      messageId: "request",
      source: "incoming_reply",
      eventKey: "request",
      evidence: "Please unsubscribe me.",
    });
    const service = suppressionForDrizzle(drizzle(db));
    expect(
      await service.matches(["allowed@example.org", "blocked@example.org"]),
    ).toHaveLength(1);
    expect(await service.matches(["allowed@example.org"])).toHaveLength(0);
    await expect(
      service.assertRecipients(["blocked@example.org"]),
    ).rejects.toThrow("SUPPRESSED");
  } finally {
    await db.close();
  }
}, 20000);
