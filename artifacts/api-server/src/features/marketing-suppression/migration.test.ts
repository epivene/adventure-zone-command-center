import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { marketingSuppressionMigration } from "./schema";
it("ships the same additive SQL as the migration runner", () => {
  const file = readFileSync(
    new URL(
      "../../../../../lib/db/migrations/20270101_marketing_suppression.sql",
      import.meta.url,
    ),
    "utf8",
  );
  expect(file).toContain(marketingSuppressionMigration);
  expect(marketingSuppressionMigration).not.toMatch(
    /(?:DELETE FROM|UPDATE) (?:contacts|organizations|bookings|communication_templates)/i,
  );
});
