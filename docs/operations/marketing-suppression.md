# Permanent marketing suppression — proposed deployment

Status: code for review only. No live mail, paid AI calls, database migration, or production deployment was performed.

## Existing workflow inspection

The application is a pnpm workspace with Express/TypeScript, PostgreSQL/Drizzle, and a React frontend. The implementation was traced through:

| Area | Existing boundary and integration |
| --- | --- |
| Gmail read/sync | `google-api-client`, connection repository, mailbox sync scheduler/budget and processor; an independent, resumable opt-out scan runs under the existing scheduler lock. |
| Gmail delivery | `google-gmail-delivery-client` implements both messages.send and drafts.send. The production connection factory installs the final suppression check after OAuth/revision checks. ID-only sends fetch fresh MIME and submit that same snapshot. |
| SMTP fallback/campaigns | `office/mail-delivery`, Office send coordinator, marketing audience preflight/snapshot/send. The default SMTP transport rechecks before DATA. |
| Active COM drafts | `chatgpt-connection/draft-followup-service`, single/batch profile context and COM template preview. The external app-draft write path is guarded; context exposes preferences to COM. |
| Legacy internal drafts | Assistant draft store/MIME creation, Opportunity production generator/rewriter, Office draft repository and design recipient resolution. These remain covered even though internal AI is disabled. |
| Bulk/scheduled mail | Ready-to-send projection/prevalidation, campaign preflight, outreach protections, scheduled dispatch and final provider guard. |
| Profiles/contacts/work queues | Existing organizations, contacts and organization_contacts are retained. Badges and queue annotations are derived from suppression records. No follow-up or draft is deleted or marked complete. |
| Templates/contracts | Reviewed templates remain unchanged in storage. Compliance footers are appended while composing promotional mail. Contract/payment/insurance categories and explicit owner-classified transactional replies remain available. |

## Data and scope

Apply `lib/db/migrations/20270101_marketing_suppression.sql` or the equivalent migration runner. The migration is additive and idempotent. It does not rewrite templates, contacts, profiles, contracts or bookings.

- `marketing_suppressions`: normalized address, address/organization scope, explicitly selected organization, request date, original request message ID, source, active/consented status and timestamps. Partial unique indexes deduplicate each address and organization target.
- `marketing_suppression_events`: append-only request and affirmative-consent evidence, original request IDs, source and actor. Database triggers prevent deleting suppressions/history or changing identities; activation cannot be cleared without newer affirmative consent evidence.
- `marketing_suppression_reviews`: owner review for shared inboxes, organization scope and missing dates.
- `marketing_draft_flags`: saved flags on existing Gmail drafts; drafts are never changed or deleted by the scan. The owner view also derives flags for existing Office, Opportunity, internal and external COM app drafts.
- `marketing_message_classifications`: an owner's evidence-based transactional classification bound to the exact MIME digest. Edits invalidate it.
- `marketing_opt_out_sync`: independent label, incoming-request and draft cursors, lane timestamps and request scan boundary. Large historical scans do not starve labeled requests or draft checks.

Email normalization trims and lowercases. It deliberately preserves plus aliases and dots. No domain-wide inference is used. An address opt-out follows that address through duplicate/new contacts. Explicit organization scope applies to linked contacts, including contacts added later and child profiles linked through the saved organization hierarchy. Consolidation links preserve the opt-out on the canonical profile too. This follows explicit stored links and never infers an organization from an email domain.

An actual incoming request suppresses its author. A different sender replying to a single addressed shared inbox also puts that specific addressed inbox on hold and creates an owner scope review. Multiple original recipients and organization-wide wording require owner review. Nothing automatically opts out every event or person at the same email domain. Quoted text, quoted HTML and instructional unsubscribe footers are excluded from intent detection. Gmail's explicit opt-out label is authoritative for the latest incoming message on its thread. An outgoing-only labeled thread suppresses a single known recipient; multiple recipients require scope review. An individual CC opt-out does not suppress a separate primary To recipient. Removing the label never removes a suppression.

The original message ID is the Gmail incoming request ID for email requests; a signed-link request has a stable hashed request identifier because no incoming email exists. Public link retries deduplicate. A new link submission after recorded consent is a new opt-out.

## Promotional versus transactional mail

Unclassified mail is handled conservatively as promotional; a subject such as “Invoice” does not create an exception. Contract, payment and insurance template categories are explicit business classifications. Profile replies have an owner-visible purpose selector for contracts, invoices, deposits, requested information and booking logistics. Existing Gmail drafts can be reviewed and classified from Marketing opt-outs, with evidence bound to their exact MIME. Classification does not reactivate marketing consent.

Transactional MIME composed by trusted server code carries a server-authenticated purpose proof binding the recipients, subject, content and attachment bytes. Gmail transport headers do not invalidate it. Changing the bound content does. Marketing sends to multiple unique recipients must be split so each recipient gets their own preference link; To/Cc/Bcc are still all checked.

Generic design drafts with no transactional template remain promotional until explicitly reviewed. A booking reply alone is not affirmative permission to resume promotions. The owner consent form requires the consent message ID, wording/source and date newer than the opt-out.

## Public endpoint and headers

- `GET /api/marketing/unsubscribe/:token`: a confirmation form; GET never changes preferences.
- `POST` to the same URL: accepts a browser confirmation or `List-Unsubscribe=One-Click` in URL-encoded or bounded multipart form data. It requires a valid bearer token, no login, cookies or address parameter.
- Tokens encrypt addresses with AES-256-GCM, carry an HMAC signature and expire after five years. They contain no readable email address. Use a persistent random server-only key. Unsubscribe state itself does not expire.
- Responses do not echo addresses, disable caching and referrers, and set a restrictive CSP. Application request logging redacts the token path. Configure proxy/access-log redaction for this path too.
- Promotional composition retains existing copy/assets and adds the signed web link, a mailto/reply alternative with subject `Unsubscribe`, and the verified physical business mailing address. Legacy incomplete drafts are retained but require review before sending.
- `List-Unsubscribe` includes HTTPS and mailto alternatives. `List-Unsubscribe-Post` is emitted only after provider DKIM coverage is verified and explicitly configured. The endpoint supports the standard POST independently.

RFC references: [RFC 2369](https://www.rfc-editor.org/rfc/rfc2369), [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058). RFC 8058 requires the relevant headers to be covered by a valid DKIM signature. Adding an unsigned header is insufficient; consumer Gmail delivery must be tested rather than assumed to cover custom headers.

## Configuration to review

| Variable | Required value |
| --- | --- |
| `MARKETING_UNSUBSCRIBE_SECRET` | A persistent random 32-byte key encoded as canonical base64, server only. Do not reuse an owner session secret or put it in Vite variables. Back it up securely; replacing it invalidates old links/proofs. |
| `MARKETING_PUBLIC_ORIGIN` | Exact HTTPS origin serving the API, without a trailing slash or path. Must be publicly reachable. |
| `MARKETING_BUSINESS_MAILING_ADDRESS` | The owner's verified business mailing address. No address was guessed or populated in this change. |
| `MARKETING_REPLY_TO` | Existing monitored mailbox; defaults to `theadventurezone12@gmail.com`. |
| `MARKETING_ONE_CLICK_DKIM_CONFIRMED` | Leave unset/false until an internal seed-message inspection confirms DKIM h= coverage of both unsubscribe headers. Then set `true`. |

A missing schema/configuration fails closed for promotional delivery. Initial Gmail label, incoming-request and draft scans must all complete before marketing sends are enabled. Transactional messages do not wait for marketing backfill. No customer mail is sent by this migration or scanner.

## Proposed deployment steps — approval required

1. Review the branch, SQL, configuration and test results. Keep production unchanged until approved. Use the repository's Node 22 runtime; this workspace's test runtime is Node 24.
2. Take a PostgreSQL backup. In an isolated staging database restore, run the migration and verify it can be applied twice without losing records. Do not use production mail credentials for automated tests.
3. Configure the persistent token key, verified mailing address, monitored mailbox and staging HTTPS origin. Keep the one-click DKIM flag false. Deploy the API, Office worker and frontend together in staging.
4. Exercise opt-outs, duplicate requests, shared inbox and scope review, address/profile badges, existing drafts, consent records and transactional exceptions using owned test addresses. Test both To/Cc/Bcc and queued mail. Confirm no send HTTP request/SMTP DATA occurs for suppressed marketing.
5. Inspect an explicitly authorized internal seed message for footer rendering, MIME preservation, List-Unsubscribe and actual provider DKIM coverage. Do not send this seed or any customer message without approval. Enable the one-click header only after coverage is established.
6. After production approval, pause marketing dispatch; apply the migration in a bounded transaction (`lock_timeout=5s`, `statement_timeout=30s`); configure the production origin/key/address; deploy coordinated services. Let the labeled-request, incoming-history and existing-draft backfills finish. Review ambiguous shared inbox and organization requests before resuming outreach.
7. Verify the owner Marketing opt-outs screen, sync timestamps and blocked outbox behavior. Recheck sending through each app path with owned addresses only, if separately authorized. Resume customer marketing only after the checks are approved.
8. If rollback is needed, pause marketing/provider delivery first and retain the suppression tables, evidence and key. Do not drop suppression data or restore an older application with unguarded marketing enabled.

Migration preview (prints SQL; does not connect):

```sh
pnpm --filter @workspace/scripts exec tsx migrate-marketing-suppression.ts
```

Explicit migration command, for the approved target environment only:

```sh
pnpm --filter @workspace/scripts exec tsx migrate-marketing-suppression.ts --apply
```

## Enforcement boundary

The app's Gmail and SMTP send paths are enforced. Manual Gmail.com sends and independent Gmail connector tools cannot be intercepted by this repository. COM profile context now exposes opt-outs and instructs it to use guarded Command Center delivery; external sends must not be presented as app-enforced. Gmail sync is read-only with respect to the mailbox: it does not delete drafts, send replies or change labels.

## Validation

See `marketing-suppression/*.test.ts` for actual PostgreSQL-compatible migration/consent/deduplication tests, quote/shared-inbox tests, public endpoint tests, COM write/read integration and final Gmail send-blocking tests. Existing mail, draft, template-context, queue and UI regressions are also exercised. The deployment review should retain any baseline failures separately from new-feature failures; do not claim the entire legacy suite passes when it does not.

### Review results (January 1, 2027)

| Check | Result |
| --- | --- |
| Suppression suites | 48 tests passed across five files; additional hierarchy/consolidation and real Drizzle array-binding integration checks also passed (50 feature tests in total). |
| Existing Gmail, SMTP, draft, context and bulk-outbox regression selection | 105 tests passed across 15 files (includes overlapping suppression coverage). |
| Hierarchy plus follow-up queue SQL regressions | 17 tests passed across two files. |
| Mail UI, follow-up board and opt-out badges | 21 tests passed across three files. |
| Removed mailing-address footer | Positive HTML rendering and negative edited-MIME case both passed. |
| Migration | Standalone SQL matches the runner; dry-run preview printed 62 lines without connecting to a database. |
| Production bundles | API/Office worker and frontend builds passed. |
| Whole-project typechecks | Existing baseline failures remain. API: 178 diagnostics; frontend selection: 123 diagnostics. Diagnostic file/code multisets match the untouched `ac69b3e2c` baseline; no newly introduced locations/codes were found in that comparison. |
| Legacy follow-up assertion | The pre-existing “single-active booking rule” assertion in `draft-followup-service.pglite.test.ts` also fails on unchanged main. It was not changed to hide the failure. |

The new CI workflow runs isolated tests and builds using Node 22 and test-only configuration. It has no production credentials and performs no mail send, migration application or deployment.
