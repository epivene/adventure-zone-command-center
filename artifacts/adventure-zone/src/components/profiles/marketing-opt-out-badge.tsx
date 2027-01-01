import { useEffect, useState } from "react";
import { Link } from "wouter";
import { apiGet } from "@/lib/auth-token";
export function MarketingOptOutBadge({
  profileId,
  contactId,
}: {
  profileId?: string;
  contactId?: string;
}) {
  const [rows, setRows] = useState<any[]>([]),
    [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    setRows([]);
    setError(false);
    const q = new URLSearchParams({
      ...(profileId ? { profileId } : {}),
      ...(contactId ? { contactId } : {}),
    });
    apiGet<{ suppressions: any[] }>(`/marketing/suppressions/status?${q}`)
      .then((r) => {
        if (live) setRows(r.suppressions);
      })
      .catch(() => {
        if (live) setError(true);
      });
    return () => {
      live = false;
    };
  }, [profileId, contactId]);
  if (error)
    return (
      <p
        role="status"
        className="rounded-lg border border-amber-400 bg-amber-50 p-3"
      >
        Marketing preference check unavailable. Sending will recheck before
        delivery.
      </p>
    );
  if (!rows.length) return null;
  return (
    <aside
      role="status"
      className="rounded-lg border-2 border-rose-600 bg-rose-50 p-4 text-rose-950"
    >
      <strong>MARKETING OPT-OUT</strong>
      <p>
        {rows.some((s) => s.scope === "organization")
          ? "Organization-wide promotional outreach is blocked."
          : "Promotional email is blocked for: " +
            [...new Set(rows.map((s) => s.normalized_email))].join(", ")}
      </p>
      <p>
        Contracts, invoices and requested booking information remain available.
      </p>
      <Link className="underline" href="/settings/marketing-suppressions">
        Review email preferences
      </Link>
    </aside>
  );
}
