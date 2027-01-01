import { sql } from "drizzle-orm";
import { MarketingSuppressionService } from "./service";
/** Keep bound values bound when using the shared policy within Drizzle transactions. */
export function suppressionForDrizzle(db: {
  execute(query: any): Promise<any>;
}) {
  return new MarketingSuppressionService({
    query: async (text, values = []) => {
      const parts = text
        .split(/(\$\d+)/)
        .filter(Boolean)
        .map((part) =>
          /^\$\d+$/.test(part)
            ? sql.param(values[Number(part.slice(1)) - 1])
            : sql.raw(part),
        );
      const result = await db.execute(sql.join(parts, sql.raw("")));
      return { rows: Array.isArray(result) ? result : result.rows };
    },
  });
}
