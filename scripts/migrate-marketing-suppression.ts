#!/usr/bin/env tsx
import { marketingSuppressionMigration } from "../artifacts/api-server/src/features/marketing-suppression/schema";
// Default mode prints the migration and does not connect to a database.
if (!process.argv.includes("--apply"))
  console.log(marketingSuppressionMigration);
else {
  const { pool } = await import("@workspace/db");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('az-marketing-suppression-v1'))",
    );
    await client.query(marketingSuppressionMigration);
    await client.query("COMMIT");
    console.log(
      "Marketing suppression schema is ready. No email, profile or template data was modified.",
    );
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}
