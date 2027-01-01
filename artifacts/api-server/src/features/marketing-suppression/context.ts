import { MarketingSuppressionService, type SuppressionSql } from "./service";
/** Bounded context for COM. Unknown preferences never authorize promotional delivery. */
export async function readMarketingPreferences(
  db: SuppressionSql,
  profileId: string,
) {
  try {
    const rows = await new MarketingSuppressionService(db).profileStatus(
      profileId,
    );
    return {
      availability: "available" as const,
      suppressions: rows.slice(0, 100),
      truncated: rows.length > 100,
      instruction:
        "Do not create or send promotional emails to active suppressed addresses or organizations. Contracts, invoices, deposits, requested information and booking logistics remain allowed. Recheck suppression before every send; use Command Center delivery for enforcement.",
    };
  } catch (error) {
    if (!["42P01", "42703"].includes((error as any)?.code)) throw error;
    return {
      availability: "unavailable" as const,
      suppressions: [],
      truncated: false,
      instruction:
        "Marketing preferences are unavailable. Do not send promotional outreach until the suppression check is available.",
    };
  }
}
