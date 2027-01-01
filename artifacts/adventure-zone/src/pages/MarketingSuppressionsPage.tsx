import { useEffect, useState } from "react";
import { apiGet, apiPost } from "@/lib/auth-token";
export default function MarketingSuppressionsPage() {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [offset, setOffset] = useState(0),
    [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState<string | null>(null),
    [messageId, setMessageId] = useState(""),
    [evidence, setEvidence] = useState(""),
    [occurredAt, setOccurredAt] = useState("");
  const load = () =>
    apiGet<any>(`/marketing/suppressions?offset=${offset}`)
      .then(setData)
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
  }, [offset]);
  async function saveConsent() {
    try {
      setBusy(true);
      setError("");
      await apiPost(`/marketing/suppressions/${consent}/consent`, {
        messageId,
        evidence,
        occurredAt: new Date(occurredAt).toISOString(),
        affirmativeConsent: true,
      });
      setConsent(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="mx-auto max-w-6xl space-y-5 p-4">
      <h1 className="text-3xl font-bold">Marketing email preferences</h1>
      <p>
        Opt-outs are permanent records. Only recorded affirmative consent can
        restore promotional email. Contracts, payments and requested booking
        information are unaffected.
      </p>
      {error && (
        <p role="alert" className="text-rose-800">
          {error}
        </p>
      )}
      <section className="rounded border p-3">
        <h2 className="font-bold">Gmail opt-out sync</h2>
        {!data?.sync?.length ? (
          <p>
            Initial sync has not started. Marketing sends require completed
            request and draft checks.
          </p>
        ) : (
          data.sync.map((s: any) => (
            <p key={s.connection_id}>
              {s.label_completed_at &&
              s.request_completed_at &&
              s.draft_completed_at
                ? "Initial checks complete."
                : "Initial checks in progress; marketing sending is paused."}{" "}
              Current lane: {s.stage}. Last checked:{" "}
              {new Date(s.updated_at).toLocaleString()}.
            </p>
          ))
        )}
      </section>
      <section>
        <h2 className="text-xl font-bold">Suppression list</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr>
                {[
                  "Email",
                  "Scope",
                  "Requested",
                  "Source / message",
                  "Status",
                  "Consent",
                ].map((t) => (
                  <th className="p-2" key={t}>
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data?.suppressions.map((s: any) => (
                <tr key={s.id} className="border-t">
                  <td className="p-2">{s.normalized_email}</td>
                  <td className="p-2">
                    {s.scope}
                    {s.organization_id && (
                      <a
                        className="block underline"
                        href={`/profiles/${s.organization_id}`}
                      >
                        Profile
                      </a>
                    )}
                  </td>
                  <td className="p-2">
                    {new Date(s.requested_at).toLocaleDateString()}
                  </td>
                  <td className="p-2">
                    {s.source}
                    <small className="block break-all">
                      {s.original_message_id}
                    </small>
                  </td>
                  <td className="p-2 font-bold">{s.status}</td>
                  <td>
                    <button
                      disabled={s.status !== "active"}
                      onClick={() => {
                        setConsent(s.id);
                        setMessageId("");
                        setEvidence("");
                        setOccurredAt("");
                      }}
                    >
                      Record affirmative consent
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex gap-4">
          <button
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 100))}
          >
            Previous
          </button>
          <button
            disabled={!data?.nextOffset}
            onClick={() => setOffset(data.nextOffset)}
          >
            Next
          </button>
        </div>
      </section>
      {consent && (
        <form
          className="space-y-3 rounded border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void saveConsent();
          }}
        >
          <h2 className="font-bold">
            Record the recipient’s affirmative consent
          </h2>
          <label className="block">
            Original consent message ID
            <input
              required
              className="block w-full border p-2"
              value={messageId}
              onChange={(e) => setMessageId(e.target.value)}
            />
          </label>
          <label className="block">
            Consent date and time
            <input
              required
              type="datetime-local"
              className="block border p-2"
              value={occurredAt}
              onChange={(e) => setOccurredAt(e.target.value)}
            />
          </label>
          <label className="block">
            Exact consent wording and source
            <textarea
              minLength={10}
              required
              className="block w-full border p-2"
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
            />
          </label>
          <p>
            This must be a new request to receive promotional email, after the
            opt-out. A booking reply alone is insufficient.
          </p>
          <button disabled={busy} type="submit">
            Save consent evidence
          </button>{" "}
          <button type="button" onClick={() => setConsent(null)}>
            Cancel
          </button>
        </form>
      )}
      <section>
        <h2 className="text-xl font-bold">Requests needing scope review</h2>
        {data?.reviews.map((r: any) => (
          <article
            className="my-3 rounded border border-amber-400 p-3"
            key={r.id}
          >
            <strong>
              {r.sender_email} — {r.reason.replaceAll("_", " ")}
            </strong>
            <p className="whitespace-pre-wrap">{r.evidence}</p>
            <small>Message {r.message_id}</small>
            <ScopeReview review={r} onSaved={load} />
          </article>
        ))}
      </section>
      <section>
        <h2 className="text-xl font-bold">
          Existing drafts blocked from marketing sends
        </h2>
        <p>
          Drafts remain saved. Every send checks their current To, Cc and Bcc
          again.
        </p>
        {data?.flaggedDrafts.map((d: any) => (
          <article
            className="my-2 rounded border border-rose-400 p-3"
            key={d.connection_id + ":" + d.draft_id}
          >
            <strong>{d.draft_id}</strong>
            <p>{d.recipients.join(", ")}</p>
            {d.connection_id !== "app" ? (
              <TransactionalDraftReview draft={d} onSaved={load} />
            ) : null}
          </article>
        ))}
      </section>
    </main>
  );
}

function ScopeReview({
  review,
  onSaved,
}: {
  review: any;
  onSaved: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [profiles, setProfiles] = useState<any[]>([]),
    [profileId, setProfileId] = useState(""),
    [evidence, setEvidence] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [organization, setOrganization] = useState(false);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (query.trim().length < 2) {
        setProfiles([]);
        return;
      }
      apiGet<any>(
        "/marketing/suppressions/profile-options?q=" +
          encodeURIComponent(query),
      )
        .then((r) => {
          if (active) setProfiles(r.profiles);
        })
        .catch(() => {
          if (active) setError("Profile search is unavailable.");
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);
  async function save() {
    try {
      setBusy(true);
      setError("");
      await apiPost(
        "/marketing/suppressions/reviews/" + review.id + "/resolve",
        {
          evidence,
          ...(organization
            ? { organizationId: profileId, explicitOrganizationRequest: true }
            : {}),
        },
      );
      setOpen(false);
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <button className="mt-2 block underline" onClick={() => setOpen(true)}>
        Review scope
      </button>
    );
  return (
    <form
      className="mt-3 space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="block">
        <input
          type="checkbox"
          checked={organization}
          onChange={(e) => setOrganization(e.target.checked)}
        />{" "}
        The recipient explicitly requested an organization-wide marketing
        opt-out
      </label>
      {organization && (
        <>
          <label className="block">
            Find the organization or event profile
            <input
              className="block border p-2"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <select
            aria-label="Organization for opt-out"
            required
            className="block border p-2"
            value={profileId}
            onChange={(e) => setProfileId(e.target.value)}
          >
            <option value="">Select a profile</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </>
      )}
      <label className="block">
        Request wording and scope decision
        <textarea
          className="block w-full border p-2"
          required
          minLength={10}
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
        />
      </label>
      <p>
        Existing address opt-outs stay active. Domain-wide scope is never
        inferred.
      </p>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy || (organization && !profileId)}>
        Save scope review
      </button>{" "}
      <button type="button" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </form>
  );
}
function TransactionalDraftReview({
  draft,
  onSaved,
}: {
  draft: any;
  onSaved: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false),
    [purpose, setPurpose] = useState("requested_information"),
    [evidence, setEvidence] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function save() {
    try {
      setBusy(true);
      setError("");
      await apiPost("/marketing/suppressions/classify-gmail-draft", {
        connectionId: draft.connection_id,
        draftId: draft.draft_id,
        purpose,
        evidence,
      });
      setOpen(false);
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <button className="underline" onClick={() => setOpen(true)}>
        Review as transactional mail
      </button>
    );
  return (
    <form
      className="mt-2 space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p>
        Use this only for transactional mail or information the recipient
        requested. Promotional follow-ups stay blocked. Any edit to the draft
        requires a new review.
      </p>
      <select
        aria-label="Transactional purpose"
        className="border p-2"
        value={purpose}
        onChange={(e) => setPurpose(e.target.value)}
      >
        <option value="contract">Contract</option>
        <option value="invoice">Invoice</option>
        <option value="deposit">Deposit</option>
        <option value="requested_information">Requested information</option>
        <option value="booking_logistics">Booking logistics</option>
      </select>
      <label className="block">
        Original request or transaction evidence
        <textarea
          className="block w-full border p-2"
          required
          minLength={10}
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy}>Save classification</button>{" "}
      <button type="button" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </form>
  );
}
