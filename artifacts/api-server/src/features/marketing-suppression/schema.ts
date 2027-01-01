/** Additive, idempotent migration. Existing records and templates are untouched. */
export const marketingSuppressionMigration = `
CREATE TABLE IF NOT EXISTS marketing_suppressions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 normalized_email text NOT NULL CHECK(normalized_email=lower(trim(normalized_email)) AND normalized_email LIKE '%@%'),
 scope text NOT NULL CHECK(scope IN ('address','organization')),
 organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
 requested_at timestamptz NOT NULL,
 original_message_id text NOT NULL,
 source text NOT NULL CHECK(source IN ('incoming_reply','mailto','gmail_label','public_link','owner')),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','consented')),
 explicit_organization_request boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((scope='address' AND organization_id IS NULL) OR (scope='organization' AND organization_id IS NOT NULL AND explicit_organization_request)),
 UNIQUE(normalized_email,scope,organization_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS marketing_suppression_address_unique ON marketing_suppressions(normalized_email) WHERE scope='address';
CREATE UNIQUE INDEX IF NOT EXISTS marketing_suppression_org_unique ON marketing_suppressions(organization_id) WHERE scope='organization';
CREATE INDEX IF NOT EXISTS marketing_suppression_org_active ON marketing_suppressions(organization_id) WHERE scope='organization' AND status='active';
CREATE TABLE IF NOT EXISTS marketing_suppression_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), suppression_id uuid NOT NULL REFERENCES marketing_suppressions(id),
 event_key text NOT NULL UNIQUE, action text NOT NULL CHECK(action IN ('request','affirmative_consent')),
 occurred_at timestamptz NOT NULL, message_id text NOT NULL, source text NOT NULL,
 evidence text NOT NULL CHECK(length(trim(evidence))>0), actor_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS marketing_suppression_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), connection_id text NOT NULL, message_id text NOT NULL,
 sender_email text NOT NULL, reason text NOT NULL, evidence text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved')),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(connection_id,message_id,reason)
);
CREATE TABLE IF NOT EXISTS marketing_draft_flags (
 connection_id text NOT NULL, draft_id text NOT NULL, recipients jsonb NOT NULL,
 blocked boolean NOT NULL, checked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(connection_id,draft_id)
);
CREATE TABLE IF NOT EXISTS marketing_message_classifications (
 digest text PRIMARY KEY, purpose text NOT NULL CHECK(purpose IN ('contract','invoice','deposit','requested_information','booking_logistics')),
 evidence text NOT NULL CHECK(length(trim(evidence))>0), actor_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS marketing_opt_out_sync (
 connection_id text PRIMARY KEY, stage text NOT NULL DEFAULT 'labels',
 label_cursor text, request_cursor text, draft_cursor text, request_started_at timestamptz,
 label_completed_at timestamptz,request_completed_at timestamptz,draft_completed_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION protect_marketing_suppression() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Suppression history is permanent'; END IF;
 IF NEW.normalized_email<>OLD.normalized_email OR NEW.scope<>OLD.scope OR NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
  RAISE EXCEPTION 'Suppression identity is immutable';
 END IF;
 IF OLD.status='active' AND NEW.status='consented' AND NOT EXISTS (
  SELECT 1 FROM marketing_suppression_events e WHERE e.suppression_id=OLD.id AND e.action='affirmative_consent'
    AND e.occurred_at>OLD.requested_at AND length(trim(e.evidence))>0
 ) THEN RAISE EXCEPTION 'Recorded affirmative consent required'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS marketing_suppression_consent_guard ON marketing_suppressions;
CREATE TRIGGER marketing_suppression_consent_guard BEFORE UPDATE OR DELETE ON marketing_suppressions FOR EACH ROW EXECUTE FUNCTION protect_marketing_suppression();
CREATE OR REPLACE FUNCTION protect_marketing_suppression_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Suppression evidence is append-only'; END $$;
DROP TRIGGER IF EXISTS marketing_suppression_event_guard ON marketing_suppression_events;
CREATE TRIGGER marketing_suppression_event_guard BEFORE UPDATE OR DELETE ON marketing_suppression_events FOR EACH ROW EXECUTE FUNCTION protect_marketing_suppression_evidence();
`;
