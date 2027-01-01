/** Explicit organization scope follows stored parent/profile links, never an email domain. UNION terminates even on malformed legacy cycles. */
export const marketingOrganizationScopeCte = `marketing_organization_scope AS (
 SELECT id suppression_id, organization_id FROM marketing_suppressions WHERE scope='organization' AND status='active'
 UNION
 SELECT scope.suppression_id, child.id FROM marketing_organization_scope scope
 JOIN organizations source ON source.id=scope.organization_id
 JOIN organizations child ON (to_jsonb(child)->>'parent_organization_id')::uuid=scope.organization_id
   OR child.id=(to_jsonb(source)->>'consolidated_into_id')::uuid
)`;
