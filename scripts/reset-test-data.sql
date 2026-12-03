-- ATM CRM: clear the test data, keep the setup.
--
-- Run it yourself, after a backup (see README section in the reply), with:
--   psql "$DATABASE_URL" -f scripts/reset-test-data.sql
-- (Prisma's DATABASE_URL may end in "?schema=public"; psql doesn't accept that part: leave it off.)
--
-- CLEARED (test data):
--   organisation, brand, person, brand_person, product, record_tag   Records and their tags
--   lead, lead_move, lead_checklist_tick                             Leads, their history and ticks
--   gate_result, gate_change, dossier, fact                          Gates and knowledge base answers
--   outreach_send, lemlist_event, lemlist_campaign                   What was sent to lemlist, its events,
--                                                                    and the CRM's list of lemlist campaigns
--   form_invite, form_submission                                     Form links sent, answers and enquiries
--   booking                                                          Booked calls
--   import_batch                                                     Import history
--   job (all except a job running right now)                         Background job history
--   email_outbox (all except emails still waiting to go)             Sent / failed system emails
--
-- KEPT (setup): users, sessions, roles, permissions, settings, lists (categories, lanes, tags, reasons),
--   fields and field rules, custom field definitions, import mappings, gate and fact definitions,
--   pipelines and stages, email templates and versions, the template matrix, forms, booking pages,
--   availability, calendar connections, the lemlist webhook state, and the change log (audit_event).
--
-- Safe by design: one transaction, and TRUNCATE without CASCADE, so if any other table still pointed at
-- these rows PostgreSQL would stop with an error and nothing would be deleted.

\set ON_ERROR_STOP on

\echo
\echo 'Rows that will be removed:'
SELECT t AS "table", n AS "rows" FROM (
            SELECT 'organisation' AS t, count(*) AS n FROM organisation
  UNION ALL SELECT 'brand', count(*) FROM brand
  UNION ALL SELECT 'person', count(*) FROM person
  UNION ALL SELECT 'brand_person', count(*) FROM brand_person
  UNION ALL SELECT 'product', count(*) FROM product
  UNION ALL SELECT 'record_tag', count(*) FROM record_tag
  UNION ALL SELECT 'lead', count(*) FROM lead
  UNION ALL SELECT 'lead_move', count(*) FROM lead_move
  UNION ALL SELECT 'lead_checklist_tick', count(*) FROM lead_checklist_tick
  UNION ALL SELECT 'gate_result', count(*) FROM gate_result
  UNION ALL SELECT 'gate_change', count(*) FROM gate_change
  UNION ALL SELECT 'dossier', count(*) FROM dossier
  UNION ALL SELECT 'fact', count(*) FROM fact
  UNION ALL SELECT 'outreach_send', count(*) FROM outreach_send
  UNION ALL SELECT 'lemlist_event', count(*) FROM lemlist_event
  UNION ALL SELECT 'lemlist_campaign', count(*) FROM lemlist_campaign
  UNION ALL SELECT 'form_invite', count(*) FROM form_invite
  UNION ALL SELECT 'form_submission', count(*) FROM form_submission
  UNION ALL SELECT 'booking', count(*) FROM booking
  UNION ALL SELECT 'import_batch', count(*) FROM import_batch
  UNION ALL SELECT 'job (not running)', count(*) FROM job WHERE status <> 'running'
  UNION ALL SELECT 'email_outbox (not waiting)', count(*) FROM email_outbox WHERE status <> 'queued'
) x;

\echo
\echo 'Kept (setup) - for comparison:'
SELECT t AS "table", n AS "rows" FROM (
            SELECT 'user' AS t, count(*) AS n FROM "user"
  UNION ALL SELECT 'pipeline', count(*) FROM pipeline
  UNION ALL SELECT 'email_template', count(*) FROM email_template
  UNION ALL SELECT 'form', count(*) FROM form
  UNION ALL SELECT 'event_type (booking pages)', count(*) FROM event_type
) y;

\echo
\prompt 'Type DELETE (in capitals) to remove the rows above, anything else to stop: ' answer
SELECT :'answer' = 'DELETE' AS go \gset
\if :go
  BEGIN;
  TRUNCATE TABLE
    organisation, brand, person, brand_person, product, record_tag,
    lead, lead_move, lead_checklist_tick,
    gate_result, gate_change, dossier, fact,
    outreach_send, lemlist_event, lemlist_campaign,
    form_invite, form_submission,
    booking,
    import_batch;
  DELETE FROM job WHERE status <> 'running';
  DELETE FROM email_outbox WHERE status <> 'queued';
  COMMIT;
  \echo 'Done: the test data is cleared. Restart the backend.'
\else
  \echo 'Stopped: nothing was deleted.'
\endif
