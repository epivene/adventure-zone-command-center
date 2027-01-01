import { marketingSuppressionMigration } from "./schema";
/** Minimal existing-CRM fixtures plus the real additive migration; never used by production. */
export async function installMarketingSuppressionTestSchema(db: {
  exec(sql: string): Promise<unknown>;
}) {
  await db.exec(`CREATE TABLE IF NOT EXISTS organizations(id uuid PRIMARY KEY);
  CREATE UNIQUE INDEX IF NOT EXISTS test_marketing_org_identity ON organizations(id);
  CREATE TABLE IF NOT EXISTS contacts(id uuid,email text);
  CREATE TABLE IF NOT EXISTS organization_contacts(organization_id uuid,contact_id uuid,active boolean);`);
  await db.exec(marketingSuppressionMigration);
}
