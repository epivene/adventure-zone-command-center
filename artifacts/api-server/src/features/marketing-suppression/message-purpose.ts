import type { MessagePurpose } from "./policy";
import type { SuppressionSql } from "./service";
/** Business categories, never subject/body keyword guesses. A generic reply remains unclassified. */
export function purposeForCategory(
  category: string | null | undefined,
): MessagePurpose {
  switch (category) {
    case "contract":
      return "contract";
    case "payment":
      return "deposit";
    case "insurance":
      return "booking_logistics";
    default:
      return "marketing";
  }
}
export async function purposeForTemplate(
  db: SuppressionSql,
  id: string | null | undefined,
) {
  if (!id) return "marketing" as const;
  const row = (
    await db.query(
      "SELECT to_jsonb(t)->>'category' category FROM communication_templates t WHERE id=$1 AND state='active' AND reviewed_at IS NOT NULL",
      [id],
    )
  ).rows[0];
  return purposeForCategory(row?.category);
}
